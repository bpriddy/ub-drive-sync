/**
 * Per-account locks (D54, ub-drive-sync#115). Some records are one pool per
 * account across its offices (D48). The scheduler runs an account's office
 * scopes at the same time, so a look-up-then-create of such a record runs
 * under the account's lock, or two offices could each miss the other's new
 * row and create it twice.
 *
 * Used for ideas (`ideas:<accountId>`, idea-scan.ts). Campaigns are shared
 * the same way but are NOT locked yet (persistNewCampaignTarget; deferred by
 * the owner): two offices can still create the same content-born campaign.
 *
 * Process-wide: enough because only one scheduler runs at a time, which the
 * Postgres advisory lock in instance-lock.ts guarantees across executions. Take the lock before a DB connection (withDbConnection),
 * never the other way round.
 */
const locks = new Map<string, Promise<void>>();

/** Run `fn` holding `key`'s lock; other keys don't wait. FIFO per key. */
export async function withAccountLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  locks.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}
