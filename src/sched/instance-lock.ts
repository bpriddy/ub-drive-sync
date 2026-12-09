/**
 * One scheduler at a time (D54, ub-drive-sync#115). Every Backfill click
 * starts an execution, and each runs a long-lived scheduler; two at once
 * would put two office scopes of one account in different processes, where
 * the per-process locks (account-lock.ts) and the idea cache check don't
 * reach. So a scheduler first takes a Postgres session advisory lock on one
 * fixed key and holds it for its whole run; an execution that can't get it
 * skips the scheduler (the running one's idle claim picks its requests up),
 * unless the holder is a trial limited to some scopes (SCHED_SCOPE_FILTER):
 * its claim never reaches the other scopes, so a full scheduler waits for it
 * instead (lockHolder, run-scheduler.ts). On 2026-12-09 every queued
 * backfill exited behind a Starbucks-only trial and nothing ran for 5 hours.
 *
 * The holder says which kind it is through its session's application_name,
 * which pg_stat_activity shows to the other executions.
 *
 * A session lock lives on one connection, so it is taken on a dedicated
 * PrismaClient with `connection_limit=1`, never on the shared pool (a pooled
 * connection would hand the lock to whichever query ran on it). The lock is
 * released by pg_advisory_unlock and by closing that connection, and
 * Postgres drops it if the process dies.
 *
 * The holder also checks that it still has the lock (watchLock). On
 * 2026-12-09 three schedulers ran at once: each lost its lock within half an
 * hour, unnoticed. If the client replaces a dropped connection behind our
 * back, the new session holds nothing and every query still succeeds. So
 * every WATCH_MS the lock's own session is asked whether it holds the lock.
 * If not, the lock is taken again when it's free. When another scheduler has
 * it, or the session can't be asked twice running, `lost` aborts and the
 * scheduler stops (run-scheduler.ts).
 */
import { PrismaClient } from '@prisma/client';

/** The lock's name; Postgres hashes it to the advisory key. */
export const SCHEDULER_LOCK_NAME = 'ub-drive-sync.scheduler';

/** How often the holder checks its lock; also keeps the session from idling out. */
const WATCH_MS = 15_000;
/** Checks that may fail in a row (the session unreachable) before the lock counts as lost. */
const MAX_WATCH_FAILURES = 2;

/** Which scopes the scheduler claims: every one, or a trial's filtered few. */
export type SchedulerKind = 'all' | 'filtered';

const APPLICATION_NAME: Record<SchedulerKind, string> = {
  all: 'ub-drive-sync.scheduler',
  filtered: 'ub-drive-sync.scheduler.filtered',
};

export interface SchedulerLock {
  release(): Promise<void>;
  /** Aborts when the lock is lost and can't be taken back: the scheduler must stop. */
  readonly lost: AbortSignal;
}

export interface LockWatchOptions {
  /** How often the lock is checked (default WATCH_MS). */
  watchMs?: number;
  /** Where the watch reports a changed session, a retake or a loss. */
  log?: (line: string) => void;
}

/**
 * DATABASE_URL with exactly one connection, whatever the URL said, and the
 * session's application_name when given.
 */
export function singleConnectionUrl(raw: string, applicationName?: string): string {
  const [base, query = ''] = raw.split('?', 2) as [string, string?];
  const params = query
    .split('&')
    .filter(
      (p) =>
        p.length > 0 &&
        !p.startsWith('connection_limit=') &&
        !(applicationName && p.startsWith('application_name=')),
    );
  params.push('connection_limit=1');
  if (applicationName) params.push(`application_name=${encodeURIComponent(applicationName)}`);
  return `${base}?${params.join('&')}`;
}

/**
 * Take the scheduler's lock, or null when another process holds it. The
 * returned release is idempotent.
 */
export async function tryAcquireSchedulerLock(
  kind: SchedulerKind,
  databaseUrl: string | undefined = process.env.DATABASE_URL,
  watch: LockWatchOptions = {},
): Promise<SchedulerLock | null> {
  if (!databaseUrl) throw new Error('DATABASE_URL is required for the scheduler lock');
  const client = new PrismaClient({
    datasources: { db: { url: singleConnectionUrl(databaseUrl, APPLICATION_NAME[kind]) } },
  });
  let pid: number;
  try {
    const rows = await client.$queryRaw<Array<{ locked: boolean; pid: number }>>`
      SELECT pg_try_advisory_lock(hashtext(${SCHEDULER_LOCK_NAME})) AS locked, pg_backend_pid() AS pid
    `;
    if (!rows[0]?.locked) {
      await client.$disconnect();
      return null;
    }
    pid = rows[0].pid;
  } catch (err) {
    await client.$disconnect().catch(() => undefined);
    throw err;
  }
  const lost = new AbortController();
  const stopWatch = watchLock(client, pid, lost, watch);
  let released = false;
  return {
    lost: lost.signal,
    release: async () => {
      if (released) return;
      released = true;
      stopWatch();
      try {
        await client.$queryRaw`SELECT pg_advisory_unlock(hashtext(${SCHEDULER_LOCK_NAME}))`;
      } finally {
        // Closing the session drops the lock too.
        await client.$disconnect().catch(() => undefined);
      }
    },
  };
}

/**
 * Check the lock every `watchMs` on its own session: still held, retaken
 * when free, or `lost` aborted. Returns the stop for release().
 */
function watchLock(
  client: PrismaClient,
  startPid: number,
  lost: AbortController,
  o: LockWatchOptions,
): () => void {
  const log = o.log ?? ((line: string) => console.log(line));
  let pid = startPid;
  let failures = 0;
  let checking = false;
  const check = async (): Promise<void> => {
    if (checking || lost.signal.aborted) return;
    checking = true;
    try {
      const rows = await client.$queryRaw<Array<{ pid: number; held: boolean }>>`
        SELECT pg_backend_pid() AS pid, EXISTS (
          SELECT 1 FROM pg_locks l
          WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
            AND l.pid = pg_backend_pid()
            AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtext(${SCHEDULER_LOCK_NAME})::bigint
        ) AS held
      `;
      failures = 0;
      const now = rows[0]!;
      if (now.pid !== pid) {
        log(
          `[sched.lock] the lock's session changed (pid ${pid} → ${now.pid}): the connection was replaced`,
        );
        pid = now.pid;
      }
      if (now.held) return;
      const retake = await client.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_lock(hashtext(${SCHEDULER_LOCK_NAME})) AS locked
      `;
      if (retake[0]?.locked) {
        log('[sched.lock] the lock was not held by this session; it was free and is taken again');
        return;
      }
      log('[sched.lock] LOST: another scheduler holds the lock; stopping');
      lost.abort();
    } catch (err) {
      failures++;
      log(
        `[sched.lock] check ${failures}/${MAX_WATCH_FAILURES} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      if (failures >= MAX_WATCH_FAILURES) {
        log('[sched.lock] LOST: the lock session cannot be reached; stopping');
        lost.abort();
      }
    } finally {
      checking = false;
    }
  };
  const timer = setInterval(() => void check(), o.watchMs ?? WATCH_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * The kind of scheduler holding the lock, or null when nobody holds it (or
 * the holder's session isn't visible). An advisory lock on one bigint key
 * shows in pg_locks as its high and low 32 bits (classid, objid).
 */
export async function schedulerLockHolder(
  databaseUrl: string | undefined = process.env.DATABASE_URL,
): Promise<SchedulerKind | null> {
  if (!databaseUrl) throw new Error('DATABASE_URL is required for the scheduler lock');
  const client = new PrismaClient({
    datasources: { db: { url: singleConnectionUrl(databaseUrl) } },
  });
  try {
    const rows = await client.$queryRaw<Array<{ application_name: string | null }>>`
      SELECT a.application_name
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
        AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtext(${SCHEDULER_LOCK_NAME})::bigint
      LIMIT 1
    `;
    if (rows.length === 0) return null;
    return rows[0]!.application_name === APPLICATION_NAME.filtered ? 'filtered' : 'all';
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}
