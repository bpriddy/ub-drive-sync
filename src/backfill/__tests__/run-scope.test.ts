/**
 * runBackfill over a scope of several drives (gcp-universal-backend D48,
 * ub-drive-sync#100), on the backfill queue (D53, ub-drive-sync#111): one
 * office's drives are one timeline. Each drive is listed once and its days
 * before the line are queued; every run takes the oldest queued day across
 * the drives, with all of its files, and drains it. A drive is complete when
 * it has no rows left, and the scope when every drive is.
 *
 * Discovery, structure and per-file processing are mocked. The queue
 * (queue.ts) and the day walk (run.ts) are the real ones, over an in-memory
 * stand-in for the two tables they touch.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraversedFile } from '../../drive/types';
import type { ScopeDrive } from '../../drive/scope';
import type { EntityCtx } from '../../scan/batch-types';
import type { Args } from '../args';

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
  nextId: 0,
  mergedRun: null as null | { id: string; status: string; logSummary: string },
  completedRuns: [] as string[],
}));

const m = vi.hoisted(() => ({
  loadEntity: vi.fn(),
  gatherFilesAuto: vi.fn(),
  resolveAccountStructure: vi.fn(),
  processBatch: vi.fn(),
  persistDriveCursor: vi.fn(),
  driveStartTime: vi.fn(),
}));

vi.mock('../../prisma', () => {
  const inDrives = (where: { accountDriveId?: { in: string[] } | string }) => (r: Row) =>
    typeof where.accountDriveId === 'string'
      ? r.accountDriveId === where.accountDriveId
      : (where.accountDriveId?.in ?? []).includes(r.accountDriveId);
  const table = {
    findMany: async (q: {
      where: { accountDriveId?: { in: string[] }; day?: Date; id?: { in: string[] } };
      distinct?: string[];
    }) => {
      if (q.where.id) return db.rows.filter((r) => q.where.id!.in.includes(r.id));
      let rows = db.rows.filter(inDrives(q.where));
      if (q.where.day) rows = rows.filter((r) => r.day.getTime() === q.where.day!.getTime());
      rows.sort((a, b) => a.accountDriveId.localeCompare(b.accountDriveId) || a.part - b.part);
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
    findFirst: async (q: { where: { accountDriveId: { in: string[] } | string } }) =>
      db.rows.filter(inDrives(q.where)).sort((a, b) => a.day.getTime() - b.day.getTime())[0] ??
      null,
    aggregate: async (q: { where: { accountDriveId: { in: string[] } } }) => {
      const days = db.rows.filter(inDrives(q.where)).map((r) => r.day.getTime());
      return {
        _min: { day: days.length ? new Date(Math.min(...days)) : null },
        _max: { day: days.length ? new Date(Math.max(...days)) : null },
      };
    },
    count: async (q: { where: { accountDriveId: string } }) =>
      db.rows.filter(inDrives(q.where)).length,
    createMany: async (q: { data: Array<Omit<Row, 'id'>> }) => {
      for (const r of q.data) db.rows.push({ ...r, id: `row-${db.nextId++}` });
    },
    deleteMany: async (q: {
      where: { id?: { in: string[] }; accountDriveId?: string; accountDrive?: unknown };
    }) => {
      const before = db.rows.length;
      if (q.where.id) db.rows = db.rows.filter((r) => !q.where.id!.in.includes(r.id));
      // discardPartialQueue: only while the drive has no line.
      else if (!db.drives.get(q.where.accountDriveId!)?.['backfillLine']) {
        db.rows = db.rows.filter((r) => r.accountDriveId !== q.where.accountDriveId);
      }
      return { count: before - db.rows.length };
    },
  };
  const driveLine = async (q: { where: { id: string } }) => ({
    backfillLine: (db.drives.get(q.where.id)?.['backfillLine'] as Date | undefined) ?? null,
  });
  const client = {
    campaignPiece: { findMany: async () => [] },
    // A day the scheduler merged but never drained (D54), when a test sets one.
    driveSyncRun: {
      findFirst: async () => db.mergedRun,
      update: async () => ({}),
      updateMany: async () => {
        db.completedRuns.push(db.mergedRun!.id);
        return { count: 1 };
      },
    },
    accountDriveBackfillFileList: table,
    accountDrive: {
      findUnique: driveLine,
      findUniqueOrThrow: driveLine,
      update: async (q: { where: { id: string }; data: Record<string, unknown> }) => {
        db.drives.set(q.where.id, { ...(db.drives.get(q.where.id) ?? {}), ...q.data });
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(client),
  };
  return { prisma: client };
});
vi.mock('../entity', () => ({ loadEntity: m.loadEntity }));
vi.mock('../discovery', () => ({
  gatherFilesAuto: m.gatherFilesAuto,
  gatherFilesRecursive: vi.fn(),
  // The queue's listing (D54 H): the same files, as one page.
  gatherFilePagesAuto: async function* (folderId: string, label: string) {
    yield await m.gatherFilesAuto(folderId, label, false);
  },
}));
vi.mock('../../drive/client', () => ({ driveStartTime: m.driveStartTime }));
vi.mock('../structure-stage', () => ({ resolveAccountStructure: m.resolveAccountStructure }));
vi.mock('../structure-mode', () => ({ runStructureOnly: vi.fn() }));
vi.mock('../../scan/process-batch', () => ({ processBatch: m.processBatch }));
vi.mock('../../drive/scope', () => ({ persistDriveCursor: m.persistDriveCursor }));
vi.mock('../../scan/timing', () => ({
  resetPhaseTimer: vi.fn(),
  printPhaseSummary: vi.fn(),
  timed: <T>(_phase: string, fn: () => Promise<T>): Promise<T> => fn(),
}));
vi.mock('../../scan/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../scan/output')>()),
  log: vi.fn(),
}));

import { runBackfill } from '../run';

const TODAY = new Date().toISOString().slice(0, 10);

function file(id: string, day: string): TraversedFile {
  return {
    id,
    name: `${id}.pdf`,
    mimeType: 'application/pdf',
    parents: ['p'],
    path: `Acme / ${id}.pdf`,
    // Today's file at midnight, so it is never later than the listing
    // whatever time the suite runs.
    modifiedTime: `${day}T${day === TODAY ? '00' : '10'}:00:00.000Z`,
    modifiedByEmail: null,
    createdTime: '2020-01-01T10:00:00.000Z',
    size: 1,
    isFolder: false,
  };
}

function drive(id: string, over: Partial<ScopeDrive> = {}): ScopeDrive {
  return {
    id,
    folderId: `folder-${id}`,
    name: `Drive ${id}`,
    bootstrapCursor: null,
    bootstrapCompletedAt: null,
    backfillLine: null,
    forwardCursorAt: null,
    structureClassification: null,
    ...over,
  };
}

/** Files by drive folder: what discovery returns for each. */
let filesByFolder: Record<string, TraversedFile[]>;

function ctxWith(drives: ScopeDrive[]): EntityCtx {
  return {
    type: 'account',
    id: 'acc-1',
    name: 'Acme',
    folderId: drives[0]!.folderId,
    accountId: 'acc-1',
    accountFolderId: drives[0]!.folderId,
    officeId: 'office-lon',
    scope: { accountId: 'acc-1', officeId: 'office-lon', officeName: 'London', drives },
    accountState: {} as EntityCtx['accountState'],
    accountName: 'Acme',
    campaignName: null,
    campaignState: null,
    statusMarkdown: null,
    statusSensitiveMarkdown: null,
    driveBootstrapCursor: drives[0]!.bootstrapCursor,
    driveStructureClassification: null,
    reviewerEmail: null,
    reviewerStaffId: null,
  };
}

const ARGS: Args = {
  accountId: 'acc-1',
  officeId: 'office-lon',
  newestFirst: false,
  outputPath: null,
  structureOnly: false,
  dryrun: false,
};

/** The day each run scanned, with its file ids. */
const scanned = () =>
  m.processBatch.mock.calls.map(([files, opts]) => ({
    day: opts.editedAt as string,
    ids: (files as TraversedFile[]).map((f) => f.id).sort(),
  }));

/** Queued days per drive. */
const queued = (driveId: string) =>
  db.rows
    .filter((r) => r.accountDriveId === driveId)
    .map((r) => r.day.toISOString().slice(0, 10))
    .sort();

const driveState = (id: string) => {
  const d = db.drives.get(id) ?? {};
  return {
    cursor: d['bootstrapCursor'] ? (d['bootstrapCursor'] as Date).toISOString().slice(0, 10) : null,
    done: d['bootstrapCompletedAt'] instanceof Date,
    line: d['backfillLine'] ? (d['backfillLine'] as Date).toISOString().slice(0, 10) : null,
  };
};

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  db.rows = [];
  db.drives = new Map();
  db.nextId = 0;
  db.mergedRun = null;
  db.completedRuns = [];
  filesByFolder = {};
  m.gatherFilesAuto.mockImplementation(async (folderId: string) => filesByFolder[folderId] ?? []);
  m.driveStartTime.mockResolvedValue('2015-01-01T00:00:00.000Z');
  m.resolveAccountStructure.mockResolvedValue({
    attributor: {},
    nameDirectory: {},
    familyByCampaignId: new Map(),
    folderPathById: new Map(),
  });
  m.processBatch.mockResolvedValue({ synthesized: [], stage3Failures: 0 });
});

describe('two drives of one office, one timeline, on the queue', () => {
  it('lists each drive once, queues its days before the line, and scans the oldest day across both', async () => {
    const a = drive('a');
    const b = drive('b');
    filesByFolder = {
      'folder-a': [file('a1', '2024-03-02'), file('a2', '2024-03-05'), file('a3', TODAY)],
      'folder-b': [file('b1', '2024-03-02'), file('b2', '2024-03-03')],
    };
    m.loadEntity.mockResolvedValue(ctxWith([a, b]));

    const result = await runBackfill(ARGS);

    // Today's file is forward sync's: the line is today.
    expect(driveState('a').line).toBe(TODAY);
    expect(driveState('b').line).toBe(TODAY);
    expect(scanned()).toEqual([{ day: '2024-03-02', ids: ['a1', 'b1'] }]);
    // The scanned day is drained; the rest stay queued.
    expect(queued('a')).toEqual(['2024-03-05']);
    expect(queued('b')).toEqual(['2024-03-03']);
    expect(driveState('a')).toMatchObject({ cursor: '2024-03-02', done: false });
    expect(result).toMatchObject({ day: '2024-03-02', bootstrapCompleted: false });
  });

  it('drains run by run: a drive with no rows left completes, the scope when both have', async () => {
    const a = drive('a');
    const b = drive('b');
    filesByFolder = {
      'folder-a': [file('a1', '2024-03-02'), file('a2', '2024-03-05')],
      'folder-b': [file('b1', '2024-03-03')],
    };
    m.loadEntity.mockResolvedValue(ctxWith([a, b]));

    await runBackfill(ARGS); // 03-02
    const second = await runBackfill(ARGS); // 03-03: b's last day
    expect(driveState('b').done).toBe(true);
    expect(driveState('a').done).toBe(false);
    expect(second.bootstrapCompleted).toBe(false);

    const third = await runBackfill(ARGS); // 03-05: a's last day
    expect(scanned().map((s) => s.day)).toEqual(['2024-03-02', '2024-03-03', '2024-03-05']);
    expect(driveState('a')).toMatchObject({ cursor: '2024-03-05', done: true });
    expect(third.bootstrapCompleted).toBe(true);
    // Listed once each, on the first run only.
    expect(m.gatherFilesAuto).toHaveBeenCalledTimes(2);
  });

  it('a drive linked later is listed and queued while the other keeps draining', async () => {
    const a = drive('a', { bootstrapCursor: '2024-03-02', backfillLine: '2026-01-01' });
    db.rows.push({
      id: 'old',
      accountDriveId: 'a',
      day: new Date('2024-03-05T00:00:00Z'),
      part: 0,
      files: [file('a2', '2024-03-05')],
    });
    const b = drive('b'); // just linked
    filesByFolder = { 'folder-b': [file('b1', '2024-03-01'), file('b2', '2024-03-06')] };
    m.loadEntity.mockResolvedValue(ctxWith([a, b]));

    await runBackfill(ARGS);

    expect(m.gatherFilesAuto.mock.calls.map((c) => c[0])).toEqual(['folder-b']);
    // b's history is read from its oldest day, before a's queued day.
    expect(scanned()).toEqual([{ day: '2024-03-01', ids: ['b1'] }]);
    // a's cursor never moves back.
    expect(driveState('a').cursor).toBe('2024-03-02');
  });

  it('a drive with a line and no rows left is complete without being listed again', async () => {
    const a = drive('a', { bootstrapCursor: '2024-03-05', backfillLine: '2026-01-01' });
    m.loadEntity.mockResolvedValue(ctxWith([a]));

    const result = await runBackfill(ARGS);

    expect(m.gatherFilesAuto).not.toHaveBeenCalled();
    expect(m.processBatch).not.toHaveBeenCalled();
    expect(m.persistDriveCursor).toHaveBeenCalledWith('acc-1', a, '2024-03-05', true);
    expect(result.bootstrapCompleted).toBe(true);
  });

  it('a drive whose backfill is done is left to forward sync', async () => {
    const a = drive('a', {
      bootstrapCursor: '2024-03-05',
      bootstrapCompletedAt: new Date('2024-03-06T00:00:00Z'),
    });
    const b = drive('b');
    filesByFolder = {
      'folder-a': [file('a1', '2024-03-02'), file('a3', '2024-03-09')],
      'folder-b': [file('b1', '2024-03-04')],
    };
    m.loadEntity.mockResolvedValue(ctxWith([a, b]));

    const result = await runBackfill(ARGS);

    expect(m.gatherFilesAuto.mock.calls.map((c) => c[0])).toEqual(['folder-b']);
    expect(scanned()).toEqual([{ day: '2024-03-04', ids: ['b1'] }]);
    expect(driveState('b').done).toBe(true);
    expect(result.bootstrapCompleted).toBe(true);
  });

  it('a failed day stays queued for the retry', async () => {
    filesByFolder = { 'folder-a': [file('a1', '2024-03-02'), file('a2', '2024-03-03')] };
    m.loadEntity.mockResolvedValue(ctxWith([drive('a')]));
    m.processBatch.mockResolvedValue({ synthesized: [], stage3Failures: 1 });

    await expect(runBackfill(ARGS)).rejects.toThrow(/day NOT committed/);

    expect(queued('a')).toEqual(['2024-03-02', '2024-03-03']);
    expect(driveState('a').cursor).toBeNull();
  });

  it('a partial queue (rows, no line) is discarded and the drive listed again (D54 H)', async () => {
    db.rows.push({
      id: 'partial',
      accountDriveId: 'a',
      day: new Date('2024-03-01T00:00:00Z'),
      part: 0,
      files: [file('stale', '2024-03-01')],
    });
    filesByFolder = { 'folder-a': [file('a1', '2024-03-02'), file('a2', '2024-03-03')] };
    m.loadEntity.mockResolvedValue(ctxWith([drive('a')]));

    await runBackfill(ARGS);

    expect(m.gatherFilesAuto.mock.calls.map((c) => c[0])).toEqual(['folder-a']);
    expect(scanned()).toEqual([{ day: '2024-03-02', ids: ['a1'] }]);
    expect(queued('a')).toEqual(['2024-03-03']);
    expect(driveState('a').line).toBe(TODAY);
  });

  it('a day the scheduler merged but never drained is only drained (D54 marker)', async () => {
    const a = drive('a', { backfillLine: '2026-01-01' });
    db.rows.push(
      {
        id: 'merged-row',
        accountDriveId: 'a',
        day: new Date('2024-03-02T00:00:00Z'),
        part: 0,
        files: [file('a1', '2024-03-02')],
      },
      {
        id: 'later-row', // queued for the date after the merge (a drive linked later)
        accountDriveId: 'a',
        day: new Date('2024-03-02T00:00:00Z'),
        part: 1,
        files: [file('a9', '2024-03-02')],
      },
    );
    db.mergedRun = {
      id: 'old-day-run',
      status: 'failed',
      logSummary: '[merged] 2024-03-02 rows=merged-row\nthe drain failed',
    };
    m.loadEntity.mockResolvedValue(ctxWith([a]));

    const result = await runBackfill(ARGS);

    expect(m.processBatch).not.toHaveBeenCalled();
    expect(db.rows.map((r) => r.id)).toEqual(['later-row']);
    expect(db.completedRuns).toEqual(['old-day-run']);
    expect(result).toMatchObject({ day: '2024-03-02', scansProcessed: 1 });
  });

  it('a dryrun writes no queue and walks the drive in memory', async () => {
    filesByFolder = { 'folder-a': [file('a1', '2024-03-02')] };
    m.loadEntity.mockResolvedValue(ctxWith([drive('a')]));

    await runBackfill({ ...ARGS, dryrun: true });

    expect(db.rows).toEqual([]);
    expect(scanned()).toEqual([{ day: '2024-03-02', ids: ['a1'] }]);
    expect(m.persistDriveCursor).not.toHaveBeenCalled();
  });
});
