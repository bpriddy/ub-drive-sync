/**
 * openDayBatch (D54, ub-drive-sync#115): a day's reads and its merge,
 * scheduled separately, compute what processBatch computes. Reads are started
 * in a shuffled order and finish in another; the outcome, the scan log and the
 * order of every accept-chain write must match a serial processBatch exactly.
 * I/O is mocked at the module boundary; the batch machinery is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// config.ts validates env at import; the scan core pulls it in transitively.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

const m = vi.hoisted(() => ({
  events: [] as string[],
  extractText: vi.fn(),
  interpretFile: vi.fn(),
  queryRaw: vi.fn(),
  snapshotCreate: vi.fn(),
  restrictedFindMany: vi.fn(),
  restrictedUpdateMany: vi.fn(),
  restrictedCreate: vi.fn(),
  extractIdeaCandidates: vi.fn(),
  mergeIdeaCandidates: vi.fn(),
  interpretAssetFolder: vi.fn(),
  runDistillation: vi.fn(),
  persistTarget: vi.fn(),
  proposeTarget: vi.fn(),
  llmComplete: vi.fn(),
}));

vi.mock('../../prisma', () => ({
  prisma: {
    driveFileSnapshot: { create: m.snapshotCreate },
    $queryRaw: m.queryRaw,
    driveRestrictedFile: {
      findMany: m.restrictedFindMany,
      findUnique: vi.fn().mockResolvedValue(null),
      create: m.restrictedCreate,
      update: vi.fn().mockResolvedValue({}),
      updateMany: m.restrictedUpdateMany,
    },
    campaign: { findMany: vi.fn().mockResolvedValue([]), findUnique: vi.fn() },
    campaignPiece: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../drive/extract', async (importActual) => ({
  ...(await importActual<typeof import('../../drive/extract')>()),
  extractText: m.extractText,
}));
vi.mock('../../drive/interpret', async (importActual) => ({
  ...(await importActual<typeof import('../../drive/interpret')>()),
  interpretFile: m.interpretFile,
}));
vi.mock('../../drive/idea-scan', async (importActual) => ({
  ...(await importActual<typeof import('../../drive/idea-scan')>()),
  extractIdeaCandidates: m.extractIdeaCandidates,
  mergeIdeaCandidates: m.mergeIdeaCandidates,
}));
vi.mock('../../drive/asset-folder', () => ({ interpretAssetFolder: m.interpretAssetFolder }));
vi.mock('../../ai', async (importActual) => ({
  ...(await importActual<typeof import('../../ai')>()),
  defaultLlm: { complete: m.llmComplete },
  DEFAULT_GEMINI_MODEL: 'gemini-test',
}));
vi.mock('../persist', () => ({
  runDistillation: m.runDistillation,
  persistTarget: m.persistTarget,
}));
vi.mock('../propose', () => ({
  proposeTarget: m.proposeTarget,
  loadPendingNoteTexts: vi.fn().mockResolvedValue([]),
}));
// The scan log joins the event stream, so the accept chain's order is checked
// line by line together with its writes.
vi.mock('../output', async (importActual) => ({
  ...(await importActual<typeof import('../output')>()),
  log: (line = '') => void m.events.push(`log ${line}`),
}));

import { config } from '../../config';
import { openDayBatch, processBatch, type ProcessBatchOptions } from '../process-batch';
import { binaryContentHash, contentZone } from '../content-gate';
import type { BatchOutcome, EntityCtx } from '../batch-types';
import type { EntityAttribution } from '../../drive/structure';
import type { TraversedFile } from '../../drive/types';

const MIME = {
  doc: 'application/vnd.google-apps.document',
  slides: 'application/vnd.google-apps.presentation',
  sheet: 'application/vnd.google-apps.spreadsheet',
  shortcut: 'application/vnd.google-apps.shortcut',
  folder: 'application/vnd.google-apps.folder',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const ACCOUNT_ZONE: EntityAttribution = {
  ownerType: 'account',
  campaignFolderId: null,
  campaignName: null,
  matchedCampaignId: null,
  campaignStatus: null,
  pieceId: null,
  pieceName: null,
  pieceFolderId: null,
};

const CAMPAIGN_ZONE: EntityAttribution = {
  ownerType: 'campaign',
  campaignFolderId: 'folder-q3',
  campaignName: 'Q3 Launch',
  matchedCampaignId: 'camp-q3',
  campaignStatus: 'existing',
  pieceId: null,
  pieceName: null,
  pieceFolderId: null,
};

function file(id: string, mimeType: string, parent: string, over: Partial<TraversedFile> = {}) {
  return {
    id,
    name: id,
    mimeType,
    parents: [parent],
    path: `Acme / ${parent} / ${id}`,
    modifiedTime: '2026-09-20T10:00:00.000Z',
    modifiedByEmail: 'editor@example.com',
    createdTime: null,
    size: 4096,
    isFolder: false,
    md5Checksum: `md5-${id}`,
    ...over,
  } satisfies TraversedFile;
}

const RUN = '8d0c4a52-3f6e-4b7a-9c1d-2e5f60718293';

function opts(over: Partial<ProcessBatchOptions> = {}): ProcessBatchOptions {
  return {
    ctx: {
      type: 'account',
      id: 'acct-1',
      name: 'Acme',
      folderId: 'folder-root',
      accountId: 'acct-1',
      // The ideas tier runs: its ordered merge is part of the accept chain.
      accountFolderId: 'folder-root',
      accountState: {},
      accountName: 'Acme',
      campaignName: null,
      campaignState: null,
      statusMarkdown: null,
      statusSensitiveMarkdown: null,
      officeId: null,
      scope: { accountId: 'acct-1', officeId: null, officeName: null, drives: [] },
    } as unknown as EntityCtx,
    attributor: (parent) => (parent === 'folder-q3' ? CAMPAIGN_ZONE : ACCOUNT_ZONE),
    nameDirectory: null,
    folderPathById: null,
    piecesById: null,
    familyByCampaignId: null,
    application: 'apply',
    editedAt: '2026-09-24',
    concurrency: 1,
    driveSyncRunId: RUN,
    ...over,
  };
}

// One file per outcome the accept chain treats differently.
const BACKFILL_DAY: TraversedFile[] = [
  file('brief.pdf', MIME.pdf, 'folder-q3'),
  file('pitch', MIME.slides, 'folder-misc'),
  file('Brand-Bold.ttf', 'font/ttf', 'folder-fonts'),
  file('locked.docx', MIME.docx, 'folder-q3'),
  file('rescued', MIME.doc, 'folder-misc'),
  file('broken.pptx', MIME.pptx, 'folder-misc'),
  file('blank', MIME.doc, 'folder-q3'),
  file('budget', MIME.sheet, 'folder-q3'),
];

// Forward: propose mode behind the unchanged-content gate.
const FORWARD_DAY: TraversedFile[] = [
  file('same.pdf', MIME.pdf, 'folder-misc'),
  file('notes', MIME.doc, 'folder-q3'),
  file('old.pdf', MIME.pdf, 'folder-q3', { trashed: true }),
  file('deck', MIME.slides, 'folder-q3'),
  file('Logo.png', 'image/png', 'folder-fonts'),
  file('changed.pdf', MIME.pdf, 'folder-misc'),
];

/** Per-file read gates: a read finishes only when its file is released. */
let gates: Map<string, () => void> | null = null;
const waiting = new Map<string, Promise<void>>();

function readResult(f: TraversedFile) {
  if (f.id.startsWith('locked')) throw Object.assign(new Error('forbidden'), { code: 403 });
  if (f.id.startsWith('broken')) throw new Error('parser exploded');
  if (f.id === 'blank') return { kind: 'skip', reason: 'empty' };
  if (f.mimeType.startsWith('font/') || f.mimeType.startsWith('image/')) {
    return { kind: 'skip', reason: 'unsupported_mime', detail: f.mimeType };
  }
  return { kind: 'ok', text: `text of ${f.id}`, contentHash: `h-${f.id}`, extractor: 'text' };
}

function interpretResult(f: TraversedFile) {
  return {
    account: [{ text: `${f.id} says the brand moved`, reasoning: 'stated', confidence: 0.9 }],
    campaign: [{ text: `${f.id} sets the launch`, reasoning: 'stated', confidence: 0.8 }],
    deckType: f.mimeType === MIME.slides ? 'pitch' : 'other',
    truncated: false,
    driver: 'mock',
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  m.events.length = 0;
  gates = null;
  waiting.clear();
  // synthesisMs is the only clock reading in the outcome.
  vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
  m.extractText.mockImplementation(async (f: TraversedFile) => {
    const gate = gates ? waiting.get(f.id) : undefined;
    if (gate) await gate;
    return readResult(f);
  });
  m.interpretFile.mockImplementation(async ({ file: f }: { file: TraversedFile }) =>
    interpretResult(f),
  );
  m.queryRaw.mockResolvedValue([]);
  m.snapshotCreate.mockImplementation(async ({ data }: { data: { fileId: string } }) => {
    m.events.push(`snapshot ${data.fileId}`);
    return {};
  });
  m.restrictedFindMany.mockResolvedValue([{ fileId: 'rescued' }]);
  m.restrictedUpdateMany.mockImplementation(async ({ where }: { where: { fileId: string } }) => {
    m.events.push(`resolve ${where.fileId}`);
    return { count: 1 };
  });
  m.restrictedCreate.mockImplementation(async ({ data }: { data: { fileId: string } }) => {
    m.events.push(`restricted ${data.fileId}`);
    return {};
  });
  m.extractIdeaCandidates.mockImplementation(async (_ctx: unknown, a: { file: TraversedFile }) => [
    { name: `idea from ${a.file.id}` },
  ]);
  m.mergeIdeaCandidates.mockImplementation(
    async (
      ctx: { stats: { deckFiles: number; ideasCreated: number } },
      a: { file: TraversedFile },
    ) => {
      m.events.push(`idea-merge ${a.file.id}`);
      ctx.stats.deckFiles++;
      ctx.stats.ideasCreated++;
    },
  );
  m.interpretAssetFolder.mockImplementation(async ({ folderPath }: { folderPath: string }) => ({
    observations: [{ text: `${folderPath} holds brand assets`, reasoning: 'names', confidence: 1 }],
    driver: 'mock',
  }));
  m.runDistillation.mockResolvedValue({ field_changes: [], notes: [], driver: 'mock' });
  m.persistTarget.mockImplementation(async ({ target }: { target: { entityName: string } }) => {
    m.events.push(`persist ${target.entityName}`);
  });
  m.proposeTarget.mockImplementation(async ({ entityName }: { entityName: string }) => {
    m.events.push(`propose ${entityName}`);
    return { fieldProposals: 0, noteItems: 0, duplicatesSkipped: 0, noteDuplicatesSkipped: 0 };
  });
  m.llmComplete.mockResolvedValue({ text: '', driver: 'mock', model: 'gemini-test' });
});

afterEach(() => {
  // Only the clock: restoreAllMocks would also strip the module mocks' values.
  vi.mocked(Date.now).mockRestore();
  (config as { SKIP_UNCHANGED_CONTENT: 'off' | 'on' }).SKIP_UNCHANGED_CONTENT = 'off';
});

/** Let every pending promise chain run. */
const settle = () => new Promise<void>((r) => setImmediate(r));

/** Gate each file's read so the test decides when it finishes. */
function holdReads(batch: TraversedFile[]): void {
  const release = new Map<string, () => void>();
  for (const f of batch) {
    waiting.set(f.id, new Promise<void>((r) => release.set(f.id, r)));
  }
  gates = release;
}

async function serialRun(
  batch: TraversedFile[],
  o: ProcessBatchOptions,
): Promise<{ outcome: BatchOutcome; events: string[] }> {
  const outcome = await processBatch(batch, o);
  return { outcome, events: [...m.events] };
}

/**
 * The same day through openDayBatch: reads started in `startOrder`, finished
 * in `finishOrder`. Checks on the way that a read resolves without waiting for
 * earlier files, and that nothing past the chain's next index is applied.
 */
async function scheduledRun(
  batch: TraversedFile[],
  o: ProcessBatchOptions,
  startOrder: number[],
  finishOrder: number[],
): Promise<{ outcome: BatchOutcome; events: string[] }> {
  const { concurrency: _unused, ...dayOpts } = o;
  holdReads(batch);
  const day = await openDayBatch(batch, dayOpts);
  expect(day.size).toBe(batch.length);

  const done = new Set<number>();
  const reads = startOrder.map((i) => day.readFile(i).then(() => void done.add(i)));
  await settle();

  for (const i of finishOrder) {
    gates!.get(batch[i]!.id)!();
    await settle();
    expect(done.has(i)).toBe(true);
    // The chain applied exactly the files whose earlier files are all read.
    let applied = 0;
    while (applied < batch.length && done.has(applied)) applied++;
    const snapshots = m.events.filter((e) => e.startsWith('snapshot ')).length;
    expect(snapshots).toBe(applied);
  }
  await Promise.all(reads);
  const outcome = await day.merge();
  return { outcome, events: [...m.events] };
}

describe('openDayBatch computes what processBatch computes', () => {
  it('backfill (apply): shuffled, uneven reads give the same outcome and accept order', async () => {
    const serial = await serialRun(BACKFILL_DAY, opts());
    m.events.length = 0;
    const scheduled = await scheduledRun(
      BACKFILL_DAY,
      opts(),
      [5, 2, 7, 0, 3, 6, 1, 4],
      [7, 3, 1, 6, 0, 5, 4, 2],
    );

    expect(scheduled.outcome).toEqual(serial.outcome);
    expect(scheduled.events).toEqual(serial.events);
    // The fixture exercises every branch of the chain it claims to.
    expect(serial.events).toEqual(
      expect.arrayContaining([
        'idea-merge pitch',
        'restricted locked.docx',
        'resolve rescued',
        'persist Acme',
        'persist Q3 Launch',
      ]),
    );
    expect(serial.outcome).toMatchObject({
      filesAttempted: 8,
      filesExtracted: 4,
      filesSkipped: 2,
      filesErrored: 1,
    });
  });

  it('forward (propose, gated): the same, with the gate skipping before the read', async () => {
    (config as { SKIP_UNCHANGED_CONTENT: 'off' | 'on' }).SKIP_UNCHANGED_CONTENT = 'on';
    const same = FORWARD_DAY[0]!;
    m.queryRaw.mockResolvedValue([
      { fileId: same.id, contentHash: binaryContentHash(same, contentZone(ACCOUNT_ZONE), true) },
    ]);
    const forward = opts({
      application: 'propose',
      unchangedGate: { notAfter: new Date('2026-09-24T00:00:00Z') },
    });

    const serial = await serialRun(FORWARD_DAY, forward);
    m.events.length = 0;
    const scheduled = await scheduledRun(
      FORWARD_DAY,
      forward,
      [3, 5, 0, 4, 1, 2],
      [5, 1, 3, 2, 4, 0],
    );

    expect(scheduled.outcome).toEqual(serial.outcome);
    expect(scheduled.events).toEqual(serial.events);
    expect(serial.events).toEqual(expect.arrayContaining(['idea-merge deck', 'propose Acme']));
    expect(m.persistTarget).not.toHaveBeenCalled();
    expect(serial.outcome).toMatchObject({
      filesAttempted: 6,
      filesUnchanged: 1,
      filesUnchangedBeforeDownload: 1,
      filesTrashed: 1,
    });
  });
});

describe('DayBatch.merge', () => {
  it('throws before every read has settled, and merges once they have', async () => {
    const batch = BACKFILL_DAY.slice(0, 3);
    const { concurrency: _unused, ...dayOpts } = opts();
    holdReads(batch);
    const day = await openDayBatch(batch, dayOpts);

    await expect(day.merge()).rejects.toThrow('3 of 3 file(s) not read yet');
    const reads = [0, 1, 2].map((i) => day.readFile(i));
    gates!.get(batch[0]!.id)!();
    gates!.get(batch[2]!.id)!();
    await settle();
    await expect(day.merge()).rejects.toThrow('1 of 3 file(s) not read yet');

    gates!.get(batch[1]!.id)!();
    await Promise.all(reads);
    const outcome = await day.merge();
    expect(outcome.filesAttempted).toBe(3);
    await expect(day.merge()).rejects.toThrow('already merging');
  });

  it('refuses a read twice, an index out of range, and a merge after a failed read', async () => {
    const batch = BACKFILL_DAY.slice(0, 2);
    const { concurrency: _unused, ...dayOpts } = opts();
    // A throw outside the worker's own catch: the read itself rejects.
    const day = await openDayBatch(batch, {
      ...dayOpts,
      attributor: (parent) => {
        if (parent === 'folder-misc') throw new Error('attributor exploded');
        return CAMPAIGN_ZONE;
      },
    });

    await expect(day.readFile(2)).rejects.toThrow('no such file');
    await day.readFile(0);
    await expect(day.readFile(0)).rejects.toThrow('already read');
    await expect(day.readFile(1)).rejects.toThrow('attributor exploded');
    await expect(day.merge()).rejects.toThrow('1 file read(s) failed');
  });
});

describe('DayBatch.profile', () => {
  const profileOf = async (f: TraversedFile, o = opts()) => {
    const { concurrency: _unused, ...dayOpts } = o;
    const day = await openDayBatch([f], dayOpts);
    return day.profile(0);
  };
  const recorded = { gates: [], bytes: null, llm: false };

  it('routes each mime family to the API its read uses', async () => {
    expect(await profileOf(file('d', MIME.doc, 'x', { size: null }))).toEqual({
      gates: ['docs'],
      bytes: null,
      llm: true,
    });
    expect(await profileOf(file('s', MIME.slides, 'x'))).toEqual({
      gates: ['slides'],
      bytes: null,
      llm: true,
    });
    expect(await profileOf(file('g', MIME.sheet, 'x'))).toEqual({
      gates: ['sheets'],
      bytes: null,
      llm: true,
    });
    for (const mime of [MIME.pdf, MIME.docx, MIME.pptx, 'text/plain', 'text/csv']) {
      expect(await profileOf(file('b', mime, 'x', { size: 123_456 }))).toEqual({
        gates: ['drive'],
        bytes: 123_456,
        llm: true,
      });
    }
  });

  it('records only what the read would skip on metadata', async () => {
    expect(await profileOf(file('font', 'font/ttf', 'x'))).toEqual(recorded);
    expect(await profileOf(file('xmp', 'text/xml', 'x'))).toEqual(recorded);
    expect(await profileOf(file('dir', MIME.folder, 'x', { isFolder: true }))).toEqual(recorded);
    expect(
      await profileOf(file('huge', MIME.pdf, 'x', { size: config.DRIVE_MAX_FILE_SIZE_BYTES + 1 })),
    ).toEqual(recorded);
    // Shortcuts: no target, a folder target, and a downloaded target (its size
    // is unknown, so the read skips it).
    expect(await profileOf(file('sc0', MIME.shortcut, 'x'))).toEqual(recorded);
    expect(
      await profileOf(
        file('sc1', MIME.shortcut, 'x', {
          shortcutTarget: { id: 't1', mimeType: MIME.folder },
        }),
      ),
    ).toEqual(recorded);
    expect(
      await profileOf(
        file('sc2', MIME.shortcut, 'x', { shortcutTarget: { id: 't2', mimeType: MIME.pdf } }),
      ),
    ).toEqual(recorded);
  });

  it('profiles a shortcut to a Google-native file as its target', async () => {
    expect(
      await profileOf(
        file('sc3', MIME.shortcut, 'x', { shortcutTarget: { id: 't3', mimeType: MIME.sheet } }),
      ),
    ).toEqual({ gates: ['sheets'], bytes: null, llm: true });
  });

  it('records only a file the content gate skips before the read', async () => {
    (config as { SKIP_UNCHANGED_CONTENT: 'off' | 'on' }).SKIP_UNCHANGED_CONTENT = 'on';
    const same = file('same.pdf', MIME.pdf, 'folder-misc');
    const gated = opts({ unchangedGate: { notAfter: new Date('2026-09-24T00:00:00Z') } });
    m.queryRaw.mockResolvedValue([
      { fileId: same.id, contentHash: binaryContentHash(same, contentZone(ACCOUNT_ZONE), true) },
    ]);

    expect(await profileOf(same, gated)).toEqual(recorded);
    expect(await profileOf(file('gone.pdf', MIME.pdf, 'x', { trashed: true }), gated)).toEqual(
      recorded,
    );
    // A different marker is read as usual.
    expect(await profileOf({ ...same, md5Checksum: 'md5-new' }, gated)).toEqual({
      gates: ['drive'],
      bytes: 4096,
      llm: true,
    });
    // A file on the restricted worklist is always read: the read is its probe.
    m.restrictedFindMany.mockResolvedValue([{ fileId: same.id }]);
    expect(await profileOf(same, gated)).toEqual({ gates: ['drive'], bytes: 4096, llm: true });
  });
});
