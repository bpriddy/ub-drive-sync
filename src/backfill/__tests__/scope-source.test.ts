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
}));

const m = vi.hoisted(() => ({
  loadEntity: vi.fn(),
  openDayBatch: vi.fn(),
  persistDriveCursor: vi.fn(),
  /** The outcome each merge returns, by day. */
  stage3Failures: new Map<string, number>(),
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

let rows: {
  created: Array<{ day: string; id: string }>;
  completed: Array<{ id: string; day: string | null; filesProcessed: number }>;
  retried: string[];
  failed: string[];
};

function deps(): Partial<ScopeSourceDeps> {
  return {
    createDayRun: async (_req, day) => {
      const id = `run-${day}`;
      rows.created.push({ day, id });
      return id;
    },
    completeDayRun: async (id, r) => {
      rows.completed.push({ id, day: r.day, filesProcessed: r.filesProcessed });
    },
    noteDayRetry: async (id) => {
      rows.retried.push(id);
    },
    failDayRun: async (id) => {
      rows.failed.push(id);
    },
    printScanOutcome: async () => undefined,
  };
}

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
  loads = 0;
  m.reads = [];
  m.merges = [];
  m.stage3Failures = new Map();
  rows = { created: [], completed: [], retried: [], failed: [] };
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
      '2024-03-02@req-1:status after 0 merge(s)',
      '2024-03-05@run-2024-03-05:status after 1 merge(s)',
    ]);
    // The request's row records the first day; the second gets its own row.
    expect(first?.runId).toBe('req-1');
    expect(rows.created).toEqual([{ day: '2024-03-05', id: 'run-2024-03-05' }]);
    expect(rows.completed).toEqual([
      { id: 'req-1', day: '2024-03-02', filesProcessed: 2 },
      { id: 'run-2024-03-05', day: '2024-03-05', filesProcessed: 1 },
    ]);
    // Drained as merged: the last drain completes the drive.
    expect(db.rows).toEqual([]);
    expect(db.drives.get('a')?.['bootstrapCompletedAt']).toBeInstanceOf(Date);
    expect(src.end).toBe('done');
    expect(src.liveRunId).toBeNull();
  });

  it('a scope with nothing queued completes the request row with no day', async () => {
    db.drives.set('a', { bootstrapCursor: new Date('2024-03-01T00:00:00Z') });
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    expect(await src.openNextDay()).toBeNull();
    expect(rows.completed).toEqual([{ id: 'req-1', day: null, filesProcessed: 0 }]);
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
    expect(rows.retried).toEqual(['req-1']);
    expect(src.liveRunId).toBe('req-1');

    // The day was not drained: the retry opens it again, on the same row.
    const again = await src.openNextDay();
    expect(again?.date).toBe('2024-03-02');
    expect(again?.runId).toBe('req-1');
    await again!.readFile(0);
    const err2 = await again!.merge().catch((e: unknown) => e);
    expect(await src.onDayFailed(again!, err2)).toBe('stop');
    expect(rows.failed).toEqual(['req-1']);
    expect(src.end).toBe('failed');
    expect(src.liveRunId).toBeNull();
    expect(rows.created).toEqual([]);
    // Its queue is intact.
    expect(db.rows.map((r) => r.id).sort()).toEqual(['row-2024-03-02', 'row-2024-03-05']);
  });

  it('a retry that then succeeds carries on to the next day', async () => {
    queueDay('2024-03-02', ['a']);
    queueDay('2024-03-05', ['b']);
    m.stage3Failures.set('2024-03-02', 1);
    const src = new BackfillScopeSource(REQ, { deps: deps() });
    const day = await src.openNextDay();
    await day!.readFile(0);
    await src.onDayFailed(day!, await day!.merge().catch((e: unknown) => e));
    m.stage3Failures.clear();
    expect((await runDay(src))?.date).toBe('2024-03-02');
    expect((await runDay(src))?.date).toBe('2024-03-05');
    expect(rows.completed.map((r) => r.id)).toEqual(['req-1', 'run-2024-03-05']);
  });

  it('stops after SCHED_MAX_DAYS merged days, or after N full days', async () => {
    for (const d of ['2024-03-01', '2024-03-02', '2024-03-03']) queueDay(d, ['x']);
    const byDays = new BackfillScopeSource(REQ, { deps: deps(), maxDays: 2 });
    await runDay(byDays);
    await runDay(byDays);
    expect(await byDays.openNextDay()).toBeNull();
    expect(byDays.end).toBe('trial-stopped');
    expect(db.rows.map((r) => r.id)).toEqual(['row-2024-03-03']);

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
