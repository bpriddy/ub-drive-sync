/**
 * The scheduler's claims (D54): many rows claimed in one transaction, one
 * row per scope, one heartbeat for every live row, and a claim handed back to
 * pending at its old place in line. The DB is an in-memory stand-in; the
 * claim's real SQL runs against Postgres in backfill-queue.pg.test.ts.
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
  errorMessage: string | null;
  lastHeartbeatAt: Date | null;
  [k: string]: unknown;
}

const db = vi.hoisted(() => ({ rows: [] as Row[], updateMany: [] as unknown[] }));

vi.mock('../../prisma', () => {
  const apply = (row: Row, data: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(data)) {
      if (k === 'attempts' && typeof v === 'object' && v !== null) {
        const op = v as { increment?: number; decrement?: number };
        row.attempts += (op.increment ?? 0) - (op.decrement ?? 0);
      } else row[k] = v;
    }
  };
  const matches = (row: Row, where: { id?: string | { in: string[] }; status?: string }) =>
    (typeof where.id === 'string' ? row.id === where.id : (where.id?.in ?? []).includes(row.id)) &&
    (where.status === undefined || row.status === where.status);
  const driveSyncRun = {
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string | { in: string[] }; status?: string };
      data: Record<string, unknown>;
    }) => {
      db.updateMany.push({ where, data });
      const hit = db.rows.filter((r) => matches(r, where));
      for (const r of hit) apply(r, data);
      return { count: hit.length };
    },
    findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
      db.rows.filter((r) => where.id.in.includes(r.id)).map((r) => ({ ...r })),
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row = { id: `new-${db.rows.length + 1}`, status: 'pending', attempts: 0, ...data };
      db.rows.push(row as Row);
      return { id: row.id };
    },
  };
  return {
    prisma: {
      driveSyncRun,
      $transaction: async (cb: (tx: unknown) => unknown) =>
        cb({
          // The claim's SELECT: due pending rows of the mode, oldest first,
          // skipping a scope that has a running row.
          $queryRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
            const mode = values[0];
            const limit = values.find((v) => typeof v === 'number') as number;
            const running = new Set(
              db.rows
                .filter((r) => r.status === 'running')
                .map((r) => `${r.accountId}:${r.officeId}`),
            );
            return db.rows
              .filter(
                (r) =>
                  r.status === 'pending' &&
                  r.mode === mode &&
                  !running.has(`${r.accountId}:${r.officeId}`),
              )
              .sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime())
              .slice(0, limit)
              .map((r) => ({ id: r.id, account_id: r.accountId, office_id: r.officeId }));
          },
          driveSyncRun,
        }),
    },
  };
});
vi.mock('../../config', () => ({ config: {} }));
vi.mock('../../forward/run', () => ({ runForward: vi.fn() }));
vi.mock('../../backfill', () => ({ runBackfill: vi.fn() }));

import {
  ClaimHeartbeat,
  claimPendingRequests,
  createDayRun,
  releaseClaim,
  requeueScope,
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
    errorMessage: null,
    lastHeartbeatAt: null,
    ...over,
  };
  db.rows.push(row);
  return row;
}

beforeEach(() => {
  db.rows = [];
  db.updateMany = [];
});

describe('claimPendingRequests', () => {
  it('claims many rows oldest first, one per scope, as running', async () => {
    addRow({ id: 'b', accountId: 'acc-2', requestedAt: new Date('2026-12-02T00:00:00Z') });
    addRow({ id: 'a', accountId: 'acc-1', requestedAt: new Date('2026-12-01T00:00:00Z') });
    addRow({ id: 'a2', accountId: 'acc-1', requestedAt: new Date('2026-12-03T00:00:00Z') });
    addRow({ id: 'f', accountId: 'acc-3', mode: 'forward' });

    const claimed = await claimPendingRequests({ mode: 'bootstrap', limit: 10 });

    expect(claimed.map((c) => c.id)).toEqual(['a', 'b']);
    expect(db.rows.find((r) => r.id === 'a')).toMatchObject({ status: 'running', attempts: 1 });
    // The scope's later row waits; forward rows are not the scheduler's.
    expect(db.rows.find((r) => r.id === 'a2')!.status).toBe('pending');
    expect(db.rows.find((r) => r.id === 'f')!.status).toBe('pending');
  });

  it('claims nothing for a scope that already has a running row', async () => {
    addRow({ id: 'run', status: 'running' });
    addRow({ id: 'p' });
    expect(await claimPendingRequests({ mode: 'bootstrap', limit: 5 })).toEqual([]);
  });

  it('a limit below one claims nothing', async () => {
    addRow({ id: 'p' });
    expect(await claimPendingRequests({ mode: 'bootstrap', limit: 0 })).toEqual([]);
    expect(db.rows[0]!.status).toBe('pending');
  });
});

describe('ClaimHeartbeat', () => {
  it('beats every live row in one updateMany', async () => {
    addRow({ id: 'a', status: 'running' });
    addRow({ id: 'b', accountId: 'acc-2', status: 'running' });
    addRow({ id: 'c', accountId: 'acc-3', status: 'completed' });
    const hb = new ClaimHeartbeat(() => ['a', 'b', 'c']);

    expect(await hb.beat()).toBe(2);

    expect(db.updateMany).toHaveLength(1);
    expect(db.updateMany[0]).toMatchObject({
      where: { id: { in: ['a', 'b', 'c'] }, status: 'running' },
    });
    expect(db.rows[0]!.lastHeartbeatAt).toBeInstanceOf(Date);
    expect(db.rows[2]!.lastHeartbeatAt).toBeNull();
  });

  it('beats nothing when no row is live', async () => {
    expect(await new ClaimHeartbeat(() => []).beat()).toBe(0);
    expect(db.updateMany).toHaveLength(0);
  });
});

describe('handing a claim back', () => {
  it('a released row is pending again at its old place, the claim not counted', async () => {
    const at = new Date('2026-11-30T00:00:00Z');
    addRow({ id: 'a', requestedAt: at });
    const [claimed] = await claimPendingRequests({ mode: 'bootstrap', limit: 1 });
    expect(await releaseClaim(claimed!.id, 'released')).toBe(true);
    expect(db.rows[0]).toMatchObject({ status: 'pending', attempts: 0, requestedAt: at });
    // Claimable again, first in line.
    addRow({ id: 'later', accountId: 'acc-2', requestedAt: new Date('2026-12-05T00:00:00Z') });
    const again = await claimPendingRequests({ mode: 'bootstrap', limit: 1 });
    expect(again.map((c) => c.id)).toEqual(['a']);
  });

  it('a row no longer running is left alone', async () => {
    addRow({ id: 'done', status: 'completed' });
    expect(await releaseClaim('done', 'released')).toBe(false);
    expect(db.rows[0]!.status).toBe('completed');
  });

  it('a requeued scope and a later day keep the request’s place in line', async () => {
    const at = new Date('2026-11-30T00:00:00Z');
    addRow({ id: 'a', requestedAt: at });
    const [req] = await claimPendingRequests({ mode: 'bootstrap', limit: 1 });
    const dayId = await createDayRun(req!, '2024-03-02');
    expect(db.rows.find((r) => r.id === dayId)).toMatchObject({
      status: 'running',
      requestedAt: at,
      day: new Date('2024-03-02T00:00:00Z'),
      requestedBy: 'dcd5d8e3-0000-4000-a000-000000000001',
    });
    const pendingId = await requeueScope(req!, 'trial stop');
    expect(db.rows.find((r) => r.id === pendingId)).toMatchObject({
      status: 'pending',
      requestedAt: at,
      accountId: 'acc-1',
      mode: 'bootstrap',
    });
  });
});
