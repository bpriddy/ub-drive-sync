/**
 * One scheduler at a time (D54, ub-drive-sync#115). Every Backfill click
 * starts an execution, and each runs a long-lived scheduler; two at once
 * would put two office scopes of one account in different processes, where
 * the per-process locks (account-lock.ts) and the idea cache check don't
 * reach. So a scheduler first takes a Postgres session advisory lock on one
 * fixed key and holds it for its whole run; an execution that can't get it
 * skips the scheduler (the running one's idle claim picks its requests up).
 *
 * A session lock lives on one connection, so it is taken on a dedicated
 * PrismaClient with `connection_limit=1`, never on the shared pool (a pooled
 * connection would hand the lock to whichever query ran on it). The lock is
 * released by pg_advisory_unlock and by closing that connection, and
 * Postgres drops it if the process dies.
 */
import { PrismaClient } from '@prisma/client';

/** The lock's name; Postgres hashes it to the advisory key. */
export const SCHEDULER_LOCK_NAME = 'ub-drive-sync.scheduler';

const KEEP_ALIVE_MS = 60_000;

export interface SchedulerLock {
  release(): Promise<void>;
}

/** DATABASE_URL with exactly one connection, whatever the URL said. */
export function singleConnectionUrl(raw: string): string {
  const [base, query = ''] = raw.split('?', 2) as [string, string?];
  const params = query.split('&').filter((p) => p.length > 0 && !p.startsWith('connection_limit='));
  params.push('connection_limit=1');
  return `${base}?${params.join('&')}`;
}

/**
 * Take the scheduler's lock, or null when another process holds it. The
 * returned release is idempotent.
 */
export async function tryAcquireSchedulerLock(
  databaseUrl: string | undefined = process.env.DATABASE_URL,
): Promise<SchedulerLock | null> {
  if (!databaseUrl) throw new Error('DATABASE_URL is required for the scheduler lock');
  const client = new PrismaClient({
    datasources: { db: { url: singleConnectionUrl(databaseUrl) } },
  });
  try {
    const rows = await client.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_lock(hashtext(${SCHEDULER_LOCK_NAME})) AS locked
    `;
    if (!rows[0]?.locked) {
      await client.$disconnect();
      return null;
    }
  } catch (err) {
    await client.$disconnect().catch(() => undefined);
    throw err;
  }
  // Keep the session busy enough that no idle timeout closes it (and drops
  // the lock) during a long run.
  const keepAlive = setInterval(() => {
    client.$queryRaw`SELECT 1`.catch(() => undefined);
  }, KEEP_ALIVE_MS);
  keepAlive.unref();
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      clearInterval(keepAlive);
      try {
        await client.$queryRaw`SELECT pg_advisory_unlock(hashtext(${SCHEDULER_LOCK_NAME}))`;
      } finally {
        // Closing the session drops the lock too.
        await client.$disconnect().catch(() => undefined);
      }
    },
  };
}
