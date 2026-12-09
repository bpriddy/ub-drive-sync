/**
 * A drive's backfill queue (gcp-universal-backend D53, ub-drive-sync#111):
 * `account_drive_backfill_file_lists`, one row per drive, day and part.
 *
 * The first run of a drive's backfill lists the drive once, dates its files
 * (days.ts) and writes the days before the line (`account_drives.backfill_line`,
 * the start of the listing's day) as rows. Each run then takes the oldest day
 * across the scope's drives, processes it and drains it: its rows are deleted
 * and each drive's cursor moves to that day. A drive is done when it has no
 * rows left. Forward sync starts from the line.
 *
 * Nothing here holds a drive's whole list as one database value: rows are
 * written in statements of at most DAY_PART_FILES files and read one day at a
 * time, so memory does not grow with the drive.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import type { TraversedFile } from '../drive/types';
import type { ScopeDrive } from '../drive/scope';
import { fileDay, logDating, type DatingContext, type DatingTally, type DayBucket } from './days';
import { log } from '../scan/output';

/** Files per row, and per insert statement. */
export const DAY_PART_FILES = 2000;

const dayDate = (ymd: string): Date => new Date(`${ymd}T00:00:00Z`);
const ymdOf = (d: Date): string => d.toISOString().slice(0, 10);

/** The drives (of `driveIds`) that have queued days. */
export async function drivesWithQueue(driveIds: string[]): Promise<Set<string>> {
  if (driveIds.length === 0) return new Set();
  const rows = await prisma.accountDriveBackfillFileList.findMany({
    where: { accountDriveId: { in: driveIds } },
    distinct: ['accountDriveId'],
    select: { accountDriveId: true },
  });
  return new Set(rows.map((r) => r.accountDriveId));
}

/** One queue row before it is written. */
export interface PartRow {
  accountDriveId: string;
  day: Date;
  part: number;
  files: TraversedFile[];
}

/** A day's files cut into rows of at most DAY_PART_FILES. */
export function partsOf(accountDriveId: string, days: DayBucket[]): PartRow[] {
  const rows: PartRow[] = [];
  for (const d of days) {
    for (let i = 0, part = 0; i < d.files.length; i += DAY_PART_FILES, part++) {
      rows.push({
        accountDriveId,
        day: dayDate(d.date),
        part,
        files: d.files.slice(i, i + DAY_PART_FILES),
      });
    }
  }
  return rows;
}

/**
 * Write a drive's queue and its line, in one transaction: a run that dies
 * part-way leaves no partial queue, and the next run lists the drive again.
 * Rows go in statements of at most DAY_PART_FILES files. The drive's old
 * saved list (`bootstrap_files`) is cleared.
 */
export async function writeQueue(
  drive: ScopeDrive & { id: string },
  days: DayBucket[],
  lineYmd: string,
): Promise<{ rows: number }> {
  const rows = partsOf(drive.id, days);
  await prisma.$transaction(
    async (tx) => {
      let batch: PartRow[] = [];
      let batchFiles = 0;
      const flush = async (): Promise<void> => {
        if (batch.length === 0) return;
        await tx.accountDriveBackfillFileList.createMany({
          data: batch.map((r) => ({
            ...r,
            files: r.files as unknown as Prisma.InputJsonValue,
          })),
        });
        batch = [];
        batchFiles = 0;
      };
      for (const r of rows) {
        if (batchFiles + r.files.length > DAY_PART_FILES) await flush();
        batch.push(r);
        batchFiles += r.files.length;
      }
      await flush();
      await tx.accountDrive.update({
        where: { id: drive.id },
        select: { id: true },
        data: { backfillLine: dayDate(lineYmd), bootstrapFiles: Prisma.JsonNull },
      });
    },
    { timeout: 600_000, maxWait: 30_000 },
  );
  drive.backfillLine = lineYmd;
  return { rows: rows.length };
}

// ── Writing the queue page by page (D54, ub-drive-sync#115 item H) ─────────
//
// writeQueue takes the whole listing, grouped, and writes it in one long
// transaction: the listing is in memory first (Diageo NYC peaked at 1.45 GB
// of the 2 GiB job). The page writer below takes the listing a page at a
// time instead, dates each file as it arrives (fileDay, as groupFilesByDate
// does) and writes a day's row as soon as the day holds DAY_PART_FILES files.
// What it holds is the days still being filled, never the drive.
//
// The same queue as writeQueue, for the reader: the same days, the same files
// on each day, parts numbered 0, 1, … per day, each of at most DAY_PART_FILES
// files, joined in part order by nextQueuedDay. Two differences: a part can
// be short before the day's last one (the buffer cap below writes a day
// early), and the order of a day's files is the order they were listed in
// (writeQueue's is the order after gatherFilesAuto's final sort).
//
// Atomic without one long transaction: rows go in short statements as they
// fill, and the line (`backfill_line`) is set only by finish(), in the last
// statement. A drive with rows but no line is a partial queue, left by a run
// that died while listing: isPartialQueue tells it apart from a queue being
// drained, discardPartialQueue deletes it, and the drive is listed again.
// runBackfill's check (rows or a line: carry on draining) does not know about
// partial queues yet; item D adds isPartialQueue to it when it switches the
// listing over to listAndQueueDrive (queue-listing.ts).

/**
 * Files held across a drive's open days before the biggest of them are
 * written early, as parts of their own: a listing that spreads its files
 * over many days at once (dates are by modifiedTime, the listing is by
 * createdTime) stays bounded by this, not by DAY_PART_FILES per day.
 */
export const QUEUE_BUFFER_FILES = 20_000;

/** Which days a listing queues: before the line, after the cursor. */
export interface QueueWindow extends DatingContext {
  /** The line's day, YYYY-MM-DD: days from it on are forward sync's. */
  lineYmd: string;
  /** The drive's cursor, YYYY-MM-DD: days up to it were read before. */
  cursor: string | null;
}

/**
 * The page writer's memory: the open days, each holding fewer than
 * DAY_PART_FILES files, and each day's next part number. `write` gets rows
 * in statements of at most DAY_PART_FILES files, as writeQueue writes them.
 * Exported for the tests; openQueueWriter wires it to the database.
 */
export class DayPartBuffer {
  private readonly open = new Map<string, TraversedFile[]>();
  private readonly nextPart = new Map<string, number>();
  private held = 0;
  /** Files listed, files queued, rows written. */
  listed = 0;
  queued = 0;
  rows = 0;
  /** The most files held at once, after a page was taken. */
  peakHeld = 0;
  readonly tally: DatingTally = { modified: 0, fallback: 0, undated: 0 };

  constructor(
    private readonly accountDriveId: string,
    private readonly window: QueueWindow,
    private readonly write: (rows: PartRow[]) => Promise<void>,
    private readonly capFiles: number = QUEUE_BUFFER_FILES,
  ) {}

  /** Files held now, across the open days. */
  get heldFiles(): number {
    return this.held;
  }

  /** Days with at least one row written or a file held. */
  get days(): number {
    const days = new Set(this.nextPart.keys());
    for (const d of this.open.keys()) days.add(d);
    return days.size;
  }

  /** Date a page's files, hold the window's ones, and write the days that filled. */
  async add(page: TraversedFile[]): Promise<void> {
    const ready: PartRow[] = [];
    for (const f of page) {
      this.listed++;
      const { day, by } = fileDay(f, this.window);
      this.tally[by]++;
      if (day >= this.window.lineYmd) continue;
      if (this.window.cursor && day <= this.window.cursor) continue;
      this.queued++;
      this.held++;
      const files = this.open.get(day);
      if (files) files.push(f);
      else this.open.set(day, [f]);
      if ((files?.length ?? 1) >= DAY_PART_FILES) ready.push(this.cut(day));
    }
    if (this.held > this.capFiles) {
      // Biggest days first, down to half the cap: the fewest short parts.
      const bySize = [...this.open.entries()].sort((a, b) => b[1].length - a[1].length);
      for (const [day] of bySize) {
        if (this.held <= this.capFiles / 2) break;
        ready.push(this.cut(day));
      }
    }
    this.peakHeld = Math.max(this.peakHeld, this.held);
    await this.writeRows(ready);
  }

  /** Write every open day, oldest first. Returns the rows and days written in all. */
  async finish(): Promise<{ rows: number; days: number }> {
    const rest = [...this.open.keys()].sort().map((day) => this.cut(day));
    await this.writeRows(rest);
    return { rows: this.rows, days: this.nextPart.size };
  }

  /** Take a day's held files as its next part. */
  private cut(day: string): PartRow {
    const files = this.open.get(day)!;
    this.open.delete(day);
    this.held -= files.length;
    const part = this.nextPart.get(day) ?? 0;
    this.nextPart.set(day, part + 1);
    return { accountDriveId: this.accountDriveId, day: dayDate(day), part, files };
  }

  /** Rows in statements of at most DAY_PART_FILES files, as writeQueue writes them. */
  private async writeRows(rows: PartRow[]): Promise<void> {
    let batch: PartRow[] = [];
    let batchFiles = 0;
    for (const r of rows) {
      if (batch.length > 0 && batchFiles + r.files.length > DAY_PART_FILES) {
        await this.write(batch);
        batch = [];
        batchFiles = 0;
      }
      batch.push(r);
      batchFiles += r.files.length;
    }
    if (batch.length > 0) await this.write(batch);
    this.rows += rows.length;
  }
}

export interface QueueWriter {
  /** Date a page's files and write the days that filled. */
  addPage(files: TraversedFile[]): Promise<void>;
  /** Write the open days, then set the line: the queue is complete. */
  finish(): Promise<{ rows: number; days: number }>;
  /** Delete what was written (the line is never set). A no-op after finish(). */
  abort(): Promise<void>;
}

/**
 * Open a drive's queue for writing, page by page. The drive must have no
 * line (its queue was never written; throws otherwise); rows it holds without
 * one are a partial queue from a run that died listing, and are deleted
 * first. `driveStart` is the drive's start time (driveStartTime),
 * fetched before the listing so each page can be dated as it arrives.
 */
export async function openQueueWriter(
  drive: ScopeDrive & { id: string },
  o: { listedAt: string; driveStart: string | null; lineYmd: string; cursor: string | null },
): Promise<QueueWriter> {
  const row = await prisma.accountDrive.findUniqueOrThrow({
    where: { id: drive.id },
    select: { backfillLine: true },
  });
  if (row.backfillLine) {
    throw new Error(
      `drive ${drive.id} already has a backfill line (${ymdOf(row.backfillLine)}): its queue was written`,
    );
  }
  const stale = await discardPartialQueue(drive.id);
  if (stale > 0) log(`  Discarded a partial queue: ${stale} row(s) from an unfinished listing`);

  const buffer = new DayPartBuffer(drive.id, o, async (rows) => {
    await prisma.accountDriveBackfillFileList.createMany({
      data: rows.map((r) => ({ ...r, files: r.files as unknown as Prisma.InputJsonValue })),
    });
  });
  let state: 'open' | 'finished' | 'aborted' = 'open';
  const assertOpen = (): void => {
    if (state !== 'open') throw new Error(`queue writer for drive ${drive.id} is ${state}`);
  };
  return {
    addPage: async (files) => {
      assertOpen();
      await buffer.add(files);
    },
    finish: async () => {
      assertOpen();
      const result = await buffer.finish();
      await prisma.accountDrive.update({
        where: { id: drive.id },
        select: { id: true },
        data: { backfillLine: dayDate(o.lineYmd), bootstrapFiles: Prisma.JsonNull },
      });
      state = 'finished';
      drive.backfillLine = o.lineYmd;
      logDating(buffer.tally);
      return result;
    },
    abort: async () => {
      if (state !== 'open') return;
      state = 'aborted';
      await discardPartialQueue(drive.id);
    },
  };
}

/**
 * Whether a drive holds a partial queue: rows but no line, left by a run that
 * died while listing (openQueueWriter sets the line last). Its rows must not
 * be drained: discard them and list the drive again.
 */
export async function isPartialQueue(driveId: string): Promise<boolean> {
  const drive = await prisma.accountDrive.findUnique({
    where: { id: driveId },
    select: { backfillLine: true },
  });
  if (!drive || drive.backfillLine) return false;
  const row = await prisma.accountDriveBackfillFileList.findFirst({
    where: { accountDriveId: driveId },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Delete a drive's partial queue, in one statement that only matches while
 * the drive has no line: a queue whose listing finished is never touched.
 * Returns the rows deleted.
 */
export async function discardPartialQueue(driveId: string): Promise<number> {
  const { count } = await prisma.accountDriveBackfillFileList.deleteMany({
    where: { accountDriveId: driveId, accountDrive: { is: { backfillLine: null } } },
  });
  return count;
}

export interface QueuedDay {
  /** YYYY-MM-DD */
  day: string;
  /** Every row of that day across the drives, parts in order. */
  rows: Array<{ id: string; accountDriveId: string; files: TraversedFile[] }>;
}

/** The oldest queued day across `driveIds`, with all of its rows; null when none. */
export async function nextQueuedDay(driveIds: string[]): Promise<QueuedDay | null> {
  if (driveIds.length === 0) return null;
  const first = await prisma.accountDriveBackfillFileList.findFirst({
    where: { accountDriveId: { in: driveIds } },
    orderBy: { day: 'asc' },
    select: { day: true },
  });
  if (!first) return null;
  const rows = await prisma.accountDriveBackfillFileList.findMany({
    where: { accountDriveId: { in: driveIds }, day: first.day },
    orderBy: [{ accountDriveId: 'asc' }, { part: 'asc' }],
    select: { id: true, accountDriveId: true, files: true },
  });
  return {
    day: ymdOf(first.day),
    rows: rows.map((r) => ({
      id: r.id,
      accountDriveId: r.accountDriveId,
      files: r.files as unknown as TraversedFile[],
    })),
  };
}

/** Queue size across `driveIds`, for logs and the run result. */
export async function queueSpan(
  driveIds: string[],
): Promise<{ days: number; first: string | null; last: string | null }> {
  if (driveIds.length === 0) return { days: 0, first: null, last: null };
  const [agg, days] = await Promise.all([
    prisma.accountDriveBackfillFileList.aggregate({
      where: { accountDriveId: { in: driveIds } },
      _min: { day: true },
      _max: { day: true },
    }),
    prisma.accountDriveBackfillFileList.findMany({
      where: { accountDriveId: { in: driveIds } },
      distinct: ['day'],
      select: { day: true },
    }),
  ]);
  return {
    days: days.length,
    first: agg._min.day ? ymdOf(agg._min.day) : null,
    last: agg._max.day ? ymdOf(agg._max.day) : null,
  };
}

/**
 * Drain a processed day, in one transaction: delete its rows, move each
 * drive's cursor to the day (never back), and mark a drive complete when it
 * has no rows left (its old saved list is cleared). Returns whether each
 * drive is done.
 */
export async function drainDay(
  drives: Array<ScopeDrive & { id: string }>,
  day: string,
  rowIds: string[],
  /** The transaction's wait for a pooled connection (the scheduler's PERSIST_TX_MAX_WAIT_MS). */
  txOptions: { maxWait?: number | undefined } = {},
): Promise<Map<string, boolean>> {
  const now = new Date();
  const done = new Map<string, boolean>();
  await prisma.$transaction(
    async (tx) => {
      await tx.accountDriveBackfillFileList.deleteMany({ where: { id: { in: rowIds } } });
      for (const drive of drives) {
        const left = await tx.accountDriveBackfillFileList.count({
          where: { accountDriveId: drive.id },
        });
        const cursor =
          drive.bootstrapCursor && drive.bootstrapCursor > day ? drive.bootstrapCursor : day;
        await tx.accountDrive.update({
          where: { id: drive.id },
          select: { id: true },
          data: {
            bootstrapCursor: dayDate(cursor),
            lastRunAt: now,
            ...(left === 0 ? { bootstrapCompletedAt: now, bootstrapFiles: Prisma.JsonNull } : {}),
          },
        });
        done.set(drive.id, left === 0);
      }
    },
    txOptions.maxWait === undefined ? {} : { maxWait: txOptions.maxWait },
  );
  for (const drive of drives) {
    const cursor =
      drive.bootstrapCursor && drive.bootstrapCursor > day ? drive.bootstrapCursor : day;
    drive.bootstrapCursor = cursor;
    if (done.get(drive.id)) drive.bootstrapCompletedAt = now;
  }
  return done;
}
