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

describe.skipIf(!PG_URL)('backfill queue on Postgres (98k files)', () => {
  let prisma: PrismaClient;
  let driveId: string;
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
  }, 60_000);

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
