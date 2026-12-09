/**
 * One pending request per scope is a unique index (gcp-universal-backend#368:
 * `drive_sync_runs_one_pending_per_scope`). Every path that creates a pending
 * row or flips one back to pending treats the violation as "already queued":
 * the hand-back, the stale reclaim, the legacy retry, the continuation and
 * forward-all's enqueue. The DB is an in-memory stand-in that enforces the
 * index (and rolls a transaction back when it trips); the real index is
 * exercised in backfill-queue.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface Row {
  id: string;
  accountId: string;
  officeId: string | null;
  mode: string;
  status: string;
  attempts: number;
  allRemaining: boolean;
  requestedAt: Date;
  day: Date | null;
  lastHeartbeatAt: Date | null;
  startedAt: Date | null;
  errorMessage: string | null;
  [k: string]: unknown;
}

const db = vi.hoisted(() => ({ rows: [] as Row[], nextId: 0, claims: [] as string[] }));
const m = vi.hoisted(() => ({ runBackfill: vi.fn(), authRequest: vi.fn() }));

vi.mock('../../prisma', () => {
  const scopeKey = (r: { accountId: unknown; officeId?: unknown; mode?: unknown }) =>
    `${String(r.accountId)}:${String(r.officeId ?? null)}:${String(r.mode ?? 'bootstrap')}`;
  /** The partial unique index: at most one pending row per scope and mode. */
  const enforce = () => {
    const seen = new Set<string>();
    for (const r of db.rows.filter((x) => x.status === 'pending')) {
      const k = scopeKey(r);
      if (seen.has(k))
        throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      seen.add(k);
    }
  };
  const apply = (row: Row, data: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(data)) {
      if (k === 'attempts' && typeof v === 'object' && v !== null) {
        const op = v as { increment?: number; decrement?: number };
        row.attempts += (op.increment ?? 0) - (op.decrement ?? 0);
      } else row[k] = v;
    }
  };
  const matches = (r: Row, where: Record<string, unknown>): boolean => {
    for (const [k, v] of Object.entries(where)) {
      if (k === 'id') {
        if (typeof v === 'string' ? r.id !== v : !(v as { in: string[] }).in.includes(r.id))
          return false;
      } else if (k === 'requestedAt') {
        if (!(r.requestedAt > (v as { gt: Date }).gt)) return false;
      } else if (k === 'day') {
        if (v === null ? r.day !== null : r.day === null) return false;
      } else if (k === 'status' && typeof v === 'object' && v !== null) {
        if (!(v as { in: string[] }).in.includes(r.status)) return false;
      } else if (k === 'lastHeartbeatAt') {
        if (!(r.lastHeartbeatAt && r.lastHeartbeatAt < (v as { lt: Date }).lt)) return false;
      } else if (k === 'OR') {
        // The stale reclaim: every running row in these tests is stale.
      } else if (r[k] !== v) return false;
    }
    return true;
  };
  /** Write, then check the index; undo the write when it trips. */
  const guarded = <T>(fn: () => T): T => {
    const before = db.rows.map((r) => ({ ...r }));
    try {
      const out = fn();
      enforce();
      return out;
    } catch (err) {
      db.rows = before;
      throw err;
    }
  };
  const driveSyncRun = {
    findMany: async ({ where }: { where: Record<string, unknown> }) =>
      db.rows.filter((r) => matches(r, where)).map((r) => ({ id: r.id })),
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      db.rows.find((r) => matches(r, where)) ?? null,
    updateMany: async ({
      where,
      data,
    }: {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    }) =>
      guarded(() => {
        const hit = db.rows.filter((r) => matches(r, where));
        for (const r of hit) apply(r, data);
        return { count: hit.length };
      }),
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) =>
      guarded(() => {
        const row = db.rows.find((r) => r.id === where.id)!;
        apply(row, data);
        return row;
      }),
    create: async ({ data }: { data: Record<string, unknown> }) =>
      guarded(() => {
        const row = {
          id: `new-${db.nextId++}`,
          status: 'pending',
          attempts: 0,
          day: null,
          requestedAt: new Date(),
          ...data,
        } as Row;
        db.rows.push(row);
        return { id: row.id };
      }),
    count: async () => 0,
  };
  const client = {
    driveSyncRun,
    $queryRaw: async () => [{ wait_ms: null }],
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      const before = db.rows.map((r) => ({ ...r }));
      try {
        return await fn({
          ...client,
          // claimNext: the next queued id, if any.
          $queryRaw: async () => {
            const id = db.claims.shift();
            return id ? [{ id }] : [];
          },
        });
      } catch (err) {
        db.rows = before;
        throw err;
      }
    },
  };
  return { prisma: client };
});
vi.mock('../../config', () => ({
  config: { GCP_PROJECT_ID: 'p', GCP_REGION: 'r', DRIVE_SYNC_JOB_NAME: 'j' },
}));
vi.mock('../../forward/run', () => ({ runForward: vi.fn() }));
vi.mock('../../backfill', () => ({ runBackfill: m.runBackfill }));
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    async getClient() {
      return { request: m.authRequest };
    }
  },
}));

import {
  enqueueForwardRuns,
  handBackScope,
  processBackfillQueue,
  reclaimStaleClaims,
  type ClaimedRequest,
} from '../backfill-queue';

function addRow(over: Partial<Row>): Row {
  const row: Row = {
    id: `row-${db.rows.length + 1}`,
    accountId: 'acc-1',
    officeId: null,
    mode: 'bootstrap',
    status: 'pending',
    attempts: 0,
    allRemaining: false,
    requestedAt: new Date('2026-12-01T00:00:00Z'),
    day: null,
    lastHeartbeatAt: new Date(0),
    startedAt: new Date(0),
    errorMessage: null,
    ...over,
  };
  db.rows.push(row);
  return row;
}

const pending = () => db.rows.filter((r) => r.status === 'pending');

beforeEach(() => {
  db.rows = [];
  db.nextId = 0;
  db.claims = [];
  m.runBackfill.mockReset();
  m.authRequest.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('one pending request per scope', () => {
  it('a hand-back while the scope is queued again cancels ours and gives the queued one our place', async () => {
    const ours = addRow({ id: 'ours', status: 'running', requestedAt: new Date('2026-11-01') });
    const day = addRow({ id: 'day', status: 'running', day: new Date('2024-03-02') });
    addRow({ id: 'click', requestedAt: new Date('2026-12-05') }); // a later Backfill click
    const req = { ...ours, allRemaining: true } as unknown as ClaimedRequest;

    await handBackScope(req, { why: 'released', openDayRunIds: ['day'] });

    expect(pending().map((r) => r.id)).toEqual(['click']);
    expect(pending()[0]!.requestedAt).toEqual(new Date('2026-11-01'));
    expect(db.rows.find((r) => r.id === 'ours')).toMatchObject({ status: 'failed' });
    expect(db.rows.find((r) => r.id === 'ours')!.errorMessage).toMatch(/superseded/);
    expect(day.status).toBe('failed');
  });

  it('the stale reclaim fails a stale row whose scope is already queued, and pends the rest', async () => {
    addRow({ id: 'stale-dup', status: 'running' });
    addRow({ id: 'queued' });
    addRow({ id: 'stale-alone', status: 'running', accountId: 'acc-2' });
    addRow({ id: 'stale-day', status: 'running', accountId: 'acc-3', day: new Date('2024-01-01') });

    expect(await reclaimStaleClaims()).toBe(1);

    expect(
      pending()
        .map((r) => r.id)
        .sort(),
    ).toEqual(['queued', 'stale-alone']);
    expect(db.rows.find((r) => r.id === 'stale-dup')!.status).toBe('failed');
    expect(db.rows.find((r) => r.id === 'stale-day')!.status).toBe('failed');
  });

  it('a legacy retry whose scope is queued again is failed, not crashed', async () => {
    addRow({ id: 'r1', status: 'pending', mode: 'bootstrap' });
    db.claims.push('r1');
    m.runBackfill.mockImplementation(async () => {
      addRow({ id: 'click', requestedAt: new Date('2026-12-05') }); // queued meanwhile
      throw new Error('transient boom');
    });

    const summary = await processBackfillQueue({ sleep: async () => undefined });

    expect(summary).toMatchObject({ processed: 1, retriedLater: 1 });
    expect(pending().map((r) => r.id)).toEqual(['click']);
    expect(db.rows.find((r) => r.id === 'r1')!.status).toBe('failed');
  });

  it('a continuation whose scope is already queued is not written twice, and no job is fired', async () => {
    addRow({ id: 'r1', allRemaining: true });
    db.claims.push('r1');
    m.runBackfill.mockImplementation(async () => {
      addRow({ id: 'click', requestedAt: new Date('2026-12-05') });
      return { scansProcessed: 1, filesProcessed: 1, bootstrapCompleted: false, day: '2024-01-01' };
    });

    const summary = await processBackfillQueue({ sleep: async () => undefined });

    expect(summary).toMatchObject({ completed: 1, failed: 0 });
    expect(pending().map((r) => r.id)).toEqual(['click']);
    expect(m.authRequest).not.toHaveBeenCalled();
  });

  it("forward-all's enqueue counts a scope queued meanwhile as in flight", async () => {
    // The check sees nothing in flight; another writer queues it before the create.
    const scopes = [
      { accountId: 'acc-1', officeId: null },
      { accountId: 'acc-2', officeId: null },
    ];
    addRow({ id: 'other', accountId: 'acc-1', mode: 'forward', status: 'completed' });
    const realFindFirst = (await import('../../prisma')).prisma.driveSyncRun.findFirst;
    const prisma = (await import('../../prisma')).prisma as unknown as {
      driveSyncRun: { findFirst: (q: unknown) => Promise<unknown> };
    };
    prisma.driveSyncRun.findFirst = async (q: unknown) => {
      const hit = await realFindFirst(q as never);
      if (!hit && db.rows.every((r) => r.id !== 'race')) {
        addRow({ id: 'race', accountId: 'acc-1', mode: 'forward' });
      }
      return hit;
    };

    expect(await enqueueForwardRuns(scopes)).toEqual({ enqueued: 1, skippedInFlight: 1 });
    expect(
      pending()
        .map((r) => `${r.accountId}:${r.mode}`)
        .sort(),
    ).toEqual(['acc-1:forward', 'acc-2:forward']);
    prisma.driveSyncRun.findFirst = realFindFirst as never;
  });
});
