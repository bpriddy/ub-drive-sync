/**
 * backfill-queue.ts — the drive_sync_runs queue.
 *
 * Every request, backfill (`bootstrap`) and `forward` alike, is the
 * scheduler's (D54, ub-drive-sync#115; src/sched/run-scheduler.ts), run by
 * the `scheduler`, `backfill-pending` and `forward-all` modes (main.ts). This
 * file holds the queue side of it: the claims (claimPendingRequests, below),
 * the batched heartbeat, the hand-back, the day rows, the stale reclaim, and
 * forward-all's enqueue. The one-row-at-a-time drain (claimNext and
 * processBackfillQueue) and the one-day-per-row continuation chain are gone.
 *
 * Trigger model: gub-admin's Backfill button runs `backfill-pending`
 * (`triggerDriveSyncJob({ mode: 'backfill-pending' })`), and Cloud
 * Scheduler's forward tick runs `forward-all`, which enqueues a forward
 * request per eligible scope first. Either way the requests are drained by
 * the one scheduler that holds the single-instance lock.
 */

import { Prisma } from '@prisma/client';
import { config } from '../config';
import { prisma } from '../prisma';

/** Stale-running recovery threshold — see project_drive_sync_architecture.md "Self-healing reapers". */
/**
 * Reclaim threshold = 3× heartbeat interval. The engine writes a
 * heartbeat every HEARTBEAT_INTERVAL_MS during a scan; three missed
 * cycles → almost certainly dead (network blip, GC pause, slow LLM
 * call can each eat 1 cycle; 3 in a row is the crash signal).
 *
 * Was 60 min (started_at-based), missed OOM crashes mid-scan because
 * started_at is set once at claim and never updated — a row claimed
 * 40 min ago looked identical whether the engine was humming along or
 * SIGKILL'd at minute 30. Now it's heartbeat-derived liveness.
 */
const STALE_RUNNING_MS = 15 * 60 * 1_000; // 15 minutes
const HEARTBEAT_INTERVAL_MS = 5 * 60 * 1_000; // 5 minutes
const LOG_SUMMARY_TAIL_LINES = 40;
const LOG_SUMMARY_MAX_BYTES = 2_000;
/**
 * DRIVE_SYNC_SYSTEM_STAFF_ID — seeded by migration 20260525100000. Day rows
 * and forward-all's requests are written by the engine, not a real operator
 * click; we attribute them to this system identity so the audit trail is
 * clear and there's no FK back to a human staff row.
 */
const DRIVE_SYNC_SYSTEM_STAFF_ID = 'dcd5d8e3-0000-4000-a000-000000000001';

function tailLogSummary(capture: string[]): string {
  const tail = capture.slice(-LOG_SUMMARY_TAIL_LINES).join('\n');
  if (tail.length <= LOG_SUMMARY_MAX_BYTES) return tail;
  return '…\n' + tail.slice(tail.length - LOG_SUMMARY_MAX_BYTES);
}

/**
 * Reset `running` rows whose liveness pulse is older than STALE_RUNNING_MS
 * back to `pending`. Runs when a scheduler starts, and every few minutes while it runs.
 *
 * Uses last_heartbeat_at as the primary liveness signal; falls back to
 * started_at for rows from before the heartbeat column existed (NULL).
 * Heartbeat is written on claim + every HEARTBEAT_INTERVAL_MS while the
 * scheduler holds the row (ClaimHeartbeat), so missing it for STALE_RUNNING_MS (3× interval) means
 * the worker is almost certainly dead (OOM SIGKILL, container restart,
 * network partition that closed the DB connection, etc.).
 *
 * Mirrors gub-research-worker's reclaimStaleRunning — name kept identical
 * for cross-repo grep-ability.
 */
async function reclaimStaleRunning(): Promise<number> {
  const cutoff = new Date(Date.now() - STALE_RUNNING_MS);
  // A scheduler's day row (D54: its day is set when it is created) is a
  // record, not a request: if its process died, the day failed (a merged
  // marker on it stays, so the next claim only drains the day). Its scope's
  // request row is reset to pending below and carries the scope on.
  await prisma.driveSyncRun.updateMany({
    where: {
      status: 'running',
      day: { not: null },
      lastHeartbeatAt: { lt: cutoff },
    },
    data: {
      status: 'failed',
      completedAt: new Date(),
      errorMessage: 'stale: the scheduler running this day died; its request carries the scope on',
    },
  });
  // Back to pending one row at a time: one pending request per scope is a
  // unique index (gcp-universal-backend#368), so a row whose scope already
  // has a pending request is failed as a duplicate instead.
  const stale = await prisma.driveSyncRun.findMany({
    where: {
      status: 'running',
      day: null,
      OR: [
        { lastHeartbeatAt: { lt: cutoff } },
        // Legacy rows pre-heartbeat — fall back to started_at so we don't
        // either reclaim healthy in-flight pre-deploy rows OR leave them
        // running forever. After all pre-deploy rows terminate this OR
        // branch goes cold; can drop later.
        { lastHeartbeatAt: null, startedAt: { lt: cutoff } },
      ],
    },
    select: { id: true },
  });
  let reclaimed = 0;
  for (const { id } of stale) {
    if (
      await toPendingOrDuplicate(
        id,
        { errorMessage: 'reclaimed: stale running (heartbeat missed — worker died)' },
        'reclaimed: stale running, but its scope already has a pending request',
      )
    ) {
      reclaimed++;
    }
  }
  return reclaimed;
}

/**
 * A unique violation: Prisma's P2002, or Postgres 23505 from raw SQL. Since
 * gcp-universal-backend#368 a second pending request for a scope is one
 * (`drive_sync_runs_one_pending_per_scope`): it means "already queued".
 */
export function isUniqueViolation(err: unknown): boolean {
  const e = err as { code?: unknown; meta?: { code?: unknown } } | null;
  return e?.code === 'P2002' || e?.code === '23505' || e?.meta?.code === '23505';
}

/**
 * Flip a running row to pending with `data`; when its scope already has a
 * pending request (the unique index), fail it instead with `duplicateNote`:
 * the scope stays queued once. Only a running row is touched. Returns true
 * when the row went back to pending.
 */
async function toPendingOrDuplicate(
  id: string,
  data: Prisma.DriveSyncRunUpdateManyMutationInput,
  duplicateNote: string,
): Promise<boolean> {
  try {
    const res = await prisma.driveSyncRun.updateMany({
      where: { id, status: 'running' },
      data: { ...data, status: 'pending' },
    });
    return res.count > 0;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    await prisma.driveSyncRun.updateMany({
      where: { id, status: 'running' },
      data: { status: 'failed', completedAt: new Date(), errorMessage: duplicateNote },
    });
    return false;
  }
}

/**
 * forward-all's enqueue: a `forward` request for every eligible scope that has
 * none pending or running. A scope queued between the check and the create
 * hits the one-pending-per-scope index (gcp-universal-backend#368) and counts
 * as in flight, not as a failure.
 */
export async function enqueueForwardRuns(
  scopes: ReadonlyArray<{ accountId: string; officeId: string | null }>,
): Promise<{ enqueued: number; skippedInFlight: number }> {
  let enqueued = 0;
  let skippedInFlight = 0;
  for (const sc of scopes) {
    const inFlight = await prisma.driveSyncRun.findFirst({
      where: {
        accountId: sc.accountId,
        officeId: sc.officeId,
        mode: 'forward',
        status: { in: ['pending', 'running'] },
      },
      select: { id: true },
    });
    if (inFlight) {
      skippedInFlight += 1;
      continue;
    }
    try {
      await prisma.driveSyncRun.create({
        data: {
          accountId: sc.accountId,
          officeId: sc.officeId,
          mode: 'forward',
          requestedBy: DRIVE_SYNC_SYSTEM_STAFF_ID,
          allRemaining: false,
          logSummary: 'scheduled forward-all enqueue',
        },
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      skippedInFlight += 1;
      continue;
    }
    enqueued += 1;
  }
  return { enqueued, skippedInFlight };
}

// ── Scheduler claims (D54, ub-drive-sync#115) ───────────────────────────────
//
// The scheduler is one long-lived execution that runs many scopes at once. It
// claims pending requests of both modes in batches (claimPendingRequests)
// while it has room, and has no continuation chain: a backfill scope runs to
// the end of its queue in this process, a forward request runs its window.
//
// The request's row is the scope's claim, held `running` for the scope's
// whole life in the process, so no other claim (here, or another execution)
// can take the scope between two of its days, and a scope's forward window
// and its backfill never run at once.
// Every day is recorded on its own row (createDayRun: `day` is set when it is
// created, which also keeps day rows out of every claim), so drive_sync_runs
// stays one row per scope and day. One batched heartbeat covers them all
// (ClaimHeartbeat). When the scope ends, its request completes (drained),
// fails (out of retries), or is handed back to pending at its old place in
// line (handBackScope: a stop, a trial limit, a scope not on the queue). A
// forward request writes no day row: its request row is its window's run row.

/** A request the scheduler claimed: the scope's claim while it runs. */
export interface ClaimedRequest {
  id: string;
  accountId: string;
  /** The scope's office (D48); null: the account's global drives. */
  officeId: string | null;
  mode: string;
  attempts: number;
  allRemaining: boolean;
  errorMessage: string | null;
  /** Its place in line, kept by every row the scope writes after it. */
  requestedAt: Date;
}

/** Which scopes the scheduler may claim (SCHED_SCOPE_FILTER, resolved). */
export interface ScopeFilter {
  /** Every scope of these accounts. */
  accountIds: string[];
  /** These scopes (an account_drive's account and office). */
  scopes: Array<{ accountId: string; officeId: string | null }>;
}

/**
 * Resolve SCHED_SCOPE_FILTER's ids: an account_drives id stands for its
 * scope (account and office); any other id is taken as an account id.
 */
export async function resolveScopeFilter(ids: readonly string[]): Promise<ScopeFilter> {
  const drives = await prisma.accountDrive.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, accountId: true, officeId: true },
  });
  const driveIds = new Set(drives.map((d) => d.id));
  return {
    accountIds: ids.filter((id) => !driveIds.has(id)),
    scopes: drives.map((d) => ({ accountId: d.accountId, officeId: d.officeId })),
  };
}

const CLAIM_SELECT = {
  id: true,
  accountId: true,
  officeId: true,
  mode: true,
  attempts: true,
  allRemaining: true,
  errorMessage: true,
  requestedAt: true,
} as const;

/**
 * Claim up to `limit` due pending requests of `modes`, oldest first, in one
 * transaction (FOR UPDATE SKIP LOCKED). A row is skipped when its scope
 * already has a running row of any mode (this process's claims and day rows,
 * or another execution's), when it is a day row, when it is in `excludeIds`,
 * or when it is outside `filter`. Two pending rows of one scope (a forward
 * and a bootstrap request, say) are never claimed together: the later one
 * stays pending. So a scope's forward window and its backfill never run at
 * once.
 */
export async function claimPendingRequests(o: {
  modes: readonly string[];
  limit: number;
  excludeIds?: readonly string[];
  filter?: ScopeFilter | null;
}): Promise<ClaimedRequest[]> {
  if (o.limit < 1) return [];
  const exclude = [...(o.excludeIds ?? [])];
  const f = o.filter;
  const inFilter = f
    ? Prisma.sql`AND (d.account_id = ANY(${f.accountIds}::uuid[])${
        f.scopes.length > 0
          ? Prisma.sql` OR ${Prisma.join(
              f.scopes.map(
                (s) =>
                  Prisma.sql`(d.account_id = ${s.accountId}::uuid AND d.office_id IS NOT DISTINCT FROM ${s.officeId}::uuid)`,
              ),
              ' OR ',
            )}`
          : Prisma.empty
      })`
    : Prisma.empty;
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{ id: string; account_id: string; office_id: string | null }>
    >`
      SELECT d.id, d.account_id, d.office_id FROM drive_sync_runs d
      WHERE d.status = 'pending'
        AND d.mode = ANY(${[...o.modes]}::text[])
        AND d.day IS NULL
        AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= NOW())
        AND NOT (d.id = ANY(${exclude}::uuid[]))
        AND NOT EXISTS (
          SELECT 1 FROM drive_sync_runs r
          WHERE r.status = 'running'
            AND r.account_id = d.account_id
            AND r.office_id IS NOT DISTINCT FROM d.office_id
        )
        ${inFilter}
      ORDER BY d.requested_at
      LIMIT ${o.limit}
      FOR UPDATE OF d SKIP LOCKED
    `;
    // One row per scope: the oldest.
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const r of rows) {
      const key = `${r.account_id}:${r.office_id ?? 'global'}`;
      if (seen.has(key)) continue;
      seen.add(key);
      ids.push(r.id);
    }
    if (ids.length === 0) return [];
    const now = new Date();
    await tx.driveSyncRun.updateMany({
      where: { id: { in: ids } },
      data: {
        status: 'running',
        startedAt: now,
        lastHeartbeatAt: now,
        attempts: { increment: 1 },
      },
    });
    const claimed = await tx.driveSyncRun.findMany({
      where: { id: { in: ids } },
      select: CLAIM_SELECT,
    });
    return claimed.sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime());
  }, schedulerTx());
}

/**
 * The scheduler's transactions wait PERSIST_TX_MAX_WAIT_MS for a pooled
 * connection (D54) and get SCHEDULER_TX_TIMEOUT_MS to finish. Prisma's 5 s
 * default is too short under a full backfill: a claim took 6.45 s on
 * 2026-12-10 (a busy event loop and a large queue) and its commit failed.
 */
const SCHEDULER_TX_TIMEOUT_MS = 60_000;

function schedulerTx(): { maxWait?: number; timeout: number } {
  const maxWait = (config as { PERSIST_TX_MAX_WAIT_MS?: number }).PERSIST_TX_MAX_WAIT_MS;
  return maxWait === undefined
    ? { timeout: SCHEDULER_TX_TIMEOUT_MS }
    : { maxWait, timeout: SCHEDULER_TX_TIMEOUT_MS };
}

/** reclaimStaleRunning, for the scheduler: on start and every few minutes. */
export function reclaimStaleClaims(): Promise<number> {
  return reclaimStaleRunning();
}

/**
 * One heartbeat for every row the scheduler holds: a single updateMany over
 * `liveIds()` every HEARTBEAT_INTERVAL_MS. Best effort: a failed beat is logged, and the next one tries again.
 */
export class ClaimHeartbeat {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly liveIds: () => string[],
    private readonly intervalMs = HEARTBEAT_INTERVAL_MS,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.beat(), this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async beat(): Promise<number> {
    const ids = this.liveIds();
    if (ids.length === 0) return 0;
    try {
      const res = await prisma.driveSyncRun.updateMany({
        where: { id: { in: ids }, status: 'running' },
        data: { lastHeartbeatAt: new Date() },
      });
      return res.count;
    } catch (err) {
      console.warn(
        JSON.stringify({
          msg: 'backfill-queue.heartbeat_failed',
          rows: ids.length,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return 0;
    }
  }
}

/**
 * Hand a scope back, in one transaction: its request row is pending again at
 * its old place in line (requested_at untouched, the claim not counted as an
 * attempt); its open day row, if any, is failed as released (the day was not
 * drained: the next claim reads it again); a day row whose day drained but
 * whose completion failed is completed. The request is the scope's only row
 * this process leaves pending, so a hand-back leaves exactly one. Only rows
 * still running are touched, so a second hand-back changes nothing.
 * Returns whether the request was handed back.
 */
export async function handBackScope(
  req: ClaimedRequest,
  o: { why: string; openDayRunIds?: readonly string[]; drainedRunIds?: readonly string[] },
): Promise<boolean> {
  try {
    return await handBackTx(req, o, 'pending');
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    // The scope already has a pending request (someone clicked Backfill
    // meanwhile; the unique index, gcp-universal-backend#368): ours is
    // cancelled, and the queued one takes our place in line.
    return handBackTx(req, o, 'superseded');
  }
}

async function handBackTx(
  req: ClaimedRequest,
  o: { why: string; openDayRunIds?: readonly string[]; drainedRunIds?: readonly string[] },
  as: 'pending' | 'superseded',
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const now = new Date();
    if (o.openDayRunIds && o.openDayRunIds.length > 0) {
      await tx.driveSyncRun.updateMany({
        where: { id: { in: [...o.openDayRunIds] }, status: 'running' },
        data: { status: 'failed', completedAt: now, errorMessage: o.why },
      });
    }
    if (o.drainedRunIds && o.drainedRunIds.length > 0) {
      await tx.driveSyncRun.updateMany({
        where: { id: { in: [...o.drainedRunIds] }, status: 'running' },
        data: { status: 'completed', completedAt: now, errorMessage: null },
      });
    }
    if (as === 'pending') {
      const res = await tx.driveSyncRun.updateMany({
        where: { id: req.id, status: 'running' },
        data: {
          status: 'pending',
          startedAt: null,
          attempts: { decrement: 1 },
          logSummary: o.why,
        },
      });
      return res.count > 0;
    }
    const res = await tx.driveSyncRun.updateMany({
      where: { id: req.id, status: 'running' },
      data: {
        status: 'failed',
        completedAt: now,
        errorMessage: `${o.why} — superseded: the scope already has a pending request`,
      },
    });
    await tx.driveSyncRun.updateMany({
      where: {
        accountId: req.accountId,
        officeId: req.officeId,
        mode: req.mode,
        status: 'pending',
        requestedAt: { gt: req.requestedAt },
      },
      data: { requestedAt: req.requestedAt },
    });
    return res.count > 0;
  }, schedulerTx());
}

/**
 * A day's run row (D54): running from now, recorded as the system staff, at the request's place in line, with its `day` set
 * from the start (which keeps it out of every claim).
 */
export async function createDayRun(req: ClaimedRequest, day: string): Promise<string> {
  const now = new Date();
  const row = await prisma.driveSyncRun.create({
    data: {
      accountId: req.accountId,
      officeId: req.officeId,
      mode: req.mode,
      allRemaining: true,
      requestedBy: DRIVE_SYNC_SYSTEM_STAFF_ID,
      requestedAt: req.requestedAt,
      status: 'running',
      startedAt: now,
      lastHeartbeatAt: now,
      attempts: 1,
      day: new Date(`${day}T00:00:00Z`),
      logSummary: `day ${day} of request ${req.id}`,
    },
    select: { id: true },
  });
  return row.id;
}

// The merged marker (D54): see day-runs.ts.
export {
  MERGED_MARKER,
  markDayMerged,
  takeOverMergedDay,
  parseMergedMarker,
  type MergedDay,
} from './day-runs';

/**
 * A row done: completed with its day and files and the tail of its log. Only
 * a row still running: returns false when it is not (handed back meanwhile).
 * `flag`: why a completed day still needs a re-run (cutOffFlag), kept in
 * error_message; a completed row with an error_message is flagged.
 */
export async function completeDayRun(
  id: string,
  r: { day: string | null; filesProcessed: number; captureLog: string[]; flag?: string | null },
): Promise<boolean> {
  const res = await prisma.driveSyncRun.updateMany({
    where: { id, status: 'running' },
    data: {
      status: 'completed',
      completedAt: new Date(),
      // A day row keeps the day it was created with; a request row has none.
      ...(r.day ? { day: new Date(`${r.day}T00:00:00Z`) } : {}),
      // A day row's files, or a forward request's (its row is its window's run
      // row). A later completion with no count (a retry) leaves it alone.
      ...(r.day || r.filesProcessed > 0 ? { filesProcessed: r.filesProcessed } : {}),
      ...(r.captureLog.length > 0 ? { logSummary: tailLogSummary(r.captureLog) } : {}),
      nextAttemptAt: null,
      errorMessage: r.flag ?? null,
    },
  });
  return res.count > 0;
}

/** A day row's log: the merged marker (day-runs.ts) first when its merge has written, then the tail. */
function dayLog(captureLog: string[], marker: string | null): string {
  const tail = tailLogSummary(captureLog);
  return marker ? `${marker}\n${tail}` : tail;
}

/**
 * A day that failed and will be retried in this process: its row keeps
 * running, with the error. `marker`: its merge had written (the marker line stays first).
 */
export async function noteDayRetry(
  id: string,
  error: string,
  captureLog: string[],
  marker: string | null = null,
): Promise<void> {
  await prisma.driveSyncRun.updateMany({
    where: { id, status: 'running' },
    data: {
      errorMessage: error,
      logSummary: dayLog(captureLog, marker),
      attempts: { increment: 1 },
    },
  });
}

/**
 * A row out of retries: failed, terminally.
 * Only a running row. A day whose merge had written keeps its marker, so the
 * next claim only drains it.
 */
export async function failDayRun(
  id: string,
  error: string,
  captureLog: string[],
  marker: string | null = null,
): Promise<boolean> {
  const res = await prisma.driveSyncRun.updateMany({
    where: { id, status: 'running' },
    data: {
      status: 'failed',
      completedAt: new Date(),
      errorMessage: error,
      logSummary: dayLog(captureLog, marker),
      nextAttemptAt: null,
    },
  });
  return res.count > 0;
}
