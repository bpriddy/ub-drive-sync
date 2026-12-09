/**
 * The backfill queue written page by page (D54, ub-drive-sync#115 item H):
 * the same days and files as groupFilesByDate + the line and cursor filter +
 * partsOf, with memory bounded by the open days, and a partial queue (rows,
 * no line) when the listing does not finish.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraversedFile } from '../../drive/types';
import type { ScopeDrive } from '../../drive/scope';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

// A Prisma stand-in: the queue rows and the drives' lines, as Postgres would
// hold them, with the unique (drive, day, part) key enforced.
interface Row {
  id: string;
  accountDriveId: string;
  day: Date;
  part: number;
  files: TraversedFile[];
}
const db = vi.hoisted(() => ({
  rows: [] as Row[],
  lines: new Map<string, Date | null>(),
  statements: [] as number[],
  nextId: 0,
}));
vi.mock('../../prisma', () => {
  const lineless = (driveId: string) => (db.lines.get(driveId) ?? null) === null;
  return {
    prisma: {
      accountDriveBackfillFileList: {
        createMany: async (q: { data: Array<Omit<Row, 'id'>> }) => {
          for (const r of q.data) {
            const dup = db.rows.some(
              (x) =>
                x.accountDriveId === r.accountDriveId &&
                x.day.getTime() === r.day.getTime() &&
                x.part === r.part,
            );
            if (dup) throw new Error(`unique violation: ${r.day.toISOString()} part ${r.part}`);
            db.rows.push({ ...r, id: `row-${db.nextId++}` });
          }
          db.statements.push(q.data.reduce((n, r) => n + r.files.length, 0));
          return { count: q.data.length };
        },
        deleteMany: async (q: {
          where: { accountDriveId: string; accountDrive?: { is: { backfillLine: null } } };
        }) => {
          const { accountDriveId } = q.where;
          if (q.where.accountDrive && !lineless(accountDriveId)) return { count: 0 };
          const before = db.rows.length;
          db.rows = db.rows.filter((r) => r.accountDriveId !== accountDriveId);
          return { count: before - db.rows.length };
        },
        findFirst: async (q: { where: { accountDriveId: string } }) =>
          db.rows.find((r) => r.accountDriveId === q.where.accountDriveId) ?? null,
      },
      accountDrive: {
        findUnique: async (q: { where: { id: string } }) =>
          db.lines.has(q.where.id) ? { backfillLine: db.lines.get(q.where.id) ?? null } : null,
        findUniqueOrThrow: async (q: { where: { id: string } }) => {
          if (!db.lines.has(q.where.id)) throw new Error('not found');
          return { backfillLine: db.lines.get(q.where.id) ?? null };
        },
        update: async (q: { where: { id: string }; data: { backfillLine: Date } }) => {
          db.lines.set(q.where.id, q.data.backfillLine);
          return { id: q.where.id };
        },
      },
    },
  };
});
vi.mock('../../scan/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../scan/output')>()),
  log: vi.fn(),
}));
// listAndQueueDrive's listing: pages from the test, and a drive start.
const listing = vi.hoisted(() => ({
  pages: [] as TraversedFile[][],
  failAfter: null as number | null,
}));
vi.mock('../discovery', () => ({
  gatherFilePagesAuto: async function* () {
    let n = 0;
    for (const p of listing.pages) {
      if (listing.failAfter !== null && n++ === listing.failAfter) throw new Error('listing died');
      yield p;
    }
  },
}));
vi.mock('../../drive/client', () => ({ driveStartTime: async () => null }));

import { groupFilesByDate, type DayBucket } from '../days';
import {
  DAY_PART_FILES,
  DayPartBuffer,
  discardPartialQueue,
  isPartialQueue,
  openQueueWriter,
  partsOf,
  type PartRow,
  type QueueWindow,
} from '../queue';
import { listAndQueueDrive } from '../queue-listing';

const LISTED_AT = '2026-12-08T15:00:00.000Z';
const LINE = '2026-12-08';

/** A tiny seeded PRNG: the same "random" drive every run. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function file(i: number, over: Partial<TraversedFile>): TraversedFile {
  return {
    id: `f${i}`,
    name: `f${i}.pdf`,
    mimeType: 'application/pdf',
    path: `Acme / f${i}.pdf`,
    modifiedTime: null,
    modifiedByEmail: null,
    createdTime: null,
    size: 1,
    isFolder: false,
    ...over,
  };
}

/**
 * A drive of `n` files over ~400 days from 2010, one migration day of 4,500
 * files (three parts), some files dated only by a photo or created time,
 * some by nothing, and some on or after the line (forward sync's).
 */
function drive(n: number, seed = 7): TraversedFile[] {
  const r = rng(seed);
  const out: TraversedFile[] = [];
  const day = (k: number) =>
    new Date(Date.UTC(2010, 0, 1) + k * 9 * 86_400_000).toISOString().slice(0, 10);
  for (let i = 0; i < n; i++) {
    const x = r();
    const d = day(Math.floor(r() * 400));
    if (x < 0.8) out.push(file(i, { modifiedTime: `${d}T10:00:00.000Z` }));
    else if (x < 0.9) out.push(file(i, { createdTime: `${d}T09:00:00.000Z` }));
    else if (x < 0.95) out.push(file(i, { imageTakenTime: `${d}T08:00:00.000Z` }));
    else if (x < 0.97) out.push(file(i, { modifiedTime: '1970-01-01T00:00:00.000Z' }));
    else out.push(file(i, { modifiedTime: `2026-12-0${8 + Math.floor(r() * 2)}T01:00:00.000Z` }));
  }
  for (let i = 0; i < 4_500; i++) {
    out.push(file(n + i, { modifiedTime: '2019-04-16T12:00:00.000Z' }));
  }
  // Shuffle: a listing in createdTime order is not in modifiedTime order.
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** What runBackfill + writeQueue queue today. */
function today(files: TraversedFile[], w: QueueWindow): PartRow[] {
  const days: DayBucket[] = groupFilesByDate(files, w).filter(
    (d) => d.date < w.lineYmd && (!w.cursor || d.date > w.cursor),
  );
  return partsOf('d1', days);
}

/** Feed `files` to a buffer in pages of random size up to 1000. */
async function feed(
  files: TraversedFile[],
  w: QueueWindow,
  cap?: number,
): Promise<{ rows: PartRow[]; statements: number[]; buffer: DayPartBuffer }> {
  const rows: PartRow[] = [];
  const statements: number[] = [];
  const buffer = new DayPartBuffer(
    'd1',
    w,
    async (batch) => {
      rows.push(...batch);
      statements.push(batch.reduce((n, r) => n + r.files.length, 0));
    },
    cap,
  );
  const r = rng(11);
  for (let i = 0; i < files.length;) {
    const size = 1 + Math.floor(r() * 1000);
    await buffer.add(files.slice(i, i + size));
    i += size;
  }
  await buffer.finish();
  return { rows, statements, buffer };
}

const key = (r: PartRow) => `${r.day.toISOString().slice(0, 10)}#${r.part}`;
const sortRows = (rows: PartRow[]) => [...rows].sort((a, b) => key(a).localeCompare(key(b)));
/** Each day's file ids, parts joined in part order (as nextQueuedDay reads them). */
function byDay(rows: PartRow[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const r of sortRows(rows).sort((a, b) => a.part - b.part)) {
    const d = r.day.toISOString().slice(0, 10);
    out.set(d, [...(out.get(d) ?? []), ...r.files.map((f) => f.id)]);
  }
  return out;
}

describe('DayPartBuffer', () => {
  const W: QueueWindow = { listedAt: LISTED_AT, driveStart: null, lineYmd: LINE, cursor: null };

  it('with room for every day: exactly the rows writeQueue writes', async () => {
    const files = drive(20_000);
    const { rows, buffer } = await feed(files, W, Infinity);
    // Same days, parts, files and order: the listing's order within a day.
    expect(sortRows(rows)).toEqual(sortRows(today(files, W)));
    expect(buffer.listed).toBe(files.length);
    expect(buffer.tally.undated).toBeGreaterThan(0);
    expect(buffer.tally.fallback).toBeGreaterThan(0);
  });

  it('a big day is cut into parts 0, 1, 2 of 2000, 2000 and 500 as it fills', async () => {
    const files = drive(0);
    const { rows } = await feed(files, W, Infinity);
    expect(rows.map((r) => [key(r), r.files.length])).toEqual([
      ['2019-04-16#0', DAY_PART_FILES],
      ['2019-04-16#1', DAY_PART_FILES],
      ['2019-04-16#2', 500],
    ]);
  });

  it('keeps only days before the line and after the cursor', async () => {
    const files = drive(20_000);
    const w = { ...W, cursor: '2012-06-30' };
    const { rows, buffer } = await feed(files, w, Infinity);
    const days = [...byDay(rows).keys()];
    expect(days.every((d) => d > '2012-06-30' && d < LINE)).toBe(true);
    expect(byDay(rows)).toEqual(byDay(today(files, w)));
    // The undated files (DATE_FLOOR's day) are before the cursor: dropped.
    expect(days).not.toContain('2004-09-01');
    expect(buffer.queued).toBeLessThan(buffer.listed);
    // Every file is dated and counted, kept or not.
    expect(buffer.listed).toBe(files.length);
  });

  it('the buffer cap writes the biggest days early: memory bounded, same files per day', async () => {
    const files = drive(60_000);
    const cap = 3_000;
    const { rows, statements, buffer } = await feed(files, W, cap);
    // After each page, never more than the cap held (within a page, at most
    // one page more).
    expect(buffer.peakHeld).toBeLessThanOrEqual(cap);
    expect(buffer.heldFiles).toBe(0);
    // Same days, same files per day (parts can be short now).
    const want = byDay(today(files, W));
    const got = byDay(rows);
    expect([...got.keys()].sort()).toEqual([...want.keys()].sort());
    for (const [d, ids] of want) expect(got.get(d)!.slice().sort()).toEqual(ids.slice().sort());
    // More rows than writeQueue's, each within DAY_PART_FILES, parts 0..n-1 per day.
    expect(rows.length).toBeGreaterThan(today(files, W).length);
    const parts = new Map<string, number[]>();
    for (const r of rows) {
      expect(r.files.length).toBeGreaterThan(0);
      expect(r.files.length).toBeLessThanOrEqual(DAY_PART_FILES);
      const d = r.day.toISOString();
      parts.set(d, [...(parts.get(d) ?? []), r.part]);
    }
    for (const ps of parts.values()) expect(ps).toEqual(ps.map((_, i) => i));
    // Statements of at most DAY_PART_FILES files, as writeQueue's.
    expect(Math.max(...statements)).toBeLessThanOrEqual(DAY_PART_FILES);
  });

  it('a listing with nothing in the window writes nothing', async () => {
    // The line's own day only (a later date is past the listing: not real).
    const files = drive(2_000).filter((f) => (f.modifiedTime ?? '').startsWith(LINE));
    expect(files.length).toBeGreaterThan(0);
    const { rows, buffer } = await feed(files, W, Infinity);
    expect(rows).toEqual([]);
    expect(buffer.days).toBe(0);
  });
});

describe('openQueueWriter', () => {
  const D = 'drive-1';
  const scopeDrive = (): ScopeDrive & { id: string } => ({
    id: D,
    folderId: 'f',
    name: 'Acme',
    bootstrapCursor: null,
    bootstrapCompletedAt: null,
    backfillLine: null,
    forwardCursorAt: null,
    structureClassification: null,
  });
  const opts = { listedAt: LISTED_AT, driveStart: null, lineYmd: LINE, cursor: null };

  beforeEach(() => {
    db.rows = [];
    db.statements = [];
    db.lines = new Map([[D, null]]);
  });

  it('writes rows as days fill, and sets the line only in finish()', async () => {
    const files = drive(10_000);
    const drive1 = scopeDrive();
    const w = await openQueueWriter(drive1, opts);
    for (let i = 0; i < files.length; i += 1000) await w.addPage(files.slice(i, i + 1000));
    // The migration day filled two parts while listing; no line yet: partial.
    expect(db.rows.length).toBeGreaterThanOrEqual(2);
    expect(await isPartialQueue(D)).toBe(true);
    const result = await w.finish();
    expect(db.lines.get(D)?.toISOString().slice(0, 10)).toBe(LINE);
    expect(drive1.backfillLine).toBe(LINE);
    expect(await isPartialQueue(D)).toBe(false);
    expect(result.rows).toBe(db.rows.length);
    expect(result.days).toBe(new Set(db.rows.map((r) => r.day.getTime())).size);
    const want = today(files, { ...opts, driveStart: null });
    expect(result.rows).toBe(want.length);
    // The line set, a later discard never touches the queue; abort is a no-op.
    expect(await discardPartialQueue(D)).toBe(0);
    await w.abort();
    expect(db.rows).toHaveLength(result.rows);
    await expect(w.addPage([])).rejects.toThrow(/finished/);
  });

  it('abort() deletes what was written, and leaves no line', async () => {
    const w = await openQueueWriter(scopeDrive(), opts);
    await w.addPage(drive(0));
    expect(db.rows.length).toBe(2);
    await w.abort();
    expect(db.rows).toEqual([]);
    expect(db.lines.get(D)).toBeNull();
    await expect(w.finish()).rejects.toThrow(/aborted/);
  });

  it('a partial queue left by a dead run is discarded when the drive is listed again', async () => {
    const dead = await openQueueWriter(scopeDrive(), opts);
    await dead.addPage(drive(0)); // the process dies here: no finish, no abort
    expect(await isPartialQueue(D)).toBe(true);

    const files = drive(5_000);
    const w = await openQueueWriter(scopeDrive(), opts);
    expect(db.rows).toEqual([]);
    for (let i = 0; i < files.length; i += 1000) await w.addPage(files.slice(i, i + 1000));
    const { rows } = await w.finish();
    // No unique (drive, day, part) clash with the dead run's rows, and the
    // queue is the listing's alone.
    expect(rows).toBe(today(files, { ...opts, driveStart: null }).length);
    expect(byDay(db.rows)).toEqual(byDay(today(files, { ...opts, driveStart: null })));
  });

  it('refuses a drive whose queue was already written', async () => {
    db.lines.set(D, new Date(`${LINE}T00:00:00Z`));
    await expect(openQueueWriter(scopeDrive(), opts)).rejects.toThrow(
      /already has a backfill line/,
    );
  });
});

describe('listAndQueueDrive', () => {
  const D = 'drive-2';
  const scopeDrive = (cursor: string | null = null): ScopeDrive & { id: string } => ({
    id: D,
    folderId: 'f',
    name: 'Acme',
    bootstrapCursor: cursor,
    bootstrapCompletedAt: null,
    backfillLine: null,
    forwardCursorAt: null,
    structureClassification: null,
  });
  const pagesOf = (files: TraversedFile[]) => {
    const out: TraversedFile[][] = [];
    for (let i = 0; i < files.length; i += 1000) out.push(files.slice(i, i + 1000));
    return out;
  };

  beforeEach(() => {
    db.rows = [];
    db.lines = new Map([[D, null]]);
    listing.failAfter = null;
  });

  it('queues the listing, from the drive cursor to the line, and sets the line', async () => {
    const files = drive(8_000);
    listing.pages = pagesOf(files);
    const d = scopeDrive('2011-01-01');
    const result = await listAndQueueDrive(d, 'f', 'Acme', LINE, LISTED_AT);
    const want = today(files, {
      listedAt: LISTED_AT,
      driveStart: null,
      lineYmd: LINE,
      cursor: '2011-01-01',
    });
    expect(byDay(db.rows)).toEqual(byDay(want));
    expect(result.rows).toBe(db.rows.length);
    expect(d.backfillLine).toBe(LINE);
    expect(db.lines.get(D)).not.toBeNull();
  });

  it('a listing that fails part-way deletes its rows and rethrows', async () => {
    listing.pages = pagesOf(drive(8_000));
    listing.failAfter = 7;
    await expect(listAndQueueDrive(scopeDrive(), 'f', 'Acme', LINE, LISTED_AT)).rejects.toThrow(
      'listing died',
    );
    expect(db.rows).toEqual([]);
    expect(db.lines.get(D)).toBeNull();
  });
});
