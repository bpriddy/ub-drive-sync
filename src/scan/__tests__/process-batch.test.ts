/**
 * processBatch failure accounting — the counters the drivers' cursor gates
 * read. Everything with I/O is mocked at the module boundary; the batch
 * machinery itself (worker pool, routing, stage-3 walk) is real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '@google/genai';

const m = vi.hoisted(() => ({
  extractText: vi.fn(),
  interpretFile: vi.fn(),
  runDistillation: vi.fn(),
  persistTarget: vi.fn(),
  proposeTarget: vi.fn(),
  loadPendingNoteTexts: vi.fn(),
  llmComplete: vi.fn(),
  restrictedFindUnique: vi.fn(),
  restrictedCreate: vi.fn(),
  restrictedUpdate: vi.fn(),
  campaignFindMany: vi.fn(),
  logLines: [] as string[],
}));

vi.mock('../../config', () => ({ config: { SYNTH_CONCURRENCY: 2 } }));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../prisma', () => ({
  prisma: {
    driveRestrictedFile: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(),
      findUnique: m.restrictedFindUnique,
      create: m.restrictedCreate,
      update: m.restrictedUpdate,
    },
    campaign: { findMany: m.campaignFindMany },
    campaignPiece: { findMany: vi.fn(async () => []) },
  },
}));
vi.mock('../../drive/extract', () => ({ extractText: m.extractText }));
vi.mock('../../drive/interpret', () => ({ interpretFile: m.interpretFile }));
vi.mock('../../drive/idea-scan', () => ({
  createIdeaScanContext: vi.fn(),
  extractIdeaCandidates: vi.fn(),
  mergeIdeaCandidates: vi.fn(),
}));
vi.mock('../../ai', () => ({
  defaultLlm: { complete: m.llmComplete },
  DEFAULT_GEMINI_MODEL: 'gemini-test',
}));
vi.mock('../persist', () => ({
  runDistillation: m.runDistillation,
  persistTarget: m.persistTarget,
}));
vi.mock('../propose', () => ({
  loadPendingNoteTexts: m.loadPendingNoteTexts,
  proposeTarget: m.proposeTarget,
}));
vi.mock('../output', () => ({
  log: (line = '') => m.logLines.push(line),
  rule: (t: string) => t,
  fmtMs: (n: number) => `${n}ms`,
  fmtBytes: (n: number) => `${n}B`,
}));

import { processBatch, type ProcessBatchOptions } from '../process-batch';
import type { EntityCtx } from '../batch-types';
import { LlmTruncatedError } from '../../ai/retryable';
import type { EntityAttribution } from '../../drive/structure';
import type { TraversedFile } from '../../drive/types';

const ACCOUNT_STATE = {} as EntityCtx['accountState'];

const ctx: EntityCtx = {
  type: 'account',
  id: 'acc-1',
  name: 'Account One',
  folderId: 'root-1',
  accountId: 'acc-1',
  accountFolderId: null, // no ideas tier
  accountState: ACCOUNT_STATE,
  accountName: 'Account One',
  campaignName: null,
  campaignState: null,
  statusMarkdown: null,
  statusSensitiveMarkdown: null,
  driveBootstrapCursor: null,
  driveStructureClassification: null,
  driveBootstrapFiles: null,
  reviewerEmail: null,
  reviewerStaffId: null,
  officeId: null,
  scope: { accountId: 'acc-1', officeId: null, officeName: null, drives: [] },
} as EntityCtx;

function file(id: string): TraversedFile {
  return {
    id,
    name: `${id}.gdoc`,
    mimeType: 'application/vnd.google-apps.document',
    parents: ['root-1'],
    path: `Account One / ${id}.gdoc`,
    modifiedTime: '2026-10-19T10:00:00Z',
    modifiedByEmail: null,
    createdTime: null,
    size: null,
    isFolder: false,
  };
}

function opts(application: ProcessBatchOptions['application']): ProcessBatchOptions {
  return {
    ctx,
    attributor: null,
    nameDirectory: null,
    folderPathById: null,
    piecesById: null,
    familyByCampaignId: null,
    application,
    editedAt: '2026-10-20',
    concurrency: 2,
  };
}

const OBS = { text: 'The account renewed its contract.', reasoning: 'stated', confidence: 0.9 };

beforeEach(() => {
  for (const fn of Object.values(m)) if (typeof fn === 'function') fn.mockReset();
  m.logLines.length = 0;
  m.extractText.mockResolvedValue({
    kind: 'ok',
    text: 'body',
    extractor: 'gdoc',
    contentHash: 'h',
  });
  m.interpretFile.mockResolvedValue({
    account: [OBS],
    campaign: [],
    deckType: 'other',
    driver: 'stub',
  });
  m.loadPendingNoteTexts.mockResolvedValue([]);
  m.campaignFindMany.mockResolvedValue([]);
  m.runDistillation.mockResolvedValue({ field_changes: [], notes: [], driver: 'stub' });
  m.llmComplete.mockResolvedValue({ text: '', driver: 'stub', model: 'gemini-test' });
});

describe('processBatch — a failed distill is a stage-3 failure', () => {
  it('propose path: counts it and proposes nothing for the target', async () => {
    m.runDistillation.mockRejectedValue(new ApiError({ message: 'overloaded', status: 503 }));
    const outcome = await processBatch([file('f1')], opts('propose'));
    expect(outcome.stage3Failures).toBe(1);
    expect(m.proposeTarget).not.toHaveBeenCalled();
    expect(m.logLines.some((l) => l.includes('distill failed:'))).toBe(true);
  });

  it('apply path: counts it and neither synthesizes nor persists the target', async () => {
    m.runDistillation.mockRejectedValue(new Error('distill response invalid'));
    const outcome = await processBatch([file('f1')], opts('apply'));
    expect(outcome.stage3Failures).toBe(1);
    expect(m.llmComplete).not.toHaveBeenCalled();
    expect(m.persistTarget).not.toHaveBeenCalled();
  });

  it('a clean distill still proposes, with no failures counted', async () => {
    const outcome = await processBatch([file('f1')], opts('propose'));
    expect(outcome.stage3Failures).toBe(0);
    expect(m.proposeTarget).toHaveBeenCalledTimes(1);
  });
});

describe('processBatch — a cut-off answer flags the entity instead of failing the day', () => {
  const cutOff = () => new LlmTruncatedError({ thoughtsTokens: 62_915, outputTokens: 2_617 });

  it('distill cut off: not a stage-3 failure; listed, and nothing applied for the target', async () => {
    m.runDistillation.mockRejectedValue(cutOff());
    const outcome = await processBatch([file('f1')], opts('apply'));
    expect(outcome.stage3Failures).toBe(0);
    expect(outcome.cutOffEntities).toHaveLength(1);
    expect(outcome.cutOffEntities[0]).toMatch(/^account:/);
    expect(m.persistTarget).not.toHaveBeenCalled();
  });

  it('synthesis cut off: not a stage-3 failure; the prior write-up is kept', async () => {
    m.llmComplete.mockRejectedValue(new Error('synthesis call failed', { cause: cutOff() }));
    const outcome = await processBatch([file('f1')], opts('apply'));
    expect(outcome.stage3Failures).toBe(0);
    expect(outcome.cutOffEntities).toHaveLength(1);
    expect(m.persistTarget).not.toHaveBeenCalled();
  });

  it('any other synthesis failure is still a stage-3 failure', async () => {
    m.llmComplete.mockRejectedValue(new Error('overloaded'));
    const outcome = await processBatch([file('f1')], opts('apply'));
    expect(outcome.stage3Failures).toBe(1);
    expect(outcome.cutOffEntities).toEqual([]);
  });
});

describe('processBatch — worker errors by failure class', () => {
  it('counts a transient worker error toward transientFileErrors', async () => {
    m.interpretFile
      .mockRejectedValueOnce(new ApiError({ message: 'rate limited', status: 429 }))
      .mockResolvedValue({ account: [OBS], campaign: [], deckType: 'other', driver: 'stub' });
    const outcome = await processBatch([file('f1'), file('f2')], opts('propose'));
    expect(outcome.filesErrored).toBe(1);
    expect(outcome.transientFileErrors).toBe(1);
  });

  it('keeps a permanent worker error counted-and-dropped only', async () => {
    m.extractText.mockRejectedValueOnce(new Error('Invalid PDF structure'));
    const outcome = await processBatch([file('f1'), file('f2')], opts('propose'));
    expect(outcome.filesErrored).toBe(1);
    expect(outcome.transientFileErrors).toBe(0);
  });
});

describe('processBatch — restricted-worklist write failures', () => {
  const PERMISSION_403 = { code: 403, errors: [{ reason: 'forbidden' }], message: 'forbidden' };
  const DB_DOWN = { code: 'P1001', message: "Can't reach database server" };

  it('a failed first sighting loses its observation — transient, so the window re-runs', async () => {
    m.extractText.mockRejectedValue(PERMISSION_403);
    m.restrictedFindUnique.mockResolvedValue(null);
    m.restrictedCreate.mockRejectedValue(DB_DOWN);
    const outcome = await processBatch([file('f1')], opts('propose'));
    expect(outcome.filesErrored).toBe(1);
    expect(outcome.transientFileErrors).toBe(1);
  });

  it('a failed lastProbedAt bump on a known row loses nothing — never holds the cursor', async () => {
    m.extractText.mockRejectedValue(PERMISSION_403);
    m.restrictedFindUnique.mockResolvedValue({ id: 'r1' });
    m.restrictedUpdate.mockRejectedValue(DB_DOWN);
    const outcome = await processBatch([file('f1')], opts('propose'));
    expect(outcome.filesErrored).toBe(1);
    expect(outcome.transientFileErrors).toBe(0);
  });
});

describe('processBatch — restricted-file evidence never creates a campaign', () => {
  // "Spring" is a NEW campaign candidate (no row); "Q3 Launch" exists.
  const SPRING: EntityAttribution = {
    ownerType: 'campaign',
    campaignFolderId: 'folder-spring',
    campaignName: 'Spring',
    matchedCampaignId: null,
    campaignStatus: 'new',
    pieceId: null,
    pieceName: null,
    pieceFolderId: null,
  };
  const Q3: EntityAttribution = {
    ...SPRING,
    campaignFolderId: 'folder-q3',
    campaignName: 'Q3 Launch',
    matchedCampaignId: 'camp-q3',
    campaignStatus: 'existing',
  };
  const ACCOUNT: EntityAttribution = {
    ...SPRING,
    ownerType: 'account',
    campaignFolderId: null,
    campaignName: null,
    campaignStatus: null,
  };
  const zones: Record<string, EntityAttribution> = {
    'folder-spring': SPRING,
    'folder-q3': Q3,
  };

  /** A doc in a folder. "secret" is the one the bot can see but not read (403). */
  function doc(id: string, parent: string): TraversedFile {
    return { ...file(id), parents: [parent], path: `Account One / ${parent} / ${id}.gdoc` };
  }

  function zonedOpts(): ProcessBatchOptions {
    return { ...opts('apply'), attributor: (parent) => zones[parent ?? ''] ?? ACCOUNT };
  }

  type PersistedTarget = { entityName: string; entityStatus: string; observations: unknown[] };
  /** persistTarget's targets, by entity name. */
  function persisted(): Map<string, PersistedTarget> {
    return new Map(
      m.persistTarget.mock.calls.map(([a]) => {
        const t = (a as { target: PersistedTarget }).target;
        return [t.entityName, t] as const;
      }),
    );
  }

  const PERMISSION_403 = { code: 403, errors: [{ reason: 'forbidden' }], message: 'forbidden' };
  const NO_CAMPAIGN = '    ◌ Spring: restricted-file evidence only — no campaign created';
  const RESTRICTED_OBS = expect.objectContaining({
    sourceFileId: 'secret',
    origin: 'restricted',
  }) as unknown;

  beforeEach(() => {
    m.extractText.mockImplementation(async (f: TraversedFile) => {
      if (f.id === 'secret') throw PERMISSION_403;
      return { kind: 'ok', text: 'body', extractor: 'gdoc', contentHash: 'h' };
    });
    m.restrictedFindUnique.mockResolvedValue(null);
    m.restrictedCreate.mockResolvedValue({});
    m.interpretFile.mockResolvedValue({
      account: [],
      campaign: [{ text: 'Spring launches in May.', reasoning: 'stated', confidence: 0.9 }],
      deckType: 'other',
      driver: 'stub',
    });
  });

  it('a restricted file alone creates no new campaign', async () => {
    const outcome = await processBatch([doc('secret', 'folder-spring')], zonedOpts());
    expect(m.persistTarget).not.toHaveBeenCalled();
    expect(outcome.campaignBuckets).toEqual([]);
    expect(outcome.synthesized).toEqual([]);
    expect(m.logLines).toContain(NO_CAMPAIGN);
  });

  it('with one interpreted document the candidate is created, the sighting included', async () => {
    await processBatch(
      [doc('secret', 'folder-spring'), doc('brief', 'folder-spring')],
      zonedOpts(),
    );
    const spring = persisted().get('Spring');
    expect(spring?.entityStatus).toBe('new');
    expect(spring!.observations).toEqual(
      expect.arrayContaining([expect.objectContaining({ sourceFileId: 'brief' }), RESTRICTED_OBS]),
    );
    expect(m.logLines.some((l) => l.includes('no campaign created'))).toBe(false);
  });

  it('an existing campaign still receives the sighting', async () => {
    await processBatch([doc('secret', 'folder-q3')], zonedOpts());
    const q3 = persisted().get('Q3 Launch');
    expect(q3?.entityStatus).toBe('existing');
    expect(q3!.observations).toEqual([RESTRICTED_OBS]);
  });

  it('a candidate whose folder already has a campaign row still receives it', async () => {
    m.campaignFindMany.mockImplementation(async (args: { where: { driveFolderId?: unknown } }) =>
      args.where.driveFolderId ? [{ driveFolderId: 'folder-spring' }] : [],
    );
    await processBatch([doc('secret', 'folder-spring')], zonedOpts());
    expect(persisted().get('Spring')?.observations).toHaveLength(1);
    expect(m.logLines).not.toContain(NO_CAMPAIGN);
  });
});
