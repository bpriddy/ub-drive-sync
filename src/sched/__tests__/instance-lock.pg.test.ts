/**
 * One scheduler at a time (D54): the Postgres session advisory lock, taken on
 * its own single-connection client. Skipped unless H2_PG_URL points at a
 * disposable database (see backfill-queue.pg.test.ts); the lock needs no table.
 */
import { describe, expect, it, vi } from 'vitest';

const PG_URL = vi.hoisted(() => process.env['H2_PG_URL']);

import {
  schedulerLockHolder,
  singleConnectionUrl,
  tryAcquireSchedulerLock,
} from '../instance-lock';

describe('singleConnectionUrl', () => {
  it('forces exactly one connection, keeping the other parameters', () => {
    expect(singleConnectionUrl('postgresql://h/db')).toBe('postgresql://h/db?connection_limit=1');
    expect(singleConnectionUrl('postgresql://h/db?connection_limit=20&pool_timeout=60')).toBe(
      'postgresql://h/db?pool_timeout=60&connection_limit=1',
    );
  });

  it('sets the session application_name when given, replacing one in the URL', () => {
    expect(
      singleConnectionUrl(
        'postgresql://h/db?application_name=x',
        'ub-drive-sync.scheduler.filtered',
      ),
    ).toBe(
      'postgresql://h/db?connection_limit=1&application_name=ub-drive-sync.scheduler.filtered',
    );
  });
});

describe.skipIf(!PG_URL)('the scheduler lock against Postgres', () => {
  it('a second runner backs off while the first holds it; it is free again after release', async () => {
    const first = await tryAcquireSchedulerLock('all', PG_URL);
    expect(first).not.toBeNull();
    expect(await tryAcquireSchedulerLock('all', PG_URL)).toBeNull();
    await first!.release();
    await first!.release(); // idempotent
    const third = await tryAcquireSchedulerLock('all', PG_URL);
    expect(third).not.toBeNull();
    await third!.release();
  });

  it('reports which kind of scheduler holds it, and null when free', async () => {
    expect(await schedulerLockHolder(PG_URL)).toBeNull();
    const trial = await tryAcquireSchedulerLock('filtered', PG_URL);
    expect(await schedulerLockHolder(PG_URL)).toBe('filtered');
    await trial!.release();
    const full = await tryAcquireSchedulerLock('all', PG_URL);
    expect(await schedulerLockHolder(PG_URL)).toBe('all');
    await full!.release();
  });
});
