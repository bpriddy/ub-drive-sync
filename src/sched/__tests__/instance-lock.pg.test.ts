/**
 * One scheduler at a time (D54): the Postgres session advisory lock, taken on
 * its own single-connection client. Skipped unless H2_PG_URL points at a
 * disposable database (see backfill-queue.pg.test.ts); the lock needs no table.
 */
import { describe, expect, it, vi } from 'vitest';

const PG_URL = vi.hoisted(() => process.env['H2_PG_URL']);

import { singleConnectionUrl, tryAcquireSchedulerLock } from '../instance-lock';

describe('singleConnectionUrl', () => {
  it('forces exactly one connection, keeping the other parameters', () => {
    expect(singleConnectionUrl('postgresql://h/db')).toBe('postgresql://h/db?connection_limit=1');
    expect(singleConnectionUrl('postgresql://h/db?connection_limit=20&pool_timeout=60')).toBe(
      'postgresql://h/db?pool_timeout=60&connection_limit=1',
    );
  });
});

describe.skipIf(!PG_URL)('the scheduler lock against Postgres', () => {
  it('a second runner backs off while the first holds it; it is free again after release', async () => {
    const first = await tryAcquireSchedulerLock(PG_URL);
    expect(first).not.toBeNull();
    expect(await tryAcquireSchedulerLock(PG_URL)).toBeNull();
    await first!.release();
    await first!.release(); // idempotent
    const third = await tryAcquireSchedulerLock(PG_URL);
    expect(third).not.toBeNull();
    await third!.release();
  });
});
