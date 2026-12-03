/**
 * runKnowledgeIndex (index-run.ts) on fakes: what a dry run costs (nothing),
 * what is skipped as unchanged (by Drive date, then by text hash), what is
 * indexed, what fails without stopping the run, and what leaves the corpus.
 */
import crypto from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({ logger: { info: vi.fn(), warn: vi.fn() } }));

import type { DriveFolderRec } from '../../drive/client';
import type { ExtractionOutcome, TraversedFile } from '../../drive/types';
import type { Corpus } from '../corpus';
import {
  runKnowledgeIndex,
  type DocumentInput,
  type EmbeddedPassage,
  type IndexDeps,
  type KnowledgeStore,
  type StoredDocument,
} from '../index-run';

const corpus: Corpus = {
  source: 'hr_handbook',
  driveId: 'drive-1',
  folders: { 'f-nyc': 'New York', 'f-ber': 'Berlin' },
  excludeIds: [],
};
const folders = [
  { id: 'f-nyc', name: 'NYC', parentId: 'drive-1' },
  { id: 'f-ber', name: 'BER', parentId: 'drive-1' },
] as DriveFolderRec[];

const T1 = '2026-10-01T00:00:00.000Z';
const T2 = '2026-11-01T00:00:00.000Z';
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

function file(id: string, modifiedTime = T2, parent = 'f-nyc'): TraversedFile {
  return {
    id,
    name: `${id}-policy`,
    mimeType: 'application/pdf',
    parents: [parent],
    path: id,
    modifiedTime,
    modifiedByEmail: null,
    createdTime: null,
    size: 1,
    isFolder: false,
  };
}

class FakeStore implements KnowledgeStore {
  docs: StoredDocument[] = [];
  calls: string[] = [];
  indexedDocs: Array<{ doc: DocumentInput; hash: string; passages: EmbeddedPassage[] }> = [];
  failures: Array<{ doc: DocumentInput; error: string }> = [];
  removedIds: string[] = [];
  finished = false;
  async documents() {
    return this.docs;
  }
  async officeIds(names: readonly string[]) {
    return new Map(names.filter((n) => n === 'New York').map((n) => [n, 'office-nyc']));
  }
  async startRun() {
    this.calls.push('start');
    return 'run-1';
  }
  async finishRun() {
    this.finished = true;
  }
  async indexed(doc: DocumentInput, hash: string, passages: EmbeddedPassage[]) {
    this.indexedDocs.push({ doc, hash, passages });
  }
  async unchanged(doc: DocumentInput) {
    this.calls.push(`unchanged:${doc.driveFileId}`);
  }
  async failed(doc: DocumentInput, error: string) {
    this.failures.push({ doc, error });
  }
  async removed(_source: string, ids: readonly string[]) {
    this.removedIds.push(...ids);
  }
}

function deps(
  store: FakeStore,
  files: TraversedFile[],
  texts: Record<string, ExtractionOutcome | Error>,
) {
  const d: IndexDeps = {
    listFolders: vi.fn(async () => folders),
    listFiles: vi.fn(async () => files),
    extract: vi.fn(async (f: TraversedFile) => {
      const t = texts[f.id];
      if (t instanceof Error) throw t;
      return t ?? { kind: 'ok', text: `Text of ${f.id}.`, contentHash: 'x', extractor: 'pdf' };
    }),
    embed: vi.fn(async (texts: string[]) => texts.map(() => [0.6, 0.8])),
    store,
  };
  return d;
}

describe('runKnowledgeIndex', () => {
  it('a dry run lists and counts, and extracts, embeds and writes nothing', async () => {
    const store = new FakeStore();
    const d = deps(store, [file('a'), file('b')], {});
    const report = await runKnowledgeIndex(corpus, d, { confirm: false });
    expect(report).toMatchObject({ confirm: false, selected: 2, indexed: 2, failed: 0 });
    expect(d.extract).not.toHaveBeenCalled();
    expect(d.embed).not.toHaveBeenCalled();
    expect(store.calls).toEqual([]);
    expect(store.finished).toBe(false);
  });

  it('indexes a new file: its office, passages and vectors', async () => {
    const store = new FakeStore();
    const report = await runKnowledgeIndex(corpus, deps(store, [file('a')], {}), { confirm: true });
    expect(report).toMatchObject({ indexed: 1, passages: 1, unknownOffices: ['Berlin'] });
    const [{ doc, hash, passages }] = store.indexedDocs as [(typeof store.indexedDocs)[0]];
    expect(doc).toMatchObject({
      source: 'hr_handbook',
      driveFileId: 'a',
      officeId: 'office-nyc',
      folderPath: 'NYC',
      link: 'https://drive.google.com/file/d/a/view',
    });
    expect(hash).toBe(sha('Text of a.'));
    expect(passages).toEqual([
      { ord: 0, locator: null, text: 'Text of a.', embedding: [0.6, 0.8] },
    ]);
    expect(store.finished).toBe(true);
  });

  it("a file in an office UB doesn't have is indexed with no office", async () => {
    const store = new FakeStore();
    await runKnowledgeIndex(corpus, deps(store, [file('b', T2, 'f-ber')], {}), { confirm: true });
    expect(store.indexedDocs[0]?.doc.officeId).toBeNull();
  });

  it('skips a file with the same Drive date without reading it, and one with the same text without embedding', async () => {
    const store = new FakeStore();
    store.docs = [
      {
        id: '1',
        driveFileId: 'same-date',
        modifiedAt: new Date(T2),
        contentHash: 'h',
        removedAt: null,
      },
      {
        id: '2',
        driveFileId: 'same-text',
        modifiedAt: new Date(T1),
        contentHash: sha('Text of same-text.'),
        removedAt: null,
      },
    ];
    const d = deps(store, [file('same-date'), file('same-text')], {});
    const report = await runKnowledgeIndex(corpus, d, { confirm: true });
    expect(report).toMatchObject({ unchangedByDate: 1, unchangedByText: 1, indexed: 0 });
    expect(d.extract).toHaveBeenCalledTimes(1);
    expect(d.embed).not.toHaveBeenCalled();
    expect(store.calls).toContain('unchanged:same-text');
  });

  it('re-reads a file that failed before, even with the same date', async () => {
    const store = new FakeStore();
    store.docs = [
      { id: '1', driveFileId: 'a', modifiedAt: new Date(T2), contentHash: null, removedAt: null },
    ];
    const report = await runKnowledgeIndex(corpus, deps(store, [file('a')], {}), { confirm: true });
    expect(report.indexed).toBe(1);
  });

  it('records a skip or an error on the file and carries on', async () => {
    const store = new FakeStore();
    const report = await runKnowledgeIndex(
      corpus,
      deps(store, [file('skip'), file('boom'), file('empty'), file('ok')], {
        skip: { kind: 'skip', reason: 'unsupported_mime' } as ExtractionOutcome,
        boom: new Error('403 cannot download'),
        empty: { kind: 'ok', text: '  ', contentHash: 'x', extractor: 'pdf' },
      }),
      { confirm: true },
    );
    expect(report).toMatchObject({ failed: 3, indexed: 1 });
    expect(store.failures.map((f) => [f.doc.driveFileId, f.error])).toEqual([
      ['skip', 'skip: unsupported_mime'],
      ['boom', '403 cannot download'],
      ['empty', 'empty: no text to index'],
    ]);
  });

  it('removes indexed files that left the corpus, once', async () => {
    const store = new FakeStore();
    store.docs = [
      { id: '1', driveFileId: 'gone', modifiedAt: new Date(T1), contentHash: 'h', removedAt: null },
      {
        id: '2',
        driveFileId: 'gone-before',
        modifiedAt: new Date(T1),
        contentHash: null,
        removedAt: new Date(T1),
      },
    ];
    const report = await runKnowledgeIndex(corpus, deps(store, [], {}), { confirm: true });
    expect(report.removed).toBe(1);
    expect(store.removedIds).toEqual(['gone']);
  });
});
