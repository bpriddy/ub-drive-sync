/**
 * The merged marker on a backfill day's run row (D54, ub-drive-sync#115).
 *
 * Once a day's merge has written (synthesis, persist, ideas), running it again
 * would write everything twice. So before the drain, the day's run row is
 * marked: the first line of its `log_summary` (no schema change) is
 *
 *   [merged] 2024-03-02 rows=<queue row id>,<queue row id>,…
 *
 * naming the queue rows that merge read. A retry, the scheduler's or
 * backfill-pending's, that finds the marker only drains those rows. Rows that
 * reached the queue for that date afterwards (a drive linked later) are not
 * drained with them: they open as a normal day after.
 *
 * Kept apart from backfill-queue.ts so the backfill engine (run.ts) can use it
 * without loading the queue drainer.
 */
import { prisma } from '../prisma';

export const MERGED_MARKER = '[merged]';

/** The marker line for `day`, merged from the queue rows `rowIds`. */
export function mergedMarker(day: string, rowIds: readonly string[]): string {
  return `${MERGED_MARKER} ${day} rows=${rowIds.join(',')}`;
}

/** The marker on a row's log_summary, or null when it has none. */
export function parseMergedMarker(
  logSummary: string | null | undefined,
): { day: string; rowIds: string[] } | null {
  const first = logSummary?.split('\n', 1)[0] ?? '';
  const m = /^\[merged\] (\d{4}-\d{2}-\d{2}) rows=([0-9a-zA-Z,_-]*)$/.exec(first);
  if (!m) return null;
  return { day: m[1]!, rowIds: m[2]!.split(',').filter((id) => id.length > 0) };
}

/**
 * Mark a running day row as merged from `rowIds`, before its drain. Returns
 * the marker line (kept on the row's later log writes), or null when the row
 * is no longer running.
 */
export async function markDayMerged(
  id: string,
  day: string,
  rowIds: readonly string[],
): Promise<string | null> {
  const marker = mergedMarker(day, rowIds);
  const res = await prisma.driveSyncRun.updateMany({
    where: { id, status: 'running' },
    data: { logSummary: `${marker}\nmerged; the drain follows` },
  });
  return res.count > 0 ? marker : null;
}

/** A merged day taken over: its row, the queue rows still to drain, and its marker. */
export interface MergedDay {
  runId: string;
  rowIds: string[];
  marker: string;
}

/**
 * A day of this scope that was merged but never drained, taken over so it is
 * only drained. It is the scope's LATEST row for `day` (a later row for the
 * same date, completed or not, means the marker is history), running or
 * failed, carrying a marker whose queue rows are still queued (none left: the
 * drain committed before its row was completed, so there is nothing to take
 * over). The row is set running again. Null when there is no such day.
 */
export async function takeOverMergedDay(
  scope: { accountId: string; officeId: string | null; mode: string },
  day: string,
): Promise<MergedDay | null> {
  const latest = await prisma.driveSyncRun.findFirst({
    where: {
      accountId: scope.accountId,
      officeId: scope.officeId,
      mode: scope.mode,
      day: new Date(`${day}T00:00:00Z`),
    },
    orderBy: [{ startedAt: 'desc' }, { requestedAt: 'desc' }],
    select: { id: true, status: true, logSummary: true },
  });
  if (!latest || (latest.status !== 'running' && latest.status !== 'failed')) return null;
  const marked = parseMergedMarker(latest.logSummary);
  if (!marked || marked.day !== day || marked.rowIds.length === 0) return null;
  const queued = await prisma.accountDriveBackfillFileList.findMany({
    where: { id: { in: marked.rowIds } },
    select: { id: true },
  });
  if (queued.length === 0) return null;
  await prisma.driveSyncRun.update({
    where: { id: latest.id },
    data: { status: 'running', completedAt: null, lastHeartbeatAt: new Date(), errorMessage: null },
  });
  const still = new Set(queued.map((r) => r.id));
  return {
    runId: latest.id,
    rowIds: marked.rowIds.filter((id) => still.has(id)),
    marker: mergedMarker(day, marked.rowIds),
  };
}

/** A taken-over day drained by backfill-pending: its row completed (only while running). */
export async function completeTakenOverDay(runId: string): Promise<void> {
  await prisma.driveSyncRun.updateMany({
    where: { id: runId, status: 'running' },
    data: {
      status: 'completed',
      completedAt: new Date(),
      errorMessage: null,
      logSummary: 'merged earlier; drained by a later run',
    },
  });
}
