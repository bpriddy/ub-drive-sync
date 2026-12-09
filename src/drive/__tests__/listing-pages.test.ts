import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeDriveApi, file, folder, listCalls, resetFakeDrive, type FakeItem } from './fake-drive';
import type { TraversedFile } from '../types';

// The page listings (D54 item H) against the whole-array ones they replace,
// over the same fake Drive as listing.test.ts: the same files, the same
// paths, the same calls, one page at a time.
vi.mock('googleapis', () => ({ google: { drive: () => fakeDriveApi } }));
vi.mock('../../workspace', () => ({ buildBotOAuthClient: async () => ({}) }));
vi.mock('../../config', () => ({
  config: { DRIVE_READ_TIMEOUT_MS: 60_000, DRIVE_MEDIA_TIMEOUT_MS: 300_000 },
}));

const { gatherFilesAuto, gatherFilePagesAuto } = await import('../../backfill/discovery');
const { listSharedDriveFiles } = await import('../client');
const { listSharedDriveFilePages, listSubtreeFilePages } = await import('../listing-pages');
const { listSubtreeFiles } = await import('../subtree');
const { setLogCapture } = await import('../../scan/output');

const DRIVE = 'drive';
const ROOT = 'R';
const LABEL = 'Client A';

/** 2,345 files: 1,600 under the root (some deep), the rest elsewhere in the drive. */
function bigTree(): FakeItem[] {
  const items: FakeItem[] = [
    folder('arch', 'Archive', DRIVE),
    folder(ROOT, LABEL, 'arch'),
    folder('y26', '2026', ROOT),
    folder('launch', 'Launch', 'y26'),
    folder('other', 'Other client', DRIVE),
  ];
  const homes = [ROOT, 'y26', 'launch'];
  for (let i = 0; i < 1600; i++) items.push(file(`in${i}`, `in${i}.pdf`, homes[i % 3]!));
  for (let i = 0; i < 745; i++) items.push(file(`out${i}`, `out${i}.pdf`, 'other'));
  items.push(file('orphan', 'orphan.pdf', 'ghost'));
  return items;
}
const BIG = bigTree();

async function collect(gen: AsyncGenerator<TraversedFile[]>): Promise<TraversedFile[][]> {
  const pages: TraversedFile[][] = [];
  for await (const p of gen) pages.push(p);
  return pages;
}

let clock = Date.now();
let logLines: string[];
beforeEach(() => {
  vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1000));
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  logLines = [];
  setLogCapture(logLines);
});
afterEach(() => {
  setLogCapture(null);
  vi.restoreAllMocks();
});

describe('listSharedDriveFilePages', () => {
  it('yields listSharedDriveFiles page by page, with the same calls', async () => {
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    const whole = await listSharedDriveFiles(DRIVE);
    const wholeCalls = listCalls().map((c) => c.params);
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    const pages = await collect(listSharedDriveFilePages(DRIVE));
    expect(pages.map((p) => p.length)).toEqual([1000, 1000, 346]);
    expect(pages.flat()).toEqual(whole);
    expect(listCalls().map((c) => c.params)).toEqual(wholeCalls);
  });

  it('maxFiles cuts the listing short, as listSharedDriveFiles does', async () => {
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    const whole = await listSharedDriveFiles(DRIVE, { maxFiles: 1500 });
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    const pages = await collect(listSharedDriveFilePages(DRIVE, { maxFiles: 1500 }));
    expect(pages.map((p) => p.length)).toEqual([1000, 500]);
    expect(pages.flat()).toEqual(whole);
    expect(listCalls()).toHaveLength(2);
  });
});

describe('listSubtreeFilePages', () => {
  it('yields listSubtreeFiles page by page: the same files, paths and stats', async () => {
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    const whole = await listSubtreeFiles(ROOT, LABEL, DRIVE);
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    let stats: unknown = null;
    const pages = await collect(
      listSubtreeFilePages(ROOT, LABEL, DRIVE, { onStats: (s) => (stats = s) }),
    );
    expect(pages.flat()).toEqual(whole.files);
    expect(pages.flat()).toHaveLength(1600);
    expect(stats).toEqual(whole.stats);
    // Each yielded page is a cut of one files.list page: none holds more.
    expect(pages.every((p) => p.length <= 1000)).toBe(true);
  });
});

describe('gatherFilePagesAuto', () => {
  const ids = (files: TraversedFile[]) => files.map((f) => f.id).sort();

  it('a shared-drive root: the same files as gatherFilesAuto (oldest first)', async () => {
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    const whole = await gatherFilesAuto(DRIVE, 'Drive', false);
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    const pages = await collect(gatherFilePagesAuto(DRIVE, 'Drive'));
    expect(pages.flat()).toEqual(whole);
  });

  it('a folder inside a shared drive: the same files and paths as gatherFilesAuto', async () => {
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    const whole = await gatherFilesAuto(ROOT, LABEL, false);
    resetFakeDrive({ driveId: DRIVE, items: BIG });
    logLines.length = 0;
    const pages = await collect(gatherFilePagesAuto(ROOT, LABEL));
    expect(pages.flat()).toEqual(whole);
    expect(logLines).toContain(
      '  Parent map (files): in_scope=1600 out_of_scope=745 orphans=1 multi_parent=0 depth_cap=0',
    );
  });

  it('a refused drive listing falls back to the walk, in pages of at most 1000', async () => {
    const refusal = Object.assign(new Error('membership required'), {
      code: 403,
      errors: [{ reason: 'teamDriveMembershipRequired' }],
    });
    resetFakeDrive({ driveId: null, items: BIG });
    const walked = await gatherFilesAuto(ROOT, LABEL, false);
    resetFakeDrive({ driveId: DRIVE, items: BIG, refuseDriveListing: refusal });
    const pages = await collect(gatherFilePagesAuto(ROOT, LABEL));
    expect(pages.map((p) => p.length)).toEqual([1000, 600]);
    // Walk order, not createdTime order: the same files, each with its path.
    expect(ids(pages.flat())).toEqual(ids(walked));
    const pathOf = new Map(walked.map((f) => [f.id, f.path]));
    expect(pages.flat().every((f) => pathOf.get(f.id) === f.path)).toBe(true);
  });

  it('a My Drive folder is walked in pages', async () => {
    resetFakeDrive({ driveId: null, items: BIG });
    const walked = await gatherFilesAuto(ROOT, LABEL, false);
    resetFakeDrive({ driveId: null, items: BIG });
    const pages = await collect(gatherFilePagesAuto(ROOT, LABEL));
    expect(ids(pages.flat())).toEqual(ids(walked));
  });

  it('a non-refusal error propagates, with no fallback', async () => {
    const err = Object.assign(new Error('bad request'), { code: 400 });
    resetFakeDrive({ driveId: DRIVE, items: BIG, refuseFileListing: err });
    await expect(collect(gatherFilePagesAuto(ROOT, LABEL))).rejects.toBe(err);
  });
});
