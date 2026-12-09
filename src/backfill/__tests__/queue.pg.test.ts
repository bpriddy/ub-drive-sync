/**
 * The backfill queue (D53) on a real Postgres, at the size that broke the old
 * saved list: GLBL-Starbucks's 98,355 files (2026-12-08). The drive's queue is
 * written, its oldest day read and drained, and the process's peak RSS stays
 * far below the 2 GiB job limit.
 *
 * Skipped unless D53_PG_URL is set, and refused (the suite FAILS) unless it
 * points at a throwaway database on this machine. Setup:
 *
 *   docker run --rm -d --name d53-pg -p 55473:5432 -e POSTGRES_PASSWORD=password pgvector/pgvector:0.8.6-pg17
 *   docker exec d53-pg psql -U postgres -c 'CREATE DATABASE d53_scratch'
 *   # the schema = UB's migration chain, from a checkout of gcp-universal-backend:
 *   DATABASE_URL=postgresql://postgres:password@127.0.0.1:55473/d53_scratch \
 *     npx prisma migrate deploy   # (run in the UB checkout)
 *
 *   D53_PG_URL=postgresql://postgres:password@127.0.0.1:55473/d53_scratch \
 *     npx vitest run src/backfill/__tests__/queue.pg.test.ts
 *
 * The synthetic files carry realistic field sizes (33-char ids, names of
 * 20-60 chars, 60-120-char breadcrumb paths, ISO timestamps, a parent id, an
 * e-mail, a size: about 560 bytes each, as measured in prod) over 1,500 active
 * days, plus one migration day of 6,000 files cut into parts.
 *
 * D54 item H adds the page writer (openQueueWriter): the same 98k files made
 * one page of 1,000 at a time and never held together, each page spread over
 * 1,000 different days (the worst case for the open-day buffers), written as
 * the days fill; then a partial queue (the listing dies part-way) found and
 * discarded, and the drive listed again. The page tests run first, so their
 * RSS peak is not the whole-list test's.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { TraversedFile } from '../../drive/types';
import type { ScopeDrive } from '../../drive/scope';

const PG_URL = process.env.D53_PG_URL;

vi.hoisted(() => {
  if (process.env.D53_PG_URL) process.env.DATABASE_URL = process.env.D53_PG_URL;
  else process.env.DATABASE_URL ??= 'postgres://test/test';
});

const FILES = Number(process.env.D53_PG_FILES ?? 98_355);
const DAYS = 1_500;
const MIGRATION_DAY_FILES = 6_000;

function synthetic(i: number, day: string): TraversedFile {
  const pad = (n: number) => 'x'.repeat(n);
  return {
    id: `1${String(i).padStart(10, '0')}${pad(22)}`,
    name: `Deck ${i} ${pad(20 + (i % 40))}.pptx`,
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    parents: [`0${pad(32)}`],
    path: `Starbucks / Campaigns / ${pad(40 + (i % 60))} / Deck ${i}.pptx`,
    modifiedTime: `${day}T10:00:00.000Z`,
    modifiedByEmail: `person${i % 300}@example.com`,
    createdTime: `${day}T09:00:00.000Z`,
    size: 1_000_000 + i,
    isFolder: false,
  };
}

const START = Date.UTC(2007, 0, 1);
const dayOf = (i: number): string =>
  new Date(START + (i % DAYS) * 3 * 86_400_000).toISOString().slice(0, 10);

/**
 * The 98k drive one page at a time, as a listing would yield it: the same
 * files as the whole-list test below, never more than one page alive.
 */
function* syntheticPages(pageSize = 1_000): Generator<TraversedFile[]> {
  let page: TraversedFile[] = [];
  for (let i = 0; i < FILES - MIGRATION_DAY_FILES; i++) {
    page.push(synthetic(i, dayOf(i)));
    if (page.length === pageSize) {
      yield page;
      page = [];
    }
  }
  for (let i = 0; i < MIGRATION_DAY_FILES; i++) {
    page.push(synthetic(FILES + i, '2019-04-16'));
    if (page.length === pageSize) {
      yield page;
      page = [];
    }
  }
  if (page.length > 0) yield page;
}

/** Each day's file count, as the whole-list grouping would give it. */
function expectedDayCounts(): Map<string, number> {
  const counts = new Map<string, number>();
  for (let i = 0; i < FILES - MIGRATION_DAY_FILES; i++) {
    counts.set(dayOf(i), (counts.get(dayOf(i)) ?? 0) + 1);
  }
  counts.set('2019-04-16', (counts.get('2019-04-16') ?? 0) + MIGRATION_DAY_FILES);
  return counts;
}

function scopeDrive(id: string): ScopeDrive & { id: string } {
  return {
    id,
    folderId: 'f',
    name: 'Starbucks',
    bootstrapCursor: null,
    bootstrapCompletedAt: null,
    backfillLine: null,
    forwardCursorAt: null,
    structureClassification: null,
  };
}

function rssPeak(): { peak: () => number; heapPeak: () => number; stop: () => void } {
  let peak = process.memoryUsage().rss;
  let heapPeak = process.memoryUsage().heapUsed;
  const ticker = setInterval(() => {
    const m = process.memoryUsage();
    peak = Math.max(peak, m.rss);
    heapPeak = Math.max(heapPeak, m.heapUsed);
  }, 50);
  return { peak: () => peak, heapPeak: () => heapPeak, stop: () => clearInterval(ticker) };
}

const mib = (b: number): number => Math.round(b / 2 ** 20);

describe.skipIf(!PG_URL)('backfill queue on Postgres (98k files)', () => {
  let prisma: PrismaClient;
  let driveId: string;
  let pagesDriveId: string;
  let accountId: string;

  beforeAll(async () => {
    const host = new URL(PG_URL!).hostname;
    if (!['127.0.0.1', 'localhost'].includes(host)) {
      throw new Error(`D53_PG_URL must be a local throwaway database, not ${host}`);
    }
    ({ prisma } = await import('../../prisma'));
    const account = await prisma.account.create({
      data: { name: `D53 ${Date.now()}` },
      select: { id: true },
    });
    accountId = account.id;
    const drive = await prisma.accountDrive.create({
      data: { accountId, driveFolderId: `0D53${Date.now()}`, name: 'GLBL-Starbucks (synthetic)' },
      select: { id: true },
    });
    driveId = drive.id;
    const pagesDrive = await prisma.accountDrive.create({
      data: { accountId, driveFolderId: `0D54H${Date.now()}`, name: 'GLBL-Starbucks (pages)' },
      select: { id: true },
    });
    pagesDriveId = pagesDrive.id;
  }, 60_000);

  it('writes the queue page by page as days fill, with a flat memory peak', async () => {
    const { openQueueWriter, isPartialQueue, nextQueuedDay, queueSpan } = await import('../queue');
    const before = process.memoryUsage().rss;
    const rss = rssPeak();
    try {
      const drive = scopeDrive(pagesDriveId);
      const t0 = Date.now();
      const writer = await openQueueWriter(drive, {
        listedAt: '2026-12-08T15:00:00.000Z',
        driveStart: null,
        lineYmd: '2026-12-08',
        cursor: null,
      });
      let pages = 0;
      for (const page of syntheticPages()) {
        await writer.addPage(page);
        pages++;
        // Rows land while listing; the line does not.
        if (pages === 50) expect(await isPartialQueue(pagesDriveId)).toBe(true);
      }
      const { rows, days } = await writer.finish();
      const writeMs = Date.now() - t0;
      expect(await isPartialQueue(pagesDriveId)).toBe(false);

      // The same days and files per day as the whole-list grouping.
      const want = expectedDayCounts();
      expect(days).toBe(want.size);
      const got = await prisma.$queryRaw<Array<{ day: Date; n: bigint }>>`
        SELECT day, SUM(jsonb_array_length(files))::bigint AS n
        FROM account_drive_backfill_file_lists
        WHERE account_drive_id = ${pagesDriveId}::uuid GROUP BY day`;
      expect(got).toHaveLength(want.size);
      for (const r of got) {
        expect(Number(r.n)).toBe(want.get(r.day.toISOString().slice(0, 10)));
      }
      // Parts 0..n-1 per day, none over DAY_PART_FILES.
      const bad = await prisma.$queryRaw<Array<{ n: bigint }>>`
        SELECT COUNT(*)::bigint AS n FROM (
          SELECT day, MAX(part) AS hi, COUNT(*) AS c, MAX(jsonb_array_length(files)) AS big
          FROM account_drive_backfill_file_lists
          WHERE account_drive_id = ${pagesDriveId}::uuid GROUP BY day
        ) d WHERE hi <> c - 1 OR big > 2000`;
      expect(Number(bad[0]!.n)).toBe(0);
      expect((await queueSpan([pagesDriveId])).days).toBe(want.size);
      const migration = await prisma.accountDriveBackfillFileList.findMany({
        where: { accountDriveId: pagesDriveId, day: new Date('2019-04-16T00:00:00Z') },
        select: { id: true },
      });
      expect(migration.length).toBeGreaterThanOrEqual(3);
      const first = await nextQueuedDay([pagesDriveId]);
      expect(first?.day).toBe([...want.keys()].sort()[0]);

      console.log(
        `queue (pages): ${FILES} files in ${pages} pages, ${days} days, ${rows} rows; write ${writeMs} ms; ` +
          `RSS ${mib(before)} → peak ${mib(rss.peak())} MiB (+${mib(rss.peak() - before)}); heap peak ${mib(rss.heapPeak())} MiB`,
      );
      // Flat: the same bound at any size. Measured 2026-12-08 on a laptop:
      // +357 MiB at 98k, +392 MiB at 300k and at 1M (Prisma and the V8 heap's
      // own slack; the open days hold at most QUEUE_BUFFER_FILES files).
      // The whole-list path below: 519 MiB at 98k, 868 MiB at 300k.
      expect(rss.peak() - before).toBeLessThan(512 * 2 ** 20);
    } finally {
      rss.stop();
    }
  }, 600_000);

  it('a listing that dies part-way leaves a partial queue; it is discarded and listed again', async () => {
    const { openQueueWriter, isPartialQueue, discardPartialQueue, drivesWithQueue } =
      await import('../queue');
    await prisma.accountDrive.update({
      where: { id: pagesDriveId },
      data: { backfillLine: null },
    });
    await prisma.accountDriveBackfillFileList.deleteMany({
      where: { accountDriveId: pagesDriveId },
    });
    const opts = {
      listedAt: '2026-12-08T15:00:00.000Z',
      driveStart: null,
      lineYmd: '2026-12-08',
      cursor: null,
    };

    // The run dies after 60 pages: no finish(), no abort().
    const dead = await openQueueWriter(scopeDrive(pagesDriveId), opts);
    let n = 0;
    for (const page of syntheticPages()) {
      await dead.addPage(page);
      if (++n === 60) break;
    }
    const left = await prisma.accountDriveBackfillFileList.count({
      where: { accountDriveId: pagesDriveId },
    });
    expect(left).toBeGreaterThan(0);
    // runBackfill's check today sees a queue; isPartialQueue tells it apart.
    expect((await drivesWithQueue([pagesDriveId])).has(pagesDriveId)).toBe(true);
    expect(await isPartialQueue(pagesDriveId)).toBe(true);

    const t0 = Date.now();
    expect(await discardPartialQueue(pagesDriveId)).toBe(left);
    const discardMs = Date.now() - t0;
    expect(await isPartialQueue(pagesDriveId)).toBe(false);

    // Dies again; the next listing's writer discards the leftovers itself.
    const dead2 = await openQueueWriter(scopeDrive(pagesDriveId), opts);
    for (const page of syntheticPages()) {
      await dead2.addPage(page);
      if (++n === 90) break;
    }
    const writer = await openQueueWriter(scopeDrive(pagesDriveId), opts);
    for (const page of syntheticPages()) await writer.addPage(page);
    const { days } = await writer.finish();
    expect(days).toBe(expectedDayCounts().size);
    const total = await prisma.$queryRaw<Array<{ n: bigint }>>`
      SELECT SUM(jsonb_array_length(files))::bigint AS n
      FROM account_drive_backfill_file_lists WHERE account_drive_id = ${pagesDriveId}::uuid`;
    expect(Number(total[0]!.n)).toBe(FILES);
    // A finished queue is never discarded.
    expect(await discardPartialQueue(pagesDriveId)).toBe(0);
    console.log(
      `partial queue: ${left} row(s) left by a dead listing, discarded in ${discardMs} ms`,
    );
  }, 600_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.accountDrive.deleteMany({ where: { accountId } });
    await prisma.$disconnect();
  });

  it('writes, reads and drains the queue with a flat memory peak', async () => {
    const { groupFilesByDate } = await import('../days');
    const { writeQueue, nextQueuedDay, drainDay, queueSpan } = await import('../queue');

    let peak = process.memoryUsage().rss;
    const ticker = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
    }, 50);
    try {
      const start = Date.UTC(2007, 0, 1);
      const files: TraversedFile[] = [];
      for (let i = 0; i < FILES - MIGRATION_DAY_FILES; i++) {
        const day = new Date(start + (i % DAYS) * 3 * 86_400_000).toISOString().slice(0, 10);
        files.push(synthetic(i, day));
      }
      for (let i = 0; i < MIGRATION_DAY_FILES; i++) {
        files.push(synthetic(FILES + i, '2019-04-16'));
      }
      const days = groupFilesByDate(files, {
        listedAt: '2026-12-08T15:00:00.000Z',
        driveStart: null,
      });
      const drive: ScopeDrive & { id: string } = {
        id: driveId,
        folderId: 'f',
        name: 'Starbucks',
        bootstrapCursor: null,
        bootstrapCompletedAt: null,
        backfillLine: null,
        forwardCursorAt: null,
        structureClassification: null,
      };

      const t0 = Date.now();
      const { rows } = await writeQueue(drive, days, '2026-12-08');
      const writeMs = Date.now() - t0;
      expect(rows).toBeGreaterThanOrEqual(days.length);
      const span = await queueSpan([driveId]);
      expect(span.days).toBe(days.length);

      const first = await nextQueuedDay([driveId]);
      expect(first?.day).toBe(days[0]!.date);
      await drainDay(
        [drive],
        first!.day,
        first!.rows.map((r) => r.id),
      );

      // The migration day: every part comes back as one day.
      await prisma.accountDriveBackfillFileList.deleteMany({
        where: { accountDriveId: driveId, day: { lt: new Date('2019-04-16T00:00:00Z') } },
      });
      const migration = await nextQueuedDay([driveId]);
      expect(migration?.day).toBe('2019-04-16');
      expect(migration!.rows.flatMap((r) => r.files)).toHaveLength(
        days.find((d) => d.date === '2019-04-16')!.files.length,
      );

      const line = await prisma.accountDrive.findUniqueOrThrow({
        where: { id: driveId },
        select: { backfillLine: true, bootstrapCursor: true },
      });
      expect(line.backfillLine?.toISOString().slice(0, 10)).toBe('2026-12-08');

      console.log(
        `queue: ${FILES} files, ${days.length} days, ${rows} rows; write ${writeMs} ms; peak RSS ${Math.round(peak / 2 ** 20)} MiB`,
      );
      expect(peak).toBeLessThan((FILES > 200_000 ? 2048 : 1024) * 2 ** 20);
    } finally {
      clearInterval(ticker);
    }
  }, 600_000);
});
