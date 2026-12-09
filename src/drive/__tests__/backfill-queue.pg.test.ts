/**
 * The queue's real SQL against a throwaway Postgres: the scheduler's claim
 * (FOR UPDATE SKIP LOCKED, next_attempt_at <= NOW(), one row per scope, both
 * modes), the hand-back and the stale reclaim under the one-pending-per-scope
 * index. Skipped unless H2_PG_URL points at a disposable database with the
 * gub-schemas schema pushed, e.g.
 *
 *   docker run --rm -d --name h2-pg -p 55442:5432 -e POSTGRES_PASSWORD=password pgvector/pgvector:pg16
 *   DATABASE_URL=postgresql://postgres:password@localhost:55442/postgres npx prisma db push --skip-generate
 *   H2_PG_URL=postgresql://postgres:password@localhost:55442/postgres npx vitest run backfill-queue.pg
 *
 * Never point it at a shared database: it deletes every drive_sync_runs row.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const PG_URL = vi.hoisted(() => {
  const url = process.env['H2_PG_URL'];
  if (url) process.env['DATABASE_URL'] = url;
  return url;
});
vi.mock('../../config', () => ({ config: {} }));

import { prisma } from '../../prisma';
import {
  claimPendingRequests,
  createDayRun,
  handBackScope,
  reclaimStaleClaims,
  resolveScopeFilter,
} from '../backfill-queue';

const STAFF_ID = '00000000-0000-4000-a000-0000000000a1';
const ACCOUNT_ID = '00000000-0000-4000-a000-0000000000b1';
const ACCOUNT_2 = '00000000-0000-4000-a000-0000000000b2';

describe.skipIf(!PG_URL)('the drive_sync_runs queue against Postgres', () => {
  beforeAll(async () => {
    await prisma.staff.upsert({
      where: { id: STAFF_ID },
      create: {
        id: STAFF_ID,
        fullName: 'Queue Test',
        email: 'queue-test@example.com',
        startedAt: new Date('2026-01-01'),
      },
      update: {},
    });
    await prisma.account.upsert({
      where: { id: ACCOUNT_ID },
      create: { id: ACCOUNT_ID, name: 'Queue Test Account' },
      update: {},
    });
    await prisma.account.upsert({
      where: { id: ACCOUNT_2 },
      create: { id: ACCOUNT_2, name: 'Queue Test Account 2' },
      update: {},
    });
  });

  beforeEach(async () => {
    await prisma.driveSyncRun.deleteMany({});
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await prisma.$disconnect();
  });

  describe('the scheduler claim and one pending request per scope (D54)', () => {
    beforeAll(async () => {
      // gcp-universal-backend#368's migration, by hand until it is in the schema package.
      await prisma.$executeRawUnsafe(`
        CREATE UNIQUE INDEX IF NOT EXISTS "drive_sync_runs_one_pending_per_scope"
          ON "drive_sync_runs" (
            "account_id",
            COALESCE("office_id", '00000000-0000-0000-0000-000000000000'::uuid),
            "mode"
          )
          WHERE "status" = 'pending'`);
    });

    const add = (accountId: string, minutesAgo: number, over: Record<string, unknown> = {}) =>
      prisma.driveSyncRun.create({
        data: {
          accountId,
          mode: 'bootstrap',
          requestedBy: STAFF_ID,
          requestedAt: new Date(Date.now() - minutesAgo * 60_000),
          ...over,
        },
      });

    it('claims due rows oldest first, skipping running scopes, backoffs, day rows and other modes', async () => {
      const a = await add(ACCOUNT_ID, 30);
      const b = await add(ACCOUNT_2, 10);
      await add(ACCOUNT_2, 50, { mode: 'forward' });

      const claimed = await claimPendingRequests({ modes: ['bootstrap'], limit: 10 });
      expect(claimed.map((c) => c.id)).toEqual([a.id, b.id]);
      expect(claimed[0]).toMatchObject({ attempts: 1, accountId: ACCOUNT_ID, officeId: null });

      // A second request of a running scope waits; so does a backing-off one
      // and a day row (its day set).
      await add(ACCOUNT_ID, 5);
      await prisma.driveSyncRun.updateMany({
        where: { id: b.id },
        data: { status: 'completed' },
      });
      await add(ACCOUNT_2, 40, { nextAttemptAt: new Date(Date.now() + 60_000) });
      expect(await claimPendingRequests({ modes: ['bootstrap'], limit: 10 })).toEqual([]);
      await prisma.driveSyncRun.deleteMany({ where: { accountId: ACCOUNT_2 } });
      await add(ACCOUNT_2, 40, { day: new Date('2024-03-02T00:00:00Z') });
      expect(await claimPendingRequests({ modes: ['bootstrap'], limit: 10 })).toEqual([]);
    });

    it('honours the limit, the excluded ids and the scope filter', async () => {
      const a = await add(ACCOUNT_ID, 30);
      const b = await add(ACCOUNT_2, 20);
      expect(
        (await claimPendingRequests({ modes: ['bootstrap'], limit: 5, excludeIds: [a.id] })).map(
          (c) => c.id,
        ),
      ).toEqual([b.id]);
      await prisma.driveSyncRun.deleteMany({});
      const c = await add(ACCOUNT_ID, 30);
      await add(ACCOUNT_2, 20);
      const filter = await resolveScopeFilter([ACCOUNT_ID]);
      expect(filter).toEqual({ accountIds: [ACCOUNT_ID], scopes: [] });
      const claimed = await claimPendingRequests({ modes: ['bootstrap'], limit: 5, filter });
      expect(claimed.map((r) => r.id)).toEqual([c.id]);
      expect(
        await claimPendingRequests({
          modes: ['bootstrap'],
          limit: 5,
          filter: { accountIds: [], scopes: [{ accountId: ACCOUNT_ID, officeId: null }] },
        }),
      ).toEqual([]);
    });

    it("claims both modes, one per scope: a scope's forward and backfill never run at once", async () => {
      const both = ['bootstrap', 'forward'];
      const bf = await add(ACCOUNT_ID, 30);
      const fw = await add(ACCOUNT_ID, 20, { mode: 'forward' });
      const fw2 = await add(ACCOUNT_2, 10, { mode: 'forward' });

      const claimed = await claimPendingRequests({ modes: both, limit: 10 });
      expect(claimed.map((c) => [c.id, c.mode])).toEqual([
        [bf.id, 'bootstrap'],
        [fw2.id, 'forward'],
      ]);
      // The backfill runs: its scope's forward request waits for it.
      expect(await claimPendingRequests({ modes: both, limit: 10 })).toEqual([]);
      await prisma.driveSyncRun.update({ where: { id: bf.id }, data: { status: 'completed' } });
      expect((await claimPendingRequests({ modes: both, limit: 10 })).map((c) => c.id)).toEqual([
        fw.id,
      ]);
      // And the forward window running holds the scope against a new backfill request.
      await add(ACCOUNT_ID, 1);
      expect(await claimPendingRequests({ modes: both, limit: 10 })).toEqual([]);
    });

    it('a hand-back keeps the place and leaves one pending row, even when the scope was queued again', async () => {
      const ours = await add(ACCOUNT_ID, 60);
      const [req] = await claimPendingRequests({ modes: ['bootstrap'], limit: 1 });
      const day = await createDayRun(req!, '2024-03-02');
      expect(await handBackScope(req!, { why: 'released', openDayRunIds: [day] })).toBe(true);
      const pending = await prisma.driveSyncRun.findMany({ where: { status: 'pending' } });
      expect(pending.map((r) => r.id)).toEqual([ours.id]);
      expect((await prisma.driveSyncRun.findUniqueOrThrow({ where: { id: day } })).status).toBe(
        'failed',
      );

      // Claimed again; meanwhile someone clicks Backfill for the scope.
      const [again] = await claimPendingRequests({ modes: ['bootstrap'], limit: 1 });
      const click = await add(ACCOUNT_ID, 1);
      await handBackScope(again!, { why: 'released' });
      const after = await prisma.driveSyncRun.findMany({ where: { status: 'pending' } });
      expect(after.map((r) => r.id)).toEqual([click.id]);
      expect(after[0]!.requestedAt).toEqual(ours.requestedAt);
      expect((await prisma.driveSyncRun.findUniqueOrThrow({ where: { id: ours.id } })).status).toBe(
        'failed',
      );
    });

    it('the stale reclaim fails a stale request whose scope is already queued', async () => {
      const old = new Date(Date.now() - 60 * 60_000);
      const stale = await add(ACCOUNT_ID, 60, { status: 'running', lastHeartbeatAt: old });
      const queued = await add(ACCOUNT_ID, 30);
      const staleDay = await add(ACCOUNT_2, 60, {
        status: 'running',
        lastHeartbeatAt: old,
        day: new Date('2024-03-02T00:00:00Z'),
      });
      await reclaimStaleClaims();
      const byId = async (id: string) =>
        (await prisma.driveSyncRun.findUniqueOrThrow({ where: { id } })).status;
      expect(await byId(stale.id)).toBe('failed');
      expect(await byId(queued.id)).toBe('pending');
      expect(await byId(staleDay.id)).toBe('failed');
    });
  });
});
