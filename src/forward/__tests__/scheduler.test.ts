/**
 * Forward sync on the scheduler (D54 item E): a claimed forward request runs
 * through runScheduler, the real Scheduler, metrics, probe, limits and
 * ForwardScopeSource, with the real openForwardBatch and commitForwardWindow.
 * The Activity window is a fake (prepareForwardWindow), and so is the scan
 * core's DayBatch (openDayBatch), the cursor write, the edit stats, the
 * notify and the run rows (a small table of statuses).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

const m = vi.hoisted(() => ({
  openDayBatch: vi.fn(),
  persistDriveForwardCursor: vi.fn(),
  writeRunEditStats: vi.fn(),
  notifyReviewers: vi.fn(),
}));

vi.mock('../../config', () => ({
  config: {
    DOWNLOAD_INFLIGHT_BYTES: 1_000,
    DOWNLOAD_HEAVY_BYTES: 500,
    NATIVE_READS_MAX: 4,
    MAX_OPEN_SCOPES: 4,
    SNAPSHOT_WRITE_FAILURE_LIMIT: 0,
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
vi.mock('../../scan/process-batch', () => ({
  openDayBatch: m.openDayBatch,
  processBatch: vi.fn(),
}));
vi.mock('../../drive/scope', () => ({
  loadScope: vi.fn(),
  scopeLabel: () => 'global',
  persistDriveForwardCursor: m.persistDriveForwardCursor,
}));
vi.mock('../stats', () => ({ writeRunEditStats: m.writeRunEditStats }));
vi.mock('../../drive/notify', () => ({ notifyReviewers: m.notifyReviewers }));
vi.mock('../../scan/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../scan/output')>()),
  log: vi.fn(),
}));
vi.mock('../../scan/timing', () => ({
  resetPhaseTimer: vi.fn(),
  printPhaseSummary: vi.fn(),
  timed: <T>(_p: string, fn: () => Promise<T>) => fn(),
}));

import { runScheduler, type RunSchedulerDeps } from '../../sched/run-scheduler';
import { ForwardScopeSource, type ForwardSourceDeps } from '../scope-source';
import type { ForwardWindow } from '../run';
import { DriveRateLimiter } from '../../drive/client';
import { StartRatePacer } from '../../drive/pacing';
import { __resetLimitsForTests, limits } from '../../limits';
import type { ClaimedRequest } from '../../drive/backfill-queue';
import type { TraversedFile } from '../../drive/types';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const WINDOW_END = new Date('2026-12-08T06:00:00Z');

const req = (id: string, accountId: string): ClaimedRequest => ({
  id,
  accountId,
  officeId: null,
  mode: 'forward',
  attempts: 1,
  allRemaining: false,
  errorMessage: null,
  requestedAt: new Date(Date.now() - 60_000),
});

const file = (id: string): TraversedFile => ({
  id,
  name: `${id}.pdf`,
  mimeType: 'application/pdf',
  parents: ['root'],
  path: `Acct / ${id}.pdf`,
  modifiedTime: null,
  modifiedByEmail: null,
  createdTime: null,
  size: 100,
  isFolder: false,
});

function windowFor(r: ClaimedRequest, files: number): ForwardWindow {
  return {
    accountId: r.accountId,
    officeId: null,
    syncRunId: r.id,
    startedAt: Date.now(),
    scope: {
      accountId: r.accountId,
      officeId: null,
      officeName: null,
      drives: [
        {
          id: 'drive-1',
          folderId: 'root',
          name: 'Drive',
          bootstrapCursor: null,
          bootstrapCompletedAt: new Date('2026-11-01T00:00:00Z'),
          backfillLine: '2026-11-01',
          forwardCursorAt: null,
          structureClassification: null,
        },
      ],
    },
    to: WINDOW_END,
    scanDate: '2026-12-08',
    days: ['2026-12-07'],
    editTallies: new Map(),
    scan: {
      ctx: { name: 'Acct', accountId: r.accountId } as never,
      structure: {
        attributor: null,
        nameDirectory: null,
        folderPathById: new Map(),
        familyByCampaignId: null,
      } as never,
      files: Array.from({ length: files }, (_, i) => file(`f${i}`)),
      filesUnfetchable: 0,
      actorEmailBy: new Map(),
    },
  };
}

interface World {
  rows: Map<string, string>;
  events: string[];
  drive: DriveRateLimiter;
  /** The batch outcome per merge attempt (the last one repeats). */
  outcomes: Array<{ stage3Failures: number }>;
  prepare: Map<string, () => Promise<ForwardWindow | null>>;
}

let w: World;

const runningOnly = (id: string, to: string): boolean => {
  if (w.rows.get(id) !== 'running') return false;
  w.rows.set(id, to);
  return true;
};

function sourceDeps(r: ClaimedRequest): Partial<ForwardSourceDeps> {
  return {
    prepareForwardWindow: async () => w.prepare.get(r.id)!(),
    completeDayRun: async (id, o) => {
      w.events.push(`complete ${id} files=${o.filesProcessed}`);
      return runningOnly(id, 'completed');
    },
    noteDayRetry: async (id, error) => {
      w.events.push(`retry ${id}: ${error}`);
    },
    failDayRun: async (id, error) => {
      w.events.push(`fail ${id}: ${error}`);
      return runningOnly(id, 'failed');
    },
    handBackScope: async (q) => runningOnly(q.id, 'pending'),
    sleep: async () => undefined,
  };
}

function deps(claims: ClaimedRequest[][]) {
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
      new ForwardScopeSource(r, { beginRead: o.beginRead, retryBaseMs: 5, deps: sourceDeps(r) }),
    driveLimiter: () => w.drive,
    pacers: {
      docs: new StartRatePacer(1000),
      slides: new StartRatePacer(1000),
      sheets: new StartRatePacer(1000),
    },
    limits,
    emit: (line) => lines.push(line),
    lock: async () => ({ release: async () => undefined, lost: new AbortController().signal }),
  };
  return { d, lines };
}

const cursorMoves = () => w.events.filter((e) => e.startsWith('cursor '));

beforeEach(() => {
  vi.clearAllMocks();
  __resetLimitsForTests({ fileSlots: 3, driveInflightInitial: 2, driveInflightMax: 4 });
  w = {
    rows: new Map(),
    events: [],
    drive: new DriveRateLimiter({ callsPerSec: 500, maxInFlight: 4 }),
    outcomes: [{ stage3Failures: 0 }],
    prepare: new Map(),
  };
  let merges = 0;
  m.openDayBatch.mockImplementation(async (files: TraversedFile[]) => ({
    size: files.length,
    profile: () => ({ gates: ['drive' as const], bytes: 100, llm: true }),
    readFile: async (i: number) => {
      await w.drive.run(() => sleep(2));
      w.events.push(`read ${files[i]!.id}`);
    },
    merge: async () => {
      w.events.push('merge');
      await sleep(3);
      const o = w.outcomes[Math.min(merges++, w.outcomes.length - 1)]!;
      return {
        stage3Failures: o.stage3Failures,
        cutOffEntities: [],
        transientFileErrors: 0,
        snapshotWriteFailures: 0,
        filesUnchanged: 0,
        candidates: [],
      };
    },
  }));
  m.persistDriveForwardCursor.mockImplementation(async (_acc: string, _d: unknown, to: Date) => {
    w.events.push(`cursor ${to.toISOString()}`);
  });
  m.writeRunEditStats.mockImplementation(async () => {
    w.events.push('stats');
    return 0;
  });
  m.notifyReviewers.mockResolvedValue({});
});

describe('forward sync on the scheduler', () => {
  it('reads the window as one day in propose mode; the cursor moves only after the merge', async () => {
    const r = req('fwd-a', 'acc-a');
    w.prepare.set(r.id, async () => windowFor(r, 4));
    const { d, lines } = deps([[r]]);

    const summary = await runScheduler({ idleExitMs: 20, claimEveryMs: 2, deps: d });

    // One scheduler claims both modes.
    expect(d.claim).toHaveBeenCalledWith(
      expect.objectContaining({ modes: ['bootstrap', 'forward'] }),
    );
    // The scan core got the window's files, in propose mode, under the request's row.
    expect(m.openDayBatch).toHaveBeenCalledTimes(1);
    expect(m.openDayBatch.mock.calls[0]![1]).toMatchObject({
      application: 'propose',
      editedAt: '2026-12-08',
      driveSyncRunId: 'fwd-a',
      unchangedGate: null,
    });
    expect(m.openDayBatch.mock.calls[0]![1]).not.toHaveProperty('concurrency');
    // Every file read as its own task, then the merge, then stats and the cursor.
    expect(w.events.filter((e) => e.startsWith('read ')).sort()).toEqual([
      'read f0',
      'read f1',
      'read f2',
      'read f3',
    ]);
    const merge = w.events.indexOf('merge');
    expect(merge).toBeGreaterThan(w.events.findLastIndex((e) => e.startsWith('read ')));
    expect(w.events.indexOf('stats')).toBeGreaterThan(merge);
    expect(cursorMoves()).toEqual([`cursor ${WINDOW_END.toISOString()}`]);
    expect(w.events.indexOf(cursorMoves()[0]!)).toBeGreaterThan(w.events.indexOf('stats'));
    // The request is the window's run row: completed with its files.
    expect(w.events).toContain('complete fwd-a files=4');
    expect(w.rows.get('fwd-a')).toBe('completed');
    expect(summary).toMatchObject({ daysMerged: 1, daysFailed: 0, failed: 0 });
    expect(summary.scopes).toEqual([
      expect.objectContaining({ scope: 'acc-a:global', end: 'done', daysMerged: 1 }),
    ]);
    // The metrics label the window with its end date.
    const day = lines.find((l) => l.startsWith('[sched.day] '));
    expect(JSON.parse(day!.slice('[sched.day] '.length))).toMatchObject({
      scope: 'acc-a:global',
      date: '2026-12-08',
      files: 4,
    });
  });

  it('a failed gate holds the cursor and retries the same window, which then commits', async () => {
    const r = req('fwd-a', 'acc-a');
    let prepared = 0;
    w.prepare.set(r.id, async () => {
      prepared++;
      return windowFor(r, 2);
    });
    w.outcomes = [{ stage3Failures: 1 }, { stage3Failures: 0 }];
    const { d } = deps([[r]]);

    const summary = await runScheduler({ idleExitMs: 20, claimEveryMs: 2, deps: d });

    const retry = w.events.findIndex((e) => e.startsWith('retry fwd-a'));
    expect(w.events[retry]).toMatch(/1 stage-3 failure\(s\) — cursor NOT advanced/);
    // No cursor move before the retry; one after it, at the same window end.
    expect(w.events.slice(0, retry).some((e) => e.startsWith('cursor '))).toBe(false);
    expect(cursorMoves()).toEqual([`cursor ${WINDOW_END.toISOString()}`]);
    // The same window: prepared once, its files opened again for the retry.
    expect(prepared).toBe(1);
    expect(m.openDayBatch).toHaveBeenCalledTimes(2);
    expect(w.events.filter((e) => e === 'merge')).toHaveLength(2);
    expect(w.rows.get('fwd-a')).toBe('completed');
    expect(summary).toMatchObject({ daysMerged: 1, daysFailed: 1, failed: 0 });
  });

  it('out of attempts, the request fails visibly and the cursor never moves', async () => {
    const r = req('fwd-a', 'acc-a');
    w.prepare.set(r.id, async () => windowFor(r, 1));
    w.outcomes = [{ stage3Failures: 2 }];
    const { d } = deps([[r]]);

    const summary = await runScheduler({ idleExitMs: 20, claimEveryMs: 2, deps: d });

    expect(cursorMoves()).toEqual([]);
    expect(w.events.filter((e) => e.startsWith('retry fwd-a'))).toHaveLength(2);
    expect(w.events.find((e) => e.startsWith('fail fwd-a'))).toMatch(/2 stage-3 failure\(s\)/);
    expect(w.rows.get('fwd-a')).toBe('failed');
    expect(summary).toMatchObject({ failed: 1, daysMerged: 0, daysFailed: 3 });
    expect(summary.scopes[0]).toMatchObject({
      end: 'failed',
      lastError: expect.stringMatching(/cursor NOT advanced/),
    });
  });

  it('a window that fails to read is retried before the scope joins; then it runs', async () => {
    const r = req('fwd-a', 'acc-a');
    let tries = 0;
    w.prepare.set(r.id, async () => {
      if (++tries === 1) throw new Error('1 transient metadata failure(s)');
      return windowFor(r, 1);
    });
    const { d } = deps([[r]]);
    const summary = await runScheduler({ idleExitMs: 20, claimEveryMs: 2, deps: d });
    expect(tries).toBe(2);
    expect(cursorMoves()).toHaveLength(1);
    expect(w.rows.get('fwd-a')).toBe('completed');
    expect(summary).toMatchObject({ daysMerged: 1, failed: 0 });
  });

  it('nothing to sync (a drive still backfilling) completes the request with no day', async () => {
    const r = req('fwd-a', 'acc-a');
    w.prepare.set(r.id, async () => null);
    const { d, lines } = deps([[r]]);
    const summary = await runScheduler({ idleExitMs: 20, claimEveryMs: 2, deps: d });
    expect(m.openDayBatch).not.toHaveBeenCalled();
    expect(cursorMoves()).toEqual([]);
    expect(w.rows.get('fwd-a')).toBe('completed');
    expect(summary).toMatchObject({ daysMerged: 0, failed: 0 });
    expect(summary.scopes[0]).toMatchObject({ end: 'done' });
    expect(lines.filter((l) => l.startsWith('[sched.day] '))).toHaveLength(0);
  });

  it('nothing changed: a day with no files whose merge only moves the cursor', async () => {
    const r = req('fwd-a', 'acc-a');
    w.prepare.set(r.id, async () => ({ ...windowFor(r, 0), scan: null }));
    const { d } = deps([[r]]);
    const summary = await runScheduler({ idleExitMs: 20, claimEveryMs: 2, deps: d });
    expect(m.openDayBatch).not.toHaveBeenCalled();
    expect(w.events).not.toContain('stats');
    expect(cursorMoves()).toEqual([`cursor ${WINDOW_END.toISOString()}`]);
    expect(w.rows.get('fwd-a')).toBe('completed');
    expect(summary).toMatchObject({ daysMerged: 1 });
  });

  it('runs many scopes side by side', async () => {
    const rs = [req('fwd-a', 'acc-a'), req('fwd-b', 'acc-b'), req('fwd-c', 'acc-c')];
    for (const r of rs) w.prepare.set(r.id, async () => windowFor(r, 3));
    const { d } = deps([rs]);
    const summary = await runScheduler({ idleExitMs: 20, claimEveryMs: 2, deps: d });
    expect(summary).toMatchObject({ daysMerged: 3, failed: 0 });
    expect(cursorMoves()).toHaveLength(3);
    // A later scope's files were read before the first scope's merge finished.
    expect(w.events.filter((e) => e === 'merge').length).toBe(3);
    expect(rs.map((r) => w.rows.get(r.id))).toEqual(['completed', 'completed', 'completed']);
  });

  it('a stop before the window merges hands the request back, cursor held', async () => {
    const r = req('fwd-a', 'acc-a');
    w.prepare.set(r.id, async () => {
      await sleep(30);
      return windowFor(r, 1);
    });
    const stop = new AbortController();
    const { d } = deps([[r]]);
    const done = runScheduler({
      idleExitMs: 1_000,
      claimEveryMs: 2,
      signal: stop.signal,
      deps: { ...d, sleep },
    });
    await sleep(5);
    stop.abort();
    const summary = await done;
    expect(cursorMoves()).toEqual([]);
    expect(w.rows.get('fwd-a')).toBe('pending');
    expect(summary).toMatchObject({ released: 1, failed: 0 });
  });
});
