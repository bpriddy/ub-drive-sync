// Part of the backfill engine (see index.ts). Extracted verbatim from the
// former scripts/backfill.ts monolith — behavior-preserving reorganization.
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { log } from '../scan/output';
import type { TraversedFile } from '../drive/types';

// ── Dates and days (gcp-universal-backend D53) ─────────────────────────────
//
// A backfill reads a drive one day at a time, oldest first. A file's day comes
// from Drive's metadata alone, never inferred from its content: the first real
// date of modifiedTime, the photo's capture time, createdTime, and the drive's
// own creation date. Real = on or after DATE_FLOOR and no later than the
// listing. modifiedTime counts even when it is earlier than createdTime:
// uploads and migrations keep the file's original edit date and set created to
// the upload day (59% of 521k listed files, 2026-12-08). The placeholders a
// lost date leaves (1970-01-01, 1980-01-01, 1980 shifted by a timezone to
// 1979-12-31) fall below the floor.

/** Anomaly's founding: no date before it is a real one for agency work. */
export const DATE_FLOOR = '2004-09-01T00:00:00.000Z';

/** Convert a Date (from a Prisma `@db.Date` column, UTC midnight) to YYYY-MM-DD. */
export function ymdFromDate(d: Date | null | undefined): string | null {
  if (!d) return null;
  return d.toISOString().slice(0, 10);
}

export interface DayBucket {
  /** YYYY-MM-DD */
  date: string;
  files: TraversedFile[];
}

export interface DatingContext {
  /** The moment of the listing, ISO 8601: no real date is later. */
  listedAt: string;
  /** The drive's creation time (driveStartTime), or null when Drive gave none. */
  driveStart: string | null;
}

function realDate(iso: string | null | undefined, listedAt: string): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  const norm = new Date(t).toISOString();
  return norm >= DATE_FLOOR && norm <= listedAt ? norm : null;
}

/**
 * A file's date (ISO 8601): the first real one of modifiedTime, the photo's
 * capture time, createdTime and the drive's creation time. Null when none is
 * real; the caller dates the file by DATE_FLOOR then.
 */
export function fileDate(f: TraversedFile, ctx: DatingContext): string | null {
  return (
    realDate(f.modifiedTime, ctx.listedAt) ??
    realDate(f.imageTakenTime, ctx.listedAt) ??
    realDate(f.createdTime, ctx.listedAt) ??
    realDate(ctx.driveStart, ctx.listedAt)
  );
}

/** What dated a file: its modifiedTime, a fallback (photo, created, drive), or nothing. */
export type DatedBy = 'modified' | 'fallback' | 'undated';

/** Files per DatedBy, for the listing's "Dates:" log line. */
export type DatingTally = Record<DatedBy, number>;

/**
 * A file's day (YYYY-MM-DD) by fileDate, and what dated it. A file with no
 * real date at all, the drive's start included, is put on DATE_FLOOR's day:
 * the oldest, so any dated file outranks it. groupFilesByDate and the queue's
 * page writer (queue.ts) both date by this, so they agree file for file.
 */
export function fileDay(f: TraversedFile, ctx: DatingContext): { day: string; by: DatedBy } {
  const date = fileDate(f, ctx);
  const by: DatedBy = !date
    ? 'undated'
    : date === realDate(f.modifiedTime, ctx.listedAt)
      ? 'modified'
      : 'fallback';
  return { day: (date ?? DATE_FLOOR).slice(0, 10), by };
}

/** Log the tally, only when some file was not dated by its modifiedTime. */
export function logDating(t: DatingTally): void {
  if (t.fallback + t.undated > 0) {
    log(
      `  Dates: ${t.modified} by modifiedTime, ${t.fallback} by photo, created or drive date` +
        (t.undated > 0
          ? `, ${t.undated} with no real date (put on ${DATE_FLOOR.slice(0, 10)})`
          : ''),
    );
  }
}

/** Group files by their day (fileDay), oldest first. Only days with a file are returned. */
export function groupFilesByDate(files: TraversedFile[], ctx: DatingContext): DayBucket[] {
  const byDate = new Map<string, TraversedFile[]>();
  const tally: DatingTally = { modified: 0, fallback: 0, undated: 0 };
  for (const f of files) {
    const { day, by } = fileDay(f, ctx);
    tally[by]++;
    const bucket = byDate.get(day);
    if (bucket) bucket.push(f);
    else byDate.set(day, [f]);
  }
  logDating(tally);
  return Array.from(byDate.entries())
    .map(([date, files]) => ({ date, files }))
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Persist per-scan progress on the account row. Called at the end of
 * every chunk regardless of synthesis output. Two columns written in one
 * round-trip:
 *
 *   - drive_bootstrap_cursor → the modifiedTime calendar day this chunk
 *     just processed (DATE; advances the walker for the NEXT chunk)
 *   - drive_last_run_at      → wall-clock time the chunk completed
 *     (TIMESTAMPTZ; "how recently did we work on this account")
 *
 * Both are account-scoped — even when the chunk is `--campaign-id`, both
 * live on the parent account.
 *
 * When `setCompleted` is true (cursor caught up to today), also stamps
 * drive_bootstrap_completed_at — bootstrap is done, forward sync takes
 * over from here.
 */
export async function persistCursor(
  accountId: string,
  ymd: string,
  setCompleted = false,
): Promise<void> {
  await prisma.account.update({
    where: { id: accountId },
    // RETURNING only the id: by default Prisma reads back every column,
    // drive_bootstrap_files included.
    select: { id: true },
    data: {
      driveBootstrapCursor: new Date(`${ymd}T00:00:00Z`),
      driveLastRunAt: new Date(),
      ...(setCompleted
        ? {
            driveBootstrapCompletedAt: new Date(),
            // Bootstrap is done — file list cache no longer useful. Free
            // the ~7-10MB JSONB. Structure classification stays for
            // forward sync to pick up.
            driveBootstrapFiles: Prisma.JsonNull,
          }
        : {}),
    },
  });
}

// ── Bootstrap chain cache ────────────────────────────────────────────────
//
// Shape stored in drive_structure_classification. Chunk #1 in a bootstrap
// chain writes it; chunks 2..N read it and skip the ~5-min prelude.
//
// Fingerprint = hash of the canonical folder list. Forward sync reads
// the structure classification, re-gathers folders, hashes them again,
// and re-classifies only on mismatch.

export interface StructureCache {
  /** sha256 of sorted folder list + classifier prompt version + model id. */
  fingerprint: string;
  /** Persisted classifier output. */
  entityMap: unknown; // EntityMap shape from drive/structure module
  /** Snapshot of the folder list that produced the fingerprint. */
  folders: unknown;
  classifierPromptVersion?: string;
  classifierModelId?: string;
  /**
   * ISO time of the last uncapped classify in CLASSIFY_DEPTH_CAP_MODE=auto
   * (the weekly full pass). Absent in `off` mode and before the first pass.
   */
  fullPassAt?: string;
}

export function structureFingerprint(
  folders: Array<{ id: string; name: string; parentId: string | null }>,
): string {
  // Sort by id for determinism, then JSON-stringify a minimal canonical
  // form. Same folders → same hash regardless of API return order.
  const canonical = folders
    .map((f) => ({ id: f.id, name: f.name, parentId: f.parentId }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

export async function persistStructureCache(
  accountId: string,
  cache: StructureCache,
): Promise<void> {
  await prisma.account.update({
    where: { id: accountId },
    // RETURNING only the id: by default Prisma reads back every column,
    // drive_bootstrap_files included.
    select: { id: true },
    data: {
      driveStructureClassification: cache as unknown as Prisma.InputJsonValue,
    },
  });
}
