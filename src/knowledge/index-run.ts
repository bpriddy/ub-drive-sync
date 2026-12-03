/**
 * index-run.ts — `index-knowledge`: index one knowledge corpus into UB's
 * knowledge_documents / knowledge_chunks (UB D49, gcp-universal-backend#277).
 *
 * One run:
 *   1. lists the drive's folders and files as the `drive` bot user (D7) and
 *      keeps the corpus's files (corpus.ts);
 *   2. skips a file whose Drive modified time matches its indexed row;
 *   3. extracts the others' text with drive-sync's own extractors (no LLM for
 *      PDF, DOCX, PPTX or Google-native files), and when the text's hash
 *      changed, re-chunks and re-embeds it (gemini-embedding-001 @ 1536);
 *   4. marks removed every indexed file that is no longer in the corpus, and
 *      deletes its passages.
 *
 * Without --confirm it is a dry run: it lists and selects, and reports what it
 * would index, at no cost (no extraction, no embedding, no writes). With it,
 * the run is one `sync_runs` row (source `knowledge:<source>`, D3).
 *
 * A file that fails (a skip from the extractor, an API error) is recorded on
 * its row with the reason and keeps no passages; the run carries on.
 */
import crypto from 'node:crypto';
import { logger } from '../logger';
import type { DriveFolderRec } from '../drive/client';
import type { ExtractionOutcome, TraversedFile } from '../drive/types';
import { chunkText, type Passage } from './chunk';
import { linkOf, selectFiles, type Corpus, type SkipReason } from './corpus';

export interface StoredDocument {
  id: string;
  driveFileId: string;
  modifiedAt: Date;
  contentHash: string | null;
  removedAt: Date | null;
}

export interface DocumentInput {
  source: string;
  driveFileId: string;
  driveId: string;
  title: string;
  officeId: string | null;
  folderPath: string;
  mimeType: string;
  link: string;
  modifiedAt: Date;
}

export interface EmbeddedPassage extends Passage {
  embedding: number[];
}

export interface KnowledgeStore {
  documents(source: string): Promise<StoredDocument[]>;
  /** UB office ids by name; a name with no office is absent. */
  officeIds(names: readonly string[]): Promise<Map<string, string>>;
  startRun(source: string): Promise<string>;
  finishRun(runId: string, report: IndexReport): Promise<void>;
  /** Write the row and replace its passages. */
  indexed(
    doc: DocumentInput,
    hash: string,
    passages: EmbeddedPassage[],
    runId: string,
  ): Promise<void>;
  /** The text didn't change: refresh the row's metadata, keep its passages. */
  unchanged(doc: DocumentInput, runId: string): Promise<void>;
  /** The file couldn't be indexed: record why, and drop any passages. */
  failed(doc: DocumentInput, error: string, runId: string): Promise<void>;
  /** The files left the corpus: mark them removed and drop their passages. */
  removed(source: string, driveFileIds: readonly string[], runId: string): Promise<void>;
}

export interface IndexDeps {
  listFolders(driveId: string): Promise<DriveFolderRec[]>;
  listFiles(driveId: string): Promise<TraversedFile[]>;
  extract(file: TraversedFile): Promise<ExtractionOutcome>;
  embed(texts: string[]): Promise<number[][]>;
  store: KnowledgeStore;
}

export interface IndexReport {
  source: string;
  confirm: boolean;
  listed: number;
  selected: number;
  skipped: Record<SkipReason, number>;
  unchangedByDate: number;
  unchangedByText: number;
  /** Dry run: files it would extract. Confirmed: files indexed. */
  indexed: number;
  failed: number;
  removed: number;
  passages: number;
  /** Offices named in the config that UB doesn't have (their files are global). */
  unknownOffices: string[];
}

const MAX_ERROR = 500;

export async function runKnowledgeIndex(
  corpus: Corpus,
  deps: IndexDeps,
  opts: { confirm: boolean },
): Promise<IndexReport> {
  const [folders, files, stored] = await Promise.all([
    deps.listFolders(corpus.driveId),
    deps.listFiles(corpus.driveId),
    deps.store.documents(corpus.source),
  ]);
  const { selected, skipped } = selectFiles(corpus, folders, files);
  const names = [...new Set(Object.values(corpus.folders).filter((n): n is string => n !== null))];
  const offices = await deps.store.officeIds(names);

  const report: IndexReport = {
    source: corpus.source,
    confirm: opts.confirm,
    listed: files.length,
    selected: selected.length,
    skipped: { outside_folders: 0, excluded_id: 0, excluded_title: 0 },
    unchangedByDate: 0,
    unchangedByText: 0,
    indexed: 0,
    failed: 0,
    removed: 0,
    passages: 0,
    unknownOffices: names.filter((n) => !offices.has(n)),
  };
  for (const s of skipped) report.skipped[s.reason] += 1;

  const byFile = new Map(stored.map((d) => [d.driveFileId, d]));
  const inCorpus = new Set(selected.map((s) => s.file.id));
  const gone = stored.filter((d) => d.removedAt === null && !inCorpus.has(d.driveFileId));

  const runId = opts.confirm ? await deps.store.startRun(corpus.source) : null;

  for (const { file, officeName, folderPath } of selected) {
    const modifiedAt = new Date(file.modifiedTime ?? 0);
    const existing = byFile.get(file.id);
    if (
      existing &&
      existing.removedAt === null &&
      existing.contentHash !== null &&
      existing.modifiedAt.getTime() === modifiedAt.getTime()
    ) {
      report.unchangedByDate += 1;
      continue;
    }
    if (runId === null) {
      report.indexed += 1;
      continue;
    }
    const doc: DocumentInput = {
      source: corpus.source,
      driveFileId: file.id,
      driveId: corpus.driveId,
      title: file.name,
      officeId: officeName ? (offices.get(officeName) ?? null) : null,
      folderPath,
      mimeType: file.shortcutTarget?.mimeType ?? file.mimeType,
      link: linkOf(file),
      modifiedAt,
    };
    try {
      const outcome = await deps.extract(file);
      if (outcome.kind === 'skip') {
        await deps.store.failed(doc, `skip: ${outcome.reason}`, runId);
        report.failed += 1;
        continue;
      }
      const hash = crypto.createHash('sha256').update(outcome.text).digest('hex');
      if (existing && existing.removedAt === null && existing.contentHash === hash) {
        await deps.store.unchanged(doc, runId);
        report.unchangedByText += 1;
        continue;
      }
      const passages = chunkText(outcome.text);
      if (passages.length === 0) {
        await deps.store.failed(doc, 'empty: no text to index', runId);
        report.failed += 1;
        continue;
      }
      const vectors = await deps.embed(passages.map((p) => p.text));
      if (vectors.length !== passages.length) {
        throw new Error(
          `embedder returned ${vectors.length} vectors for ${passages.length} passages`,
        );
      }
      await deps.store.indexed(
        doc,
        hash,
        passages.map((p, i) => ({ ...p, embedding: vectors[i]! })),
        runId,
      );
      report.indexed += 1;
      report.passages += passages.length;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(
        { source: corpus.source, fileId: file.id, err: message },
        '[knowledge] file failed',
      );
      await deps.store.failed(doc, message.slice(0, MAX_ERROR), runId);
      report.failed += 1;
    }
  }

  report.removed = gone.length;
  if (runId !== null) {
    if (gone.length > 0) {
      await deps.store.removed(
        corpus.source,
        gone.map((d) => d.driveFileId),
        runId,
      );
    }
    await deps.store.finishRun(runId, report);
  }
  logger.info({ report }, '[knowledge] index run');
  return report;
}
