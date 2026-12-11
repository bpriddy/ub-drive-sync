/**
 * runScheduler end to end (D54): claimed scopes run through the real
 * Scheduler, SchedMetrics, reserving probe, limits, Drive limiter and
 * BackfillScopeSource. The DB-facing steps (claims, the queue, the run rows)
 * and the day's work are fakes: a file read is a Drive call through the
 * limiter, a merge is a short "LLM" wait. The run rows are a small table,
 * so the tests can check that a scope ends with exactly one pending request.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

vi.mock('../../config', () => ({
  config: {
    DOWNLOAD_INFLIGHT_BYTES: 1_000,
    DOWNLOAD_HEAVY_BYTES: 500,
    NATIVE_READS_MAX: 4,
    MAX_OPEN_SCOPES: 4,
  },
}));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../prisma', () => ({ prisma: {} }));
vi.mock('../../drive/backfill-queue', () => ({
  ClaimHeartbeat: vi.fn(),
  claimPendingRequests: vi.fn(),
  reclaimStaleClaims: vi.fn(),
  resolveScopeFilter: vi.fn(),
  createDayRun: vi.fn(),
  completeDayRun: vi.fn(),
  noteDayRetry: vi.fn(),
  failDayRun: vi.fn(),
  handBackScope: vi.fn(),
  markDayMerged: vi.fn(),
  takeOverMergedDay: vi.fn(),
}));
vi.mock('../../backfill/run', () => ({
  listScopeQueues: vi.fn(),
  openQueuedDay: vi.fn(),
  checkDayGates: vi.fn(),
  drainCommittedDay: vi.fn(),
  printScanOutcome: vi.fn(),
  NotOnQueueError: class extends Error {},
}));
vi.mock('../../scan/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../scan/output')>()),
  log: vi.fn(),
}));
vi.mock('../../scan/timing', () => ({
  resetPhaseTimer: vi.fn(),
  printPhaseSummary: vi.fn(),
  timed: <T>(_p: string, fn: () => Promise<T>) => fn(),
}));

import { runScheduler, type RunSchedulerDeps } from '../run-scheduler';
import { BackfillScopeSource, type ScopeSourceDeps } from '../../backfill/scope-source';
import { DriveRateLimiter } from '../../drive/client';
import { StartRatePacer } from '../../drive/pacing';
import { __resetLimitsForTests, limits } from '../../limits';
import type { ClaimedRequest } from '../../drive/backfill-queue';
import type { OpenedDay } from '../../backfill/run';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const req = (id: string, accountId: string, minutesAgo: number): ClaimedRequest => ({
  id,
  accountId,
  officeId: null,
  mode: 'bootstrap',
  attempts: 1,
  allRemaining: true,
  errorMessage: null,
  requestedAt: new Date(Date.now() - minutesAgo * 60_000),
});

interface World {
  /** Queued days per scope (account id), oldest first, each a file count. */
  queues: Map<string, Array<{ date: string; files: number }>>;
  /** drive_sync_runs, as status by id (requests: `req-*`). */
  rows: Map<string, string>;
  events: string[];
  drive: DriveRateLimiter;
  driveCalls: number;
  mergeMs: number;
  /** Per scope: how long its first listing takes. */
  listingMs: Map<string, number>;
}

let w: World;

const runningOnly = (id: string, to: string): boolean => {
  if (w.rows.get(id) !== 'running') return false;
  w.rows.set(id, to);
  return true;
};

/** The day steps over the fake queue: a read is a Drive call, a merge a short wait. */
function sourceDeps(accountId: string): Partial<ScopeSourceDeps> {
  return {
    listScopeQueues: async () => {
      w.events.push(`list-start ${accountId}`);
      await sleep(w.listingMs.get(accountId) ?? 0);
      w.events.push(`list-done ${accountId}`);
      return 1;
    },
    openQueuedDay: async (_args, runIdFor) => {
      const day = w.queues.get(accountId)![0];
      if (!day) return null;
      const runId = await runIdFor(day.date);
      const batch = {
        size: day.files,
        profile: () => ({ gates: ['drive' as const], bytes: 100, llm: true }),
        readFile: async (i: number) => {
          await w.drive.run(async () => {
            w.driveCalls++;
            await sleep(2);
          });
          w.events.push(`read ${accountId} ${day.date} #${i}`);
        },
        merge: async () => {
          w.events.push(`merge-start ${accountId} ${day.date} @${runId}`);
          await sleep(w.mergeMs);
          return {
            synthesized: [],
            candidates: [],
            stage3Failures: 0,
            cutOffEntities: [],
            snapshotWriteFailures: 0,
          };
        },
      };
      return {
        sc: {},
        plan: { queuedRowIds: [`q-${accountId}-${day.date}`] },
        date: day.date,
        files: [],
        batch,
      } as unknown as OpenedDay;
    },
    checkDayGates: () => undefined,
    drainCommittedDay: async (_a, _sc, _plan, completeRun) => {
      const day = w.queues.get(accountId)!.shift()!; // drained
      w.events.push(`merged ${accountId} ${day.date}`);
      await completeRun?.({ day: day.date, filesProcessed: day.files, bootstrapCompleted: false });
      return { bootstrapCompleted: false };
    },
    printScanOutcome: async () => undefined,
    createDayRun: async (_r, day) => {
      const id = `${accountId}-${day}`;
      w.rows.set(id, 'running');
      return id;
    },
    takeOverMergedDay: async () => null,
    markDayMerged: async () => true,
    completeDayRun: async (id) => runningOnly(id, 'completed'),
    noteDayRetry: async () => undefined,
    failDayRun: async (id) => runningOnly(id, 'failed'),
    handBackScope: async (r, o) => {
      for (const id of o.openDayRunIds ?? []) runningOnly(id, 'failed');
      for (const id of o.drainedRunIds ?? []) runningOnly(id, 'completed');
      return runningOnly(r.id, 'pending');
    },
    sleep: async () => undefined,
  };
}

function deps(claims: ClaimedRequest[][], over: Partial<RunSchedulerDeps> = {}) {
  const lines: string[] = [];
  const d: Partial<RunSchedulerDeps> = {
    claim: vi.fn(async () => {
      const batch = claims.shift() ?? [];
      for (const r of batch) w.rows.set(r.id, 'running');
      return batch;
    }),
    resolveFilter: vi.fn(),
    reclaim: vi.fn(async () => 0),
    heartbeat: () => ({ start: vi.fn(), stop: vi.fn() }),
    makeSource: (r, o) =>
      new BackfillScopeSource(r, { ...o, deps: sourceDeps(r.accountId), retryBaseMs: 5 }),
    driveLimiter: () => w.drive,
    pacers: {
      docs: new StartRatePacer(1000),
      slides: new StartRatePacer(1000),
      sheets: new StartRatePacer(1000),
    },
    limits,
    emit: (line) => lines.push(line),
    lock: async () => ({ release: async () => undefined, lost: new AbortController().signal }),
    lockHolder: async () => 'all',
    ...over,
  };
  return { d, lines };
}

/** Rows of a scope's request and days, by status. */
const statuses = (prefix: string) =>
  [...w.rows.entries()].filter(([id]) => id.includes(prefix)).map(([id, s]) => `${id}:${s}`);

beforeEach(() => {
  __resetLimitsForTests({ fileSlots: 3, driveInflightInitial: 2, driveInflightMax: 4 });
  w = {
    queues: new Map(),
    rows: new Map(),
    events: [],
    drive: new DriveRateLimiter({ callsPerSec: 500, maxInFlight: 4 }),
    driveCalls: 0,
    mergeMs: 5,
    listingMs: new Map(),
  };
});

describe('runScheduler', () => {
  it('runs two scopes to the end of their queues, each merging its days in order', async () => {
    w.queues.set('acc-a', [
      { date: '2024-01-01', files: 3 },
      { date: '2024-01-02', files: 2 },
      { date: '2024-01-05', files: 4 },
    ]);
    w.queues.set('acc-b', [
      { date: '2023-06-01', files: 5 },
      { date: '2023-06-02', files: 1 },
    ]);
    const { d, lines } = deps([[req('req-a', 'acc-a', 20), req('req-b', 'acc-b', 10)]]);

    const summary = await runScheduler({ idleExitMs: 30, claimEveryMs: 5, deps: d });

    // Per scope: merged in date order, each merge after all of its day's reads.
    for (const [acc, dates] of [
      ['acc-a', ['2024-01-01', '2024-01-02', '2024-01-05']],
      ['acc-b', ['2023-06-01', '2023-06-02']],
    ] as const) {
      const merged = w.events.filter((e) => e.startsWith(`merged ${acc}`)).map((e) => e.slice(-10));
      expect(merged).toEqual(dates);
      for (const date of dates) {
        const lastRead = w.events.findLastIndex((e) => e.startsWith(`read ${acc} ${date}`));
        const mergeStart = w.events.findIndex((e) => e.startsWith(`merge-start ${acc} ${date}`));
        expect(mergeStart).toBeGreaterThan(lastRead);
      }
    }
    // The scopes ran side by side: b's first day was read before a finished.
    expect(w.events.findIndex((e) => e.startsWith('read acc-b'))).toBeLessThan(
      w.events.findIndex((e) => e === 'merged acc-a 2024-01-05'),
    );
    // A completed row per day, and each request completed once its scope drained.
    expect(statuses('acc-a').sort()).toEqual([
      'acc-a-2024-01-01:completed',
      'acc-a-2024-01-02:completed',
      'acc-a-2024-01-05:completed',
    ]);
    expect(w.rows.get('req-a')).toBe('completed');
    expect(w.rows.get('req-b')).toBe('completed');
    expect(w.driveCalls).toBe(15);
    expect(summary).toMatchObject({ daysMerged: 5, daysFailed: 0, failed: 0, requeuedAtExit: 0 });
    expect(summary.scopes.map((s) => [s.scope, s.end, s.daysMerged]).sort()).toEqual([
      ['acc-a:global', 'done', 3],
      ['acc-b:global', 'done', 2],
    ]);
    // The measurement: one [sched.day] line per merged day, and the run summary.
    const dayLines = lines.filter((l) => l.startsWith('[sched.day] '));
    expect(dayLines).toHaveLength(5);
    expect(JSON.parse(dayLines[0]!.slice('[sched.day] '.length))).toMatchObject({
      ok: true,
      files: expect.any(Number),
    });
    expect(lines.filter((l) => l.startsWith('[sched.gap] '))).toHaveLength(3);
    const run = lines.find((l) => l.startsWith('[sched.run] '));
    expect(JSON.parse(run!.slice('[sched.run] '.length))).toMatchObject({
      daysMerged: 5,
      peakRssMiB: expect.any(Number),
    });
  });

  it('a big first listing does not hold up another scope (review a)', async () => {
    w.queues.set('acc-a', [{ date: '2024-01-01', files: 1 }]);
    w.queues.set('acc-b', [{ date: '2024-02-01', files: 1 }]);
    w.listingMs.set('acc-a', 80);
    const { d } = deps([[req('req-a', 'acc-a', 20), req('req-b', 'acc-b', 10)]]);
    await runScheduler({ idleExitMs: 20, claimEveryMs: 2, deps: d });
    // b listed, read and merged while a was still listing.
    expect(w.events.indexOf('merged acc-b 2024-02-01')).toBeLessThan(
      w.events.indexOf('list-done acc-a'),
    );
    expect(w.events.indexOf('merged acc-a 2024-01-01')).toBeGreaterThan(-1);
  });

  it('claims a request that arrives while running, and exits only after idling', async () => {
    w.queues.set('acc-a', [{ date: '2024-01-01', files: 1 }]);
    w.queues.set('acc-b', [{ date: '2024-02-01', files: 1 }]);
    const { d } = deps([[req('req-a', 'acc-a', 5)], [], [req('req-b', 'acc-b', 1)]]);
    const summary = await runScheduler({ idleExitMs: 40, claimEveryMs: 2, deps: d });
    expect(summary.scopes.map((s) => s.end)).toEqual(['done', 'done']);
    expect(summary.daysMerged).toBe(2);
  });

  it('a failed claim is logged and retried at the next look, not fatal to the run', async () => {
    w.queues.set('acc-a', [{ date: '2024-01-01', files: 1 }]);
    w.queues.set('acc-b', [{ date: '2024-02-01', files: 1 }]);
    const batches = [[req('req-a', 'acc-a', 5)], 'fail', [req('req-b', 'acc-b', 1)]] as const;
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((l: string) => void errors.push(l));
    const { d } = deps([], {
      claim: vi.fn(async () => {
        const next = (batches as unknown as unknown[]).shift() ?? [];
        if (next === 'fail') throw new Error('Transaction already closed');
        const batch = next as ClaimedRequest[];
        for (const r of batch) w.rows.set(r.id, 'running');
        return batch;
      }),
    });
    const summary = await runScheduler({ idleExitMs: 40, claimEveryMs: 2, deps: d });
    spy.mockRestore();
    expect(summary.scopes.map((s) => s.end)).toEqual(['done', 'done']);
    expect(errors.some((l) => l.includes('sched.claim_failed'))).toBe(true);
  });

  it('a trial limit hands the request back, queue intact, as the one pending row', async () => {
    w.queues.set('acc-a', [
      { date: '2024-01-01', files: 1 },
      { date: '2024-01-02', files: 1 },
      { date: '2024-01-03', files: 1 },
    ]);
    const { d } = deps([[req('req-a', 'acc-a', 5)]]);
    const summary = await runScheduler({ idleExitMs: 20, claimEveryMs: 2, maxDays: 2, deps: d });
    expect(summary).toMatchObject({ daysMerged: 2, trialStopped: 1, released: 1, failed: 0 });
    expect(w.rows.get('req-a')).toBe('pending');
    expect([...w.rows.values()].filter((s) => s === 'pending')).toHaveLength(1);
    expect(w.queues.get('acc-a')!.map((q) => q.date)).toEqual(['2024-01-03']);
  });

  it('a stop waits for a merging day, then hands the scope back once (review 5)', async () => {
    w.queues.set('acc-a', [
      { date: '2024-01-01', files: 2 },
      { date: '2024-01-02', files: 2 },
    ]);
    w.mergeMs = 60;
    const stop = new AbortController();
    const { d } = deps([[req('req-a', 'acc-a', 5)]]);
    const done = runScheduler({
      idleExitMs: 1_000,
      claimEveryMs: 2,
      stopGraceMs: 1_000,
      signal: stop.signal,
      deps: { ...d, sleep },
    });
    await vi.waitFor(() => expect(w.events.some((e) => e.startsWith('merge-start'))).toBe(true));
    // Mid-merge: the request is still held.
    stop.abort();
    expect(w.rows.get('req-a')).toBe('running');
    const summary = await done;
    // The merge finished and completed its day; then the request went back,
    // the only pending row of the scope.
    expect(w.rows.get('acc-a-2024-01-01')).toBe('completed');
    expect(w.rows.get('req-a')).toBe('pending');
    expect([...w.rows.values()].filter((s) => s === 'pending')).toHaveLength(1);
    expect(summary).toMatchObject({ released: 1, leftRunning: 0 });
    expect(w.queues.get('acc-a')!.map((q) => q.date)).toEqual(['2024-01-02']);
  });

  it('a lost lock stops the run like a stop: the merging day finishes, the scope goes back', async () => {
    w.queues.set('acc-a', [
      { date: '2024-01-01', files: 2 },
      { date: '2024-01-02', files: 2 },
    ]);
    w.mergeMs = 60;
    const lost = new AbortController();
    const released = vi.fn(async () => undefined);
    const { d, lines } = deps([[req('req-a', 'acc-a', 5)]], {
      lock: async () => ({ release: released, lost: lost.signal }),
    });
    const done = runScheduler({
      idleExitMs: 1_000,
      claimEveryMs: 2,
      stopGraceMs: 1_000,
      deps: { ...d, sleep },
    });
    await vi.waitFor(() => expect(w.events.some((e) => e.startsWith('merge-start'))).toBe(true));
    lost.abort();
    const summary = await done;
    expect(summary).toMatchObject({ lockLost: true, released: 1, leftRunning: 0 });
    expect(w.rows.get('acc-a-2024-01-01')).toBe('completed');
    expect(w.rows.get('req-a')).toBe('pending');
    expect(w.queues.get('acc-a')!.map((q) => q.date)).toEqual(['2024-01-02']);
    expect(released).toHaveBeenCalledTimes(1);
    void lines;
  });

  it('a merge that outlives the stop grace keeps its request running, never handed back under it', async () => {
    w.queues.set('acc-a', [{ date: '2024-01-01', files: 1 }]);
    w.mergeMs = 150;
    const stop = new AbortController();
    const { d } = deps([[req('req-a', 'acc-a', 5)]]);
    const done = runScheduler({
      idleExitMs: 1_000,
      claimEveryMs: 2,
      stopGraceMs: 10,
      signal: stop.signal,
      deps: { ...d, sleep },
    });
    await vi.waitFor(() => expect(w.events.some((e) => e.startsWith('merge-start'))).toBe(true));
    stop.abort();
    const summary = await done;
    expect(summary).toMatchObject({ leftRunning: 1, released: 0 });
    expect(w.rows.get('req-a')).toBe('running'); // the stale reclaim hands it back later
    await sleep(200);
    expect([...w.rows.values()].filter((s) => s === 'pending')).toHaveLength(0);
  });

  it('a second scheduler backs off while another holds the lock, and the lock is released at the end', async () => {
    w.queues.set('acc-a', [{ date: '2024-01-01', files: 1 }]);
    let held = false;
    const lock = async () => {
      if (held) return null;
      held = true;
      return {
        lost: new AbortController().signal,
        release: async () => {
          held = false;
        },
      };
    };
    const first = deps([[req('req-a', 'acc-a', 5)]], { lock });
    const second = deps([[req('req-b', 'acc-b', 5)]], { lock });
    const running = runScheduler({ idleExitMs: 30, claimEveryMs: 2, deps: first.d });
    const skipped = await runScheduler({ idleExitMs: 30, claimEveryMs: 2, deps: second.d });
    expect(skipped).toMatchObject({ skipped: true, daysMerged: 0, scopes: [] });
    expect(second.d.claim).not.toHaveBeenCalled();
    expect(await running).toMatchObject({ skipped: false, daysMerged: 1 });
    expect(held).toBe(false);
  });

  it('a full scheduler waits while a filtered trial holds the lock, then runs', async () => {
    w.queues.set('acc-b', [{ date: '2024-01-01', files: 1 }]);
    let trialHolds = 3; // the trial still holds the lock for three tries
    const kinds: string[] = [];
    const lock = vi.fn(async (kind: string) => {
      kinds.push(kind);
      if (trialHolds-- > 0) return null;
      return { release: async () => undefined, lost: new AbortController().signal };
    });
    const waits: number[] = [];
    const full = deps([[req('req-b', 'acc-b', 5)]], {
      lock,
      lockHolder: async () => 'filtered',
      sleep: (ms) => {
        waits.push(ms);
        return new Promise((r) => setTimeout(r, Math.min(ms, 2)));
      },
    });
    const res = await runScheduler({
      idleExitMs: 30,
      claimEveryMs: 2,
      lockWaitEveryMs: 7,
      deps: full.d,
    });
    expect(res).toMatchObject({ skipped: false, daysMerged: 1 });
    expect(kinds).toEqual(['all', 'all', 'all', 'all']);
    expect(waits.filter((ms) => ms === 7)).toHaveLength(3);
  });

  it('a filtered trial skips when any scheduler holds the lock, without asking which', async () => {
    const lockHolder = vi.fn(async () => 'filtered' as const);
    const trial = deps([[req('req-b', 'acc-b', 5)]], {
      lock: async (kind) =>
        kind === 'filtered'
          ? null
          : { release: async () => undefined, lost: new AbortController().signal },
      lockHolder,
      resolveFilter: vi.fn(async () => ({ accountIds: [], scopes: [] })),
    });
    const res = await runScheduler({ idleExitMs: 30, scopeFilter: ['acc-b'], deps: trial.d });
    expect(res).toMatchObject({ skipped: true });
    expect(lockHolder).not.toHaveBeenCalled();
    expect(trial.d.claim).not.toHaveBeenCalled();
  });
});
