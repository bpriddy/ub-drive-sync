/**
 * runBackfill over a scope of several drives (gcp-universal-backend D48,
 * ub-drive-sync#100): one office's drives are walked as one timeline. Each
 * drive keeps its own cursor; the next day is the earliest day with a file
 * past its own drive's cursor; a drive is complete when none of its files is
 * on a later day, and the scope when every drive is.
 *
 * The drives' state functions, discovery, structure and per-file processing
 * are mocked; the day walk in run.ts is the real one.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TraversedFile } from '../../drive/types';
import type { ScopeDrive } from '../../drive/scope';
import type { EntityCtx } from '../../scan/batch-types';
import type { Args } from '../args';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

const m = vi.hoisted(() => ({
  loadEntity: vi.fn(),
  gatherFilesAuto: vi.fn(),
  resolveAccountStructure: vi.fn(),
  processBatch: vi.fn(),
  persistDriveCursor: vi.fn(),
  persistDriveFiles: vi.fn(),
  loadDriveFiles: vi.fn(),
}));

vi.mock('../../prisma', () => ({ prisma: { campaignPiece: { findMany: vi.fn(async () => []) } } }));
vi.mock('../entity', () => ({ loadEntity: m.loadEntity }));
vi.mock('../discovery', () => ({
  gatherFilesAuto: m.gatherFilesAuto,
  gatherFilesRecursive: vi.fn(),
}));
vi.mock('../structure-stage', () => ({ resolveAccountStructure: m.resolveAccountStructure }));
vi.mock('../structure-mode', () => ({ runStructureOnly: vi.fn() }));
vi.mock('../../scan/process-batch', () => ({ processBatch: m.processBatch }));
vi.mock('../../drive/scope', () => ({
  loadDriveFiles: m.loadDriveFiles,
  persistDriveFiles: m.persistDriveFiles,
  persistDriveCursor: m.persistDriveCursor,
}));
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

function file(id: string, day: string): TraversedFile {
  return {
    id,
    name: `${id}.pdf`,
    mimeType: 'application/pdf',
    parents: ['p'],
    path: `Acme / ${id}.pdf`,
    modifiedTime: `${day}T10:00:00.000Z`,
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

/** Each persisted cursor as [drive id, day, completed]. */
const cursors = () =>
  m.persistDriveCursor.mock.calls.map(([, d, ymd, done]) => [(d as ScopeDrive).id, ymd, done]);

const scannedDay = () => {
  const [files, opts] = m.processBatch.mock.calls[0]!;
  return { day: opts.editedAt, ids: (files as TraversedFile[]).map((f) => f.id).sort() };
};

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  filesByFolder = {};
  m.loadDriveFiles.mockResolvedValue(null);
  m.gatherFilesAuto.mockImplementation(async (folderId: string) => filesByFolder[folderId] ?? []);
  m.resolveAccountStructure.mockResolvedValue({
    attributor: {},
    nameDirectory: {},
    familyByCampaignId: new Map(),
    folderPathById: new Map(),
  });
  m.processBatch.mockResolvedValue({ synthesized: [], stage3Failures: 0 });
});

describe('two drives of one office, one timeline', () => {
  it('scans the earliest day across both drives, with every file of that day', async () => {
    const a = drive('a');
    const b = drive('b');
    filesByFolder = {
      'folder-a': [file('a1', '2024-03-02'), file('a2', '2024-03-05')],
      'folder-b': [file('b1', '2024-03-02'), file('b2', '2024-03-03')],
    };
    m.loadEntity.mockResolvedValue(ctxWith([a, b]));

    const result = await runBackfill(ARGS);

    expect(scannedDay()).toEqual({ day: '2024-03-02', ids: ['a1', 'b1'] });
    expect(cursors()).toEqual([
      ['a', '2024-03-02', false],
      ['b', '2024-03-02', false],
    ]);
    expect(result.bootstrapCompleted).toBe(false);
  });

  it('a drive with no later file completes; the scope only when both have', async () => {
    const a = drive('a', { bootstrapCursor: '2024-03-02' });
    const b = drive('b', { bootstrapCursor: '2024-03-02' });
    filesByFolder = {
      'folder-a': [file('a1', '2024-03-02'), file('a2', '2024-03-05')],
      'folder-b': [file('b1', '2024-03-02'), file('b2', '2024-03-03')],
    };
    m.loadEntity.mockResolvedValue(ctxWith([a, b]));

    const result = await runBackfill(ARGS);

    expect(scannedDay()).toEqual({ day: '2024-03-03', ids: ['b2'] });
    expect(cursors()).toEqual([
      ['a', '2024-03-03', false],
      ['b', '2024-03-03', true],
    ]);
    expect(result.bootstrapCompleted).toBe(false);
  });

  it("a drive linked later has its history read, without re-reading the other's days", async () => {
    const a = drive('a', { bootstrapCursor: '2024-03-05' });
    const b = drive('b'); // just linked: no cursor yet
    filesByFolder = {
      'folder-a': [file('a1', '2024-03-02'), file('a2', '2024-03-05')],
      'folder-b': [file('b1', '2024-03-02'), file('b2', '2024-03-06')],
    };
    m.loadEntity.mockResolvedValue(ctxWith([a, b]));

    await runBackfill(ARGS);

    // a1 is on the same day but already behind drive a's cursor.
    expect(scannedDay()).toEqual({ day: '2024-03-02', ids: ['b1'] });
    // Drive a's cursor never moves back.
    expect(cursors()).toEqual([
      ['a', '2024-03-05', true],
      ['b', '2024-03-02', false],
    ]);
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

    expect(m.gatherFilesAuto).toHaveBeenCalledTimes(1);
    expect(m.gatherFilesAuto.mock.calls[0]![0]).toBe('folder-b');
    expect(scannedDay()).toEqual({ day: '2024-03-04', ids: ['b1'] });
    expect(cursors()).toEqual([['b', '2024-03-04', true]]);
    expect(result.bootstrapCompleted).toBe(true);
  });

  it('caches each drive its own file list', async () => {
    filesByFolder = {
      'folder-a': [file('a1', '2024-03-02')],
      'folder-b': [file('b1', '2024-03-03')],
    };
    m.loadEntity.mockResolvedValue(ctxWith([drive('a'), drive('b')]));

    await runBackfill(ARGS);

    expect(
      m.persistDriveFiles.mock.calls.map(([, d, cache]) => [
        (d as ScopeDrive).id,
        (cache as { files: TraversedFile[] }).files.map((f) => f.id),
      ]),
    ).toEqual([
      ['a', ['a1']],
      ['b', ['b1']],
    ]);
  });
});
