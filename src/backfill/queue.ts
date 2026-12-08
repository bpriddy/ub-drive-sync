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
import type { DayBucket } from './days';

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
interface PartRow {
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
): Promise<Map<string, boolean>> {
  const now = new Date();
  const done = new Map<string, boolean>();
  await prisma.$transaction(async (tx) => {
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
  });
  for (const drive of drives) {
    const cursor =
      drive.bootstrapCursor && drive.bootstrapCursor > day ? drive.bootstrapCursor : day;
    drive.bootstrapCursor = cursor;
    if (done.get(drive.id)) drive.bootstrapCompletedAt = now;
  }
  return done;
}
