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

  it('a dropped lock session is noticed: retaken when free, lost when another scheduler took it', async () => {
    const { PrismaClient } = await import('@prisma/client');
    const admin = new PrismaClient({ datasources: { db: { url: PG_URL! } } });
    const kill = (pid: number) => admin.$queryRawUnsafe(`SELECT pg_terminate_backend(${pid})`);
    const holderPid = async () => {
      const rows = await admin.$queryRawUnsafe<Array<{ pid: number }>>(
        `SELECT l.pid FROM pg_locks l WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
           AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtext('ub-drive-sync.scheduler')::bigint`,
      );
      return rows[0]?.pid ?? null;
    };
    try {
      const lines: string[] = [];
      const first = await tryAcquireSchedulerLock('all', PG_URL, {
        watchMs: 50,
        log: (l) => lines.push(l),
      });
      // The session dies; the client reconnects on its own, holding nothing. The lock is free: retaken.
      await kill((await holderPid())!);
      await vi.waitFor(() => expect(lines.some((l) => l.includes('taken again'))).toBe(true), {
        timeout: 5_000,
      });
      expect(lines.some((l) => l.includes('session changed'))).toBe(true);
      expect(first!.lost.aborted).toBe(false);
      expect(await holderPid()).not.toBeNull();

      // It dies again, and another scheduler takes the lock first: this one is lost.
      await kill((await holderPid())!);
      const second = await tryAcquireSchedulerLock('all', PG_URL, { watchMs: 60_000 });
      expect(second).not.toBeNull();
      await vi.waitFor(() => expect(first!.lost.aborted).toBe(true), { timeout: 5_000 });
      expect(lines.some((l) => l.includes('LOST'))).toBe(true);
      await first!.release();
      await second!.release();
    } finally {
      await admin.$disconnect();
    }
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
