/**
 * List a drive and write its backfill queue page by page (gcp-universal-backend
 * D54, ub-drive-sync#115 item H): the listing (gatherFilePagesAuto) feeds the
 * queue's page writer (openQueueWriter, queue.ts) one files.list page at a
 * time, so memory stays flat however big the drive is.
 *
 * The page counterpart of runBackfill's listing step (gatherFilesAuto,
 * groupFilesByDate, the line and cursor filter, writeQueue), with the same
 * queue as its result. Kept apart from queue.ts so the queue does not load
 * the Drive client.
 */

import { driveStartTime } from '../drive/client';
import type { ScopeDrive } from '../drive/scope';
import { log } from '../scan/output';
import { gatherFilePagesAuto } from './discovery';
import { openQueueWriter } from './queue';

/**
 * List the drive's folder (`folderId`, `label` for paths), date each file,
 * and queue the days before `lineYmd` and after the drive's cursor, then set
 * the line. On any failure the rows written so far are deleted and the error
 * is rethrown; if the process dies instead, they are left as a partial queue
 * (rows, no line) for isPartialQueue / discardPartialQueue.
 */
export async function listAndQueueDrive(
  drive: ScopeDrive & { id: string },
  folderId: string,
  label: string,
  lineYmd: string,
  listedAt: string,
): Promise<{ rows: number; days: number }> {
  // Fetched first: each page is dated as it arrives, the drive's start being
  // the last fallback.
  const driveStart = await driveStartTime(folderId);
  const writer = await openQueueWriter(drive, {
    listedAt,
    driveStart,
    lineYmd,
    cursor: drive.bootstrapCursor,
  });
  let listed = 0;
  try {
    for await (const page of gatherFilePagesAuto(folderId, label)) {
      listed += page.length;
      await writer.addPage(page);
    }
    log(`  Files in folder: ${listed}`);
    const result = await writer.finish();
    log(
      `  ✓ Queued ${result.days} day(s), ${result.rows} row(s), before ${lineYmd} (drive started ${driveStart ?? 'unknown'})`,
    );
    return result;
  } catch (err) {
    await writer.abort().catch((abortErr: unknown) => {
      log(
        `  ⚠ could not delete the partial queue (${abortErr instanceof Error ? abortErr.message : String(abortErr)}); the next run discards it`,
      );
    });
    throw err;
  }
}
