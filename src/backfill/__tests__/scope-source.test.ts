/**
 * BackfillScopeSource (D54): one claimed scope's queue as the scheduler sees
 * it. The queue (queue.ts) and the day steps (run.ts: openQueuedDay,
 * commitDay) are the real ones over an in-memory stand-in for the two queue
 * tables; the entity, the structure and the day's batch are fakes, and the
 * run rows are recorded. The scheduler is played by hand: open a day, read
 * its files, merge it, open the next.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraversedFile } from '../../drive/types';
import type { ScopeDrive } from '../../drive/scope';
import type { EntityCtx } from '../../scan/batch-types';
import type { ClaimedRequest } from '../../drive/backfill-queue';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

interface Row {
  id: string;
  accountDriveId: string;
  day: Date;
  part: number;
  files: TraversedFile[];
}

const db = vi.hoisted(() => ({
  rows: [] as Row[],
  drives: new Map<string, Record<string, unknown>>(),
  /** Drains to fail (the drain's transaction throws) before one succeeds. */
  failDrains: 0,
}));

const m = vi.hoisted(() => ({
  loadEntity: vi.fn(),
  openDayBatch: vi.fn(),
  persistDriveCursor: vi.fn(),
  /** The outcome each merge returns, by day. */
  stage3Failures: new Map<string, number>(),
  /** The entities each merge reports cut off, by day. */
  cutOff: new Map<string, string[]>(),
  reads: [] as string[],
  merges: [] as string[],
}));

vi.mock('../../prisma', () => {
  const inDrives = (where: { accountDriveId?: { in: string[] } | string }) => (r: Row) =>
    typeof where.accountDriveId === 'string'
      ? r.accountDriveId === where.accountDriveId
      : (where.accountDriveId?.in ?? []).includes(r.accountDriveId);
  const table = {
    findMany: async (q: {
      where: { accountDriveId: { in: string[] }; day?: Date };
      distinct?: string[];
    }) => {
      let rows = db.rows.filter(inDrives(q.where));
      if (q.where.day) rows = rows.filter((r) => r.day.getTime() === q.where.day!.getTime());
      rows.sort((a, b) => a.part - b.part);
      if (q.distinct?.[0] === 'accountDriveId') {
        return [...new Set(rows.map((r) => r.accountDriveId))].map((accountDriveId) => ({
          accountDriveId,
        }));
      }
      if (q.distinct?.[0] === 'day') {
        return [...new Set(rows.map((r) => r.day.getTime()))].map((t) => ({ day: new Date(t) }));
      }
      return rows;
    },
    findFirst: async (q: { where: { accountDriveId: { in: string[] } } }) =>
      db.rows.filter(inDrives(q.where)).sort((a, b) => a.day.getTime() - b.day.getTime())[0] ??
      null,
    aggregate: async () => ({ _min: { day: null }, _max: { day: null } }),
    count: async (q: { where: { accountDriveId: string } }) =>
      db.rows.filter(inDrives(q.where)).length,
    deleteMany: async (q: { where: { id: { in: string[] } } }) => {
      db.rows = db.rows.filter((r) => !q.where.id.in.includes(r.id));
    },
  };
  const client = {
    campaignPiece: { findMany: async () => [] },
    accountDriveBackfillFileList: table,
    accountDrive: {
      update: async (q: { where: { id: string }; data: Record<string, unknown> }) => {
        if (db.failDrains > 0) {
          db.failDrains--;
          throw new Error('timed out fetching a new connection from the pool');
        }
        db.drives.set(q.where.id, { ...(db.drives.get(q.where.id) ?? {}), ...q.data });
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(client),
  };
  return { prisma: client };
});
vi.mock('../../config', () => ({ config: { SNAPSHOT_WRITE_FAILURE_LIMIT: 0 } }));
vi.mock('../entity', () => ({ loadEntity: m.loadEntity }));
vi.mock('../queue-listing', () => ({ listAndQueueDrive: vi.fn() }));
vi.mock('../discovery', () => ({ gatherFilesAuto: vi.fn(), gatherFilesRecursive: vi.fn() }));
vi.mock('../../drive/client', () => ({ driveStartTime: vi.fn() }));
vi.mock('../structure-stage', () => ({
  resolveAccountStructure: async () => ({
    attributor: {},
    nameDirectory: {},
    familyByCampaignId: new Map(),
    folderPathById: new Map(),
  }),
}));
vi.mock('../structure-mode', () => ({ runStructureOnly: vi.fn() }));
vi.mock('../../scan/process-batch', () => ({
  openDayBatch: m.openDayBatch,
  processBatch: vi.fn(),
}));
vi.mock('../../drive/scope', () => ({ persistDriveCursor: m.persistDriveCursor }));
vi.mock('../../scan/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../scan/output')>()),
  log: vi.fn(),
}));
vi.mock('../../drive/backfill-queue', () => ({
  createDayRun: vi.fn(),
  completeDayRun: vi.fn(),
  noteDayRetry: vi.fn(),
  failDayRun: vi.fn(),
  handBackScope: vi.fn(),
  markDayMerged: vi.fn(),
  takeOverMergedDay: vi.fn(),
}));

import { BackfillScopeSource, type ScopeSourceDeps } from '../scope-source';

const REQ: ClaimedRequest = {
  id: 'req-1',
  accountId: 'acc-1',
  officeId: 'office-lon',
  mode: 'bootstrap',
  attempts: 1,
  allRemaining: true,
  errorMessage: null,
  requestedAt: new Date('2026-12-01T00:00:00Z'),
};

function file(id: string): TraversedFile {
  return {
    id,
    name: `${id}.pdf`,
    mimeType: 'application/pdf',
    parents: ['p'],
    path: `Acme / ${id}.pdf`,
    modifiedTime: null,
    modifiedByEmail: null,
    createdTime: null,
    size: 10,
    isFolder: false,
  };
}

function queueDay(day: string, ids: string[]): void {
  db.rows.push({
    id: `row-${day}`,
    accountDriveId: 'a',
    day: new Date(`${day}T00:00:00Z`),
    part: 0,
    files: ids.map(file),
  });
}

const DRIVE: ScopeDrive = {
  id: 'a',
  folderId: 'folder-a',
  name: 'Drive a',
  bootstrapCursor: null,
  bootstrapCompletedAt: null,
  backfillLine: '2026-12-08',
  forwardCursorAt: null,
  structureClassification: null,
};

/** A fresh entity per load, numbered, so the test can tell loads apart. */
let loads = 0;
function freshCtx(): EntityCtx {
  loads++;
  // The drive as the DB has it now (drainDay moves its cursor and completes it).
  const saved = db.drives.get('a') ?? {};
  const drives: ScopeDrive[] = [
    {
      ...DRIVE,
      bootstrapCursor: saved['bootstrapCursor']
        ? (saved['bootstrapCursor'] as Date).toISOString().slice(0, 10)
        : null,
      bootstrapCompletedAt: (saved['bootstrapCompletedAt'] as Date | undefined) ?? null,
    },
  ];
  return {
    type: 'account',
    id: 'acc-1',
    name: `Acme (load ${loads})`,
    folderId: 'folder-a',
    accountId: 'acc-1',
    accountFolderId: 'folder-a',
    officeId: 'office-lon',
    scope: { accountId: 'acc-1', officeId: 'office-lon', officeName: 'London', drives },
    accountState: {} as EntityCtx['accountState'],
    accountName: 'Acme',
    campaignName: null,
    campaignState: null,
    statusMarkdown: `status after ${m.merges.length} merge(s)`,
    statusSensitiveMarkdown: null,
    driveBootstrapCursor: null,
    driveStructureClassification: null,
    reviewerEmail: null,
    reviewerStaffId: null,
  };
}

/** What the source did to drive_sync_runs, row by row. */
interface RunRow {
  id: string;
  day: string | null;
  status: 'running' | 'completed' | 'failed' | 'pending';
  merged: boolean;
  /** completeDayRun's flag (a cut-off day), when given. */
  flag?: string | null;
}
let runs: Map<string, RunRow>;
/** completeDayRun calls to fail before one succeeds. */
let failCompletes: number;
/** What takeOverMergedDay finds per day: the row and the queue rows its merge read. */
let mergedBefore: Map<string, { runId: string; rowIds: string[] }>;

function deps(): Partial<ScopeSourceDeps> {
  const runningOnly = (id: string, to: RunRow['status']) => {
    const r = runs.get(id);
    if (!r || r.status !== 'running') return false;
    r.status = to;
    return true;
  };
  return {
    listScopeQueues: async () => 0,
    createDayRun: async (_req, day) => {
      const id = `run-${day}-${runs.size}`;
      runs.set(id, { id, day, status: 'running', merged: false });
      return id;
    },
    takeOverMergedDay: async (_req, day) => {
      const m = mergedBefore.get(day);
      if (!m) return null;
      runs.set(m.runId, { id: m.runId, day, status: 'running', merged: true });
      return { ...m, marker: `[merged] ${day} rows=${m.rowIds.join(',')}` };
    },
    markDayMerged: async (id, day, rowIds) => {
      runs.get(id)!.merged = true;
      return `[merged] ${day} rows=${rowIds.join(',')}`;
    },
    completeDayRun: async (id, r) => {
      if (failCompletes > 0) {
        failCompletes--;
        throw new Error('db blip');
      }
      const row = runs.get(id);
      if (row?.status === 'running') row.flag = r.flag ?? null;
      return runningOnly(id, 'completed');
    },
    noteDayRetry: async () => undefined,
    failDayRun: async (id) => runningOnly(id, 'failed'),
    handBackScope: async (req, o) => {
      for (const id of o.openDayRunIds ?? []) runningOnly(id, 'failed');
      for (const id of o.drainedRunIds ?? []) runningOnly(id, 'completed');
      return runningOnly(req.id, 'pending');
    },
    printScanOutcome: async () => undefined,
    sleep: async () => undefined,
  };
}

const status = (id: string) => runs.get(id)?.status;
const dayRows = () => [...runs.values()].filter((r) => r.day !== null);

/** Play the scheduler for one day: read every file, then merge. */
async function runDay(src: BackfillScopeSource) {
  const day = await src.openNextDay();
  if (!day) return null;
  for (let i = 0; i < day.files.length; i++) await day.readFile(i);
  await day.merge();
  return day;
}

beforeEach(() => {
  db.rows = [];
  db.drives = new Map();
  db.failDrains = 0;
  loads = 0;
  m.reads = [];
  m.merges = [];
  m.stage3Failures = new Map();
  m.cutOff = new Map();
  runs = new Map([['req-1', { id: 'req-1', day: null, status: 'running', merged: false }]]);
  failCompletes = 0;
  mergedBefore = new Map();
  m.loadEntity.mockReset().mockImplementation(async () => freshCtx());
  m.persistDriveCursor.mockReset();
  m.openDayBatch.mockReset().mockImplementation(async (files: TraversedFile[], opts) => ({
    size: files.length,
    profile: () => ({ gates: ['drive'], bytes: 10, llm: true }),
    readFile: async (i: number) => {
      m.reads.push(`${opts.editedAt}:${files[i]!.id}`);
    },
    merge: async () => {
      m.merges.push(`${opts.editedAt}@${opts.driveSyncRunId}:${opts.ctx.statusMarkdown}`);
      return {
        synthesized: [],
        candidates: [],
        stage3Failures: m.stage3Failures.get(opts.editedAt) ?? 0,
        cutOffEntities: m.cutOff.get(opts.editedAt) ?? [],
        snapshotWriteFailures: 0,
      };
    },
  }));
});

describe('BackfillScopeSource', () => {
  it('opens the days oldest first, loading the entity fresh for each, one run row per day', async () => {
    queueDay('2024-03-05', ['c']);
    queueDay('2024-03-02', ['a', 'b']);
    const src = new BackfillScopeSource(REQ, { deps: deps() });

    const first = await runDay(src);
    const second = await runDay(src);
    expect(await src.openNextDay()).toBeNull();

    expect([first?.date, second?.date]).toEqual(['2024-03-02', '2024-03-05']);
    expect(m.reads).toEqual(['2024-03-02:a', '2024-03-02:b', '2024-03-05:c']);
    // The entity (the previous merge's output) is read again for every day,
    // and once more to find the queue empty.
    expect(m.loadEntity).toHaveBeenCalledTimes(3);
    expect(m.merges).toEqual([
      `2024-03-02@${first!.runId}:status after 0 merge(s)`,
      `2024-03-05@${second!.runId}:status after 1 merge(s)`,
    ]);
    // Each day has its own row, completed and marked merged before its drain.
    expect(dayRows().map((r) => [r.day, r.status, r.merged])).toEqual([
      ['2024-03-02', 'completed', true],
      ['2024-03-05', 'completed', true],
    ]);
    expect(db.rows).toEqual([]);
    expect(db.drives.get('a')?.['bootstrapCompletedAt']).toBeInstanceOf(Date);
    // The request completes only when the scope is done.
    expect(status('req-1')).toBe('completed');
    expect(src.end).toBe('done');
    expect(src.liveRunIds).toEqual([]);
  });

  it('a day with cut-off answers commits, flagged on its row, and the scope goes on', async () => {
    queueDay('2024-03-02', ['a']);
    queueDay('2024-03-05', ['b']);
    m.cutOff.set('2024-03-02', ['account:Starbucks']);
    const src = new BackfillScopeSource(REQ, { deps: deps() });

    const first = await runDay(src);
    const second = await runDay(src);

    expect(dayRows().map((r) => [r.day, r.status, r.flag])).toEqual([
      [
        '2024-03-02',
        'completed',
        expect.stringMatching(/^cut off: account:Starbucks — not updated/),
      ],
      ['2024-03-05', 'completed', null],
    ]);
    expect([first?.date, second?.date]).toEqual(['2024-03-02', '2024-03-05']);
    expect(db.rows).toEqual([]);
  });

  it('holds its request running between two days (review 1)', async () => {
    queueDay('2024-03-02', ['a']);
    queueDay('2024-03-05', ['b']);
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    await runDay(src);
    // Day one is completed; the scope is still claimed.
    expect(dayRows().map((r) => r.status)).toEqual(['completed']);
    expect(status('req-1')).toBe('running');
    expect(src.liveRunIds).toEqual(['req-1']);
    const second = await src.openNextDay();
    expect(src.liveRunIds).toEqual(['req-1', second!.runId]);
  });

  it('a scope with nothing queued completes its request', async () => {
    db.drives.set('a', { bootstrapCursor: new Date('2024-03-01T00:00:00Z') });
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    expect(await src.openNextDay()).toBeNull();
    expect(status('req-1')).toBe('completed');
    expect(dayRows()).toEqual([]);
    expect(m.persistDriveCursor).toHaveBeenCalledWith(
      'acc-1',
      expect.objectContaining({ id: 'a' }),
      '2024-03-01',
      true,
    );
    expect(src.end).toBe('done');
  });

  it('a scope whose every drive is complete is caught up, not off the queue', async () => {
    db.drives.set('a', { bootstrapCompletedAt: new Date('2026-12-01T00:00:00Z') });
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    expect(await src.openNextDay()).toBeNull();
    expect(src.end).toBe('done');
  });

  it('a failed day is retried as the same day, on the same row, then stops the scope', async () => {
    queueDay('2024-03-02', ['a']);
    queueDay('2024-03-05', ['b']);
    m.stage3Failures.set('2024-03-02', 1);
    const src = new BackfillScopeSource(REQ, {
      deps: deps(),
      maxDayAttempts: 2,
      retryBaseMs: 1000,
    });

    const day = await src.openNextDay();
    await day!.readFile(0);
    const err = await day!.merge().catch((e: unknown) => e);
    expect(await src.onDayFailed(day!, err)).toEqual({ retryAfterMs: 1000 });
    // A gate failure: the day was not marked merged, so it is merged again.
    expect(runs.get(day!.runId)!.merged).toBe(false);

    const again = await src.openNextDay();
    expect(again?.date).toBe('2024-03-02');
    expect(again?.runId).toBe(day!.runId);
    await again!.readFile(0);
    const err2 = await again!.merge().catch((e: unknown) => e);
    expect(await src.onDayFailed(again!, err2)).toBe('stop');
    expect(m.merges).toHaveLength(2);
    expect(status(day!.runId)).toBe('failed');
    // The failure is on the request too, visibly.
    expect(status('req-1')).toBe('failed');
    expect(src.end).toBe('failed');
    expect(src.liveRunIds).toEqual([]);
    expect(db.rows.map((r) => r.id).sort()).toEqual(['row-2024-03-02', 'row-2024-03-05']);
  });

  it('a drain that fails after the merge wrote is retried as the drain only (review 7)', async () => {
    queueDay('2024-03-02', ['a']);
    queueDay('2024-03-05', ['b']);
    db.failDrains = 1;
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    const day = await src.openNextDay();
    await day!.readFile(0);
    const err = await day!.merge().catch((e: unknown) => e);
    expect(String(err)).toMatch(/connection from the pool/);
    expect(runs.get(day!.runId)!.merged).toBe(true);
    expect(await src.onDayFailed(day!, err)).toEqual({ retryAfterMs: 60_000 });

    const retry = await src.openNextDay();
    expect(retry).toMatchObject({ date: '2024-03-02', runId: day!.runId, files: [] });
    await retry!.merge();
    // One merge, not two; the day drained; the scope carries on.
    expect(m.merges).toHaveLength(1);
    expect(status(day!.runId)).toBe('completed');
    expect(db.rows.map((r) => r.id)).toEqual(['row-2024-03-05']);
    expect((await runDay(src))?.date).toBe('2024-03-05');
  });

  it('a day an earlier process merged is drained only (the marker, review 7)', async () => {
    queueDay('2024-03-02', ['a']);
    mergedBefore.set('2024-03-02', { runId: 'old-run', rowIds: ['row-2024-03-02'] });
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    const day = await src.openNextDay();
    expect(day).toMatchObject({ date: '2024-03-02', runId: 'old-run', files: [] });
    await day!.merge();
    expect(m.merges).toEqual([]);
    expect(status('old-run')).toBe('completed');
    expect(db.rows).toEqual([]);
  });

  it('a takeover drains only the rows that merge read; rows queued since open as a normal day (re-review B)', async () => {
    queueDay('2024-03-02', ['a']);
    // A drive linked later queued the same date after the merge.
    db.rows.push({
      id: 'row-new-drive',
      accountDriveId: 'a',
      day: new Date('2024-03-02T00:00:00Z'),
      part: 1,
      files: [file('late')],
    });
    mergedBefore.set('2024-03-02', { runId: 'old-run', rowIds: ['row-2024-03-02'] });
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    const drainOnly = await src.openNextDay();
    await drainOnly!.merge();
    expect(m.merges).toEqual([]);
    expect(db.rows.map((r) => r.id)).toEqual(['row-new-drive']);
    // The rest of the date is read and merged as a normal day.
    mergedBefore.clear();
    const rest = await runDay(src);
    expect(rest).toMatchObject({ date: '2024-03-02' });
    expect(m.reads).toEqual(['2024-03-02:late']);
    expect(m.merges).toHaveLength(1);
    expect(db.rows).toEqual([]);
  });

  it('a drain failure after merge failures still gets its own retries (re-review C)', async () => {
    queueDay('2024-03-02', ['a']);
    m.stage3Failures.set('2024-03-02', 1);
    const src = new BackfillScopeSource(REQ, { deps: deps(), maxDayAttempts: 3 });
    for (let i = 0; i < 2; i++) {
      const d = await src.openNextDay();
      await d!.readFile(0);
      expect(await src.onDayFailed(d!, await d!.merge().catch((e: unknown) => e))).toEqual({
        retryAfterMs: expect.any(Number),
      });
    }
    // The third merge succeeds; its drain fails once.
    m.stage3Failures.clear();
    db.failDrains = 1;
    const d = await src.openNextDay();
    await d!.readFile(0);
    const err = await d!.merge().catch((e: unknown) => e);
    expect(await src.onDayFailed(d!, err)).toEqual({ retryAfterMs: expect.any(Number) });
    const retry = await src.openNextDay();
    await retry!.merge();
    expect(status(d!.runId)).toBe('completed');
    expect(m.merges).toHaveLength(3);
    expect(db.rows).toEqual([]);
  });

  it('a failed open is retried, and out of retries fails the request visibly (review 4)', async () => {
    queueDay('2024-03-02', ['a']);
    m.loadEntity.mockRejectedValueOnce(new Error('db down'));
    const src = new BackfillScopeSource(REQ, { deps: deps(), retryBaseMs: 10 });
    const err = await src.openNextDay().catch((e: unknown) => e);
    expect(await src.onOpenFailed(err)).toEqual({ retryAfterMs: 10 });
    expect(src.end).toBe('running');
    expect((await runDay(src))?.date).toBe('2024-03-02');

    m.loadEntity.mockRejectedValue(new Error('db down'));
    const failing = new BackfillScopeSource(REQ, { deps: deps(), maxDayAttempts: 2 });
    runs.set('req-1', { id: 'req-1', day: null, status: 'running', merged: false });
    for (const expected of [{ retryAfterMs: 60_000 }, 'stop']) {
      const e = await failing.openNextDay().catch((x: unknown) => x);
      expect(await failing.onOpenFailed(e)).toEqual(expected);
    }
    expect(failing.end).toBe('failed');
    expect(status('req-1')).toBe('failed');
  });

  it('not on the queue: the request itself is handed back, no second row (review 2)', async () => {
    m.loadEntity.mockImplementation(async () => ({ ...freshCtx(), type: 'campaign' }));
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    expect(await src.openNextDay()).toBeNull();
    expect(src.end).toBe('not-on-queue');
    expect(src.liveRunIds).toEqual(['req-1']);
    expect(await src.handBack('not on the queue')).toBe(true);
    expect(status('req-1')).toBe('pending');
    expect(runs.size).toBe(1);
  });

  it('a hand-back with a day open fails that day, pends the request once (review 3)', async () => {
    queueDay('2024-03-02', ['a']);
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    const day = await src.openNextDay();
    expect(await src.handBack('stop')).toBe(true);
    expect(await src.handBack('stop again')).toBe(false);
    expect(status(day!.runId)).toBe('failed');
    expect(status('req-1')).toBe('pending');
    expect([...runs.values()].filter((r) => r.status === 'pending')).toHaveLength(1);
    expect(src.liveRunIds).toEqual([]);
  });

  it('a drained day whose row cannot be completed stays held, then is completed (review 6)', async () => {
    queueDay('2024-03-02', ['a']);
    failCompletes = 3;
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    const day = await runDay(src);
    // The day drained; its row is still running and held (heartbeated).
    expect(db.rows).toEqual([]);
    expect(status(day!.runId)).toBe('running');
    expect(src.liveRunIds).toEqual(['req-1', day!.runId]);
    // The scope ends: the row is completed then.
    expect(await src.openNextDay()).toBeNull();
    expect(status(day!.runId)).toBe('completed');
    expect(status('req-1')).toBe('completed');
    expect(src.liveRunIds).toEqual([]);
  });

  it('stops after SCHED_MAX_DAYS merged days, or after N full days', async () => {
    for (const d of ['2024-03-01', '2024-03-02', '2024-03-03']) queueDay(d, ['x']);
    const byDays = new BackfillScopeSource(REQ, { deps: deps(), maxDays: 2 });
    await runDay(byDays);
    await runDay(byDays);
    expect(await byDays.openNextDay()).toBeNull();
    expect(byDays.end).toBe('trial-stopped');
    expect(db.rows.map((r) => r.id)).toEqual(['row-2024-03-03']);
    // Still claimed until the runner hands it back.
    expect(status('req-1')).toBe('running');

    db.rows = [];
    queueDay('2024-04-01', ['a']); // sparse
    queueDay('2024-04-02', ['a', 'b', 'c']); // full
    queueDay('2024-04-03', ['a']);
    const byFull = new BackfillScopeSource(REQ, {
      deps: deps(),
      stopAfterFullDays: 1,
      fullDayMinFiles: 3,
    });
    expect((await runDay(byFull))?.date).toBe('2024-04-01');
    expect((await runDay(byFull))?.date).toBe('2024-04-02');
    expect(await byFull.openNextDay()).toBeNull();
    expect(byFull.end).toBe('trial-stopped');
  });
});
