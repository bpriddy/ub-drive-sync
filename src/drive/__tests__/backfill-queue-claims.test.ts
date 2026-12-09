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
          driveSyncRun,
          // The claim's SELECT: due pending rows of the modes, oldest first,
          // skipping a scope that has a running row of any mode.
          $queryRaw: async (_strings: TemplateStringsArray, ...values: unknown[]) => {
            const modes = values[0] as string[];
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
                  modes.includes(r.mode) &&
                  !r['day'] &&
                  !running.has(`${r.accountId}:${r.officeId}`),
              )
              .sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime())
              .slice(0, limit)
              .map((r) => ({ id: r.id, account_id: r.accountId, office_id: r.officeId }));
          },
        }),
    },
  };
});
vi.mock('../../config', () => ({ config: {} }));

import {
  ClaimHeartbeat,
  claimPendingRequests,
  completeDayRun,
  createDayRun,
  failDayRun,
  handBackScope,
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

    const claimed = await claimPendingRequests({ modes: ['bootstrap'], limit: 10 });

    expect(claimed.map((c) => c.id)).toEqual(['a', 'b']);
    expect(db.rows.find((r) => r.id === 'a')).toMatchObject({ status: 'running', attempts: 1 });
    // The scope's later row waits; a mode not asked for is left alone.
    expect(db.rows.find((r) => r.id === 'a2')!.status).toBe('pending');
    expect(db.rows.find((r) => r.id === 'f')!.status).toBe('pending');
  });

  it('claims both modes in one batch, oldest first', async () => {
    addRow({ id: 'b', accountId: 'acc-2', requestedAt: new Date('2026-12-02T00:00:00Z') });
    addRow({
      id: 'f',
      accountId: 'acc-3',
      mode: 'forward',
      requestedAt: new Date('2026-12-01T00:00:00Z'),
    });
    const claimed = await claimPendingRequests({ modes: ['bootstrap', 'forward'], limit: 10 });
    expect(claimed.map((c) => [c.id, c.mode])).toEqual([
      ['f', 'forward'],
      ['b', 'bootstrap'],
    ]);
  });

  it('claims nothing for a scope that already has a running row', async () => {
    addRow({ id: 'run', status: 'running' });
    addRow({ id: 'p' });
    expect(await claimPendingRequests({ modes: ['bootstrap'], limit: 5 })).toEqual([]);
  });

  it('a limit below one claims nothing', async () => {
    addRow({ id: 'p' });
    expect(await claimPendingRequests({ modes: ['bootstrap'], limit: 0 })).toEqual([]);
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

describe('a scope held for its whole life (D54 review 1)', () => {
  it('while its request row runs, no second request of the scope is claimed, between days too', async () => {
    addRow({ id: 'a', requestedAt: new Date('2026-11-30T00:00:00Z') });
    const [req] = await claimPendingRequests({ modes: ['bootstrap'], limit: 5 });
    // Someone clicks Backfill again for the same scope.
    addRow({ id: 'again', requestedAt: new Date('2026-12-05T00:00:00Z') });
    // Day one: its row is created, then completed.
    const day1 = await createDayRun(req!, '2024-03-02');
    expect(
      await completeDayRun(day1, { day: '2024-03-02', filesProcessed: 1, captureLog: ['x'] }),
    ).toBe(true);
    // Between two days: the request row still holds the scope.
    expect(await claimPendingRequests({ modes: ['bootstrap'], limit: 5 })).toEqual([]);
    expect(db.rows.find((r) => r.id === 'a')!.status).toBe('running');
  });

  it('a day row, even one reclaimed to pending, is never claimed as a request', async () => {
    addRow({ id: 'day', day: new Date('2024-03-02T00:00:00Z') });
    expect(await claimPendingRequests({ modes: ['bootstrap'], limit: 5 })).toEqual([]);
  });
});

describe("a scope's forward window and its backfill never run at once (D54 E)", () => {
  const both = ['bootstrap', 'forward'];

  it('with both pending, only the older is claimed; the other waits for it', async () => {
    addRow({ id: 'bf', mode: 'bootstrap', requestedAt: new Date('2026-12-01T00:00:00Z') });
    addRow({ id: 'fw', mode: 'forward', requestedAt: new Date('2026-12-02T00:00:00Z') });

    expect((await claimPendingRequests({ modes: both, limit: 5 })).map((c) => c.id)).toEqual([
      'bf',
    ]);
    // While the backfill request runs, its scope's forward request is not claimed.
    expect(await claimPendingRequests({ modes: both, limit: 5 })).toEqual([]);
    expect(db.rows.find((r) => r.id === 'fw')!.status).toBe('pending');

    // Once it completes, the forward request is free to claim.
    expect(await completeDayRun('bf', { day: null, filesProcessed: 0, captureLog: [] })).toBe(true);
    expect((await claimPendingRequests({ modes: both, limit: 5 })).map((c) => c.id)).toEqual([
      'fw',
    ]);
  });

  it('a running forward window holds its scope against a backfill request', async () => {
    addRow({ id: 'fw', mode: 'forward', status: 'running' });
    addRow({ id: 'bf', mode: 'bootstrap' });
    addRow({ id: 'other', accountId: 'acc-2', mode: 'bootstrap' });
    expect((await claimPendingRequests({ modes: both, limit: 5 })).map((c) => c.id)).toEqual([
      'other',
    ]);
    expect(db.rows.find((r) => r.id === 'bf')!.status).toBe('pending');
  });

  it("another office's scope of the account is not held", async () => {
    addRow({ id: 'fw', mode: 'forward', status: 'running' });
    addRow({ id: 'bf-office', mode: 'bootstrap', officeId: 'office-1' });
    expect((await claimPendingRequests({ modes: both, limit: 5 })).map((c) => c.id)).toEqual([
      'bf-office',
    ]);
  });
});

describe('handBackScope (D54 review 2, 3, 6)', () => {
  it('one transaction: request pending at its place, open day failed, drained day completed', async () => {
    const at = new Date('2026-11-30T00:00:00Z');
    addRow({ id: 'a', requestedAt: at });
    const [req] = await claimPendingRequests({ modes: ['bootstrap'], limit: 1 });
    const open = await createDayRun(req!, '2024-03-03');
    const drained = await createDayRun(req!, '2024-03-02');

    expect(
      await handBackScope(req!, {
        why: 'released',
        openDayRunIds: [open],
        drainedRunIds: [drained],
      }),
    ).toBe(true);

    expect(db.rows.find((r) => r.id === 'a')).toMatchObject({
      status: 'pending',
      attempts: 0,
      requestedAt: at,
    });
    expect(db.rows.find((r) => r.id === open)!.status).toBe('failed');
    expect(db.rows.find((r) => r.id === drained)!.status).toBe('completed');
    expect(db.rows.filter((r) => r.status === 'pending')).toHaveLength(1);
    // Claimable again, first in line.
    addRow({ id: 'later', accountId: 'acc-2', requestedAt: new Date('2026-12-05T00:00:00Z') });
    expect(
      (await claimPendingRequests({ modes: ['bootstrap'], limit: 1 })).map((c) => c.id),
    ).toEqual(['a']);
  });

  it('is idempotent: a second hand-back changes nothing and adds no row', async () => {
    addRow({ id: 'a' });
    const [req] = await claimPendingRequests({ modes: ['bootstrap'], limit: 1 });
    await handBackScope(req!, { why: 'released' });
    const before = db.rows.length;
    expect(await handBackScope(req!, { why: 'released again' })).toBe(false);
    expect(db.rows).toHaveLength(before);
    expect(db.rows.filter((r) => r.status === 'pending')).toHaveLength(1);
    expect(db.rows[0]!.attempts).toBe(0);
  });
});

describe('day rows are only finished while running (D54 review 5)', () => {
  it('completeDayRun and failDayRun leave a row that is no longer running alone', async () => {
    addRow({ id: 'p', status: 'pending', day: new Date('2024-03-02T00:00:00Z') });
    expect(
      await completeDayRun('p', { day: '2024-03-02', filesProcessed: 1, captureLog: [] }),
    ).toBe(false);
    expect(await failDayRun('p', 'boom', [])).toBe(false);
    expect(db.rows[0]!.status).toBe('pending');
  });

  it('a day row keeps the day it was created with', async () => {
    addRow({ id: 'a' });
    const [req] = await claimPendingRequests({ modes: ['bootstrap'], limit: 1 });
    const dayId = await createDayRun(req!, '2024-03-02');
    expect(db.rows.find((r) => r.id === dayId)).toMatchObject({
      status: 'running',
      requestedAt: req!.requestedAt,
      day: new Date('2024-03-02T00:00:00Z'),
      requestedBy: 'dcd5d8e3-0000-4000-a000-000000000001',
    });
    await completeDayRun(dayId, { day: null, filesProcessed: 0, captureLog: [] });
    expect(db.rows.find((r) => r.id === dayId)!.day).toEqual(new Date('2024-03-02T00:00:00Z'));
  });
});
