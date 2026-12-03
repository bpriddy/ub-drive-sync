/**
 * prisma-store.ts — the knowledge index's writes, on UB's database (UB D49).
 *
 * knowledge_chunks.embedding is pgvector (Unsupported() in Prisma), so
 * passages are written with raw SQL: explicit `::vector` / `::uuid` casts,
 * the vector passed as a `[x,y,…]` literal (as insight-reconcile.ts reads
 * them). A document's row and its passages change in one transaction.
 */
import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { EMBEDDING_DIM, EMBEDDING_MODEL } from '../ai/embed';
import type {
  DocumentInput,
  EmbeddedPassage,
  IndexReport,
  KnowledgeStore,
  StoredDocument,
} from './index-run';

export const MODEL_TAG = `${EMBEDDING_MODEL}@${EMBEDDING_DIM}`;

/** Passages per INSERT; each row is 7 parameters. */
const INSERT_BATCH = 200;

export function syncRunSource(source: string): string {
  return `knowledge:${source}`;
}

export class PrismaKnowledgeStore implements KnowledgeStore {
  constructor(private readonly db: PrismaClient) {}

  async documents(source: string): Promise<StoredDocument[]> {
    return this.db.knowledgeDocument.findMany({
      where: { source },
      select: { id: true, driveFileId: true, modifiedAt: true, contentHash: true, removedAt: true },
    });
  }

  async officeIds(names: readonly string[]): Promise<Map<string, string>> {
    if (names.length === 0) return new Map();
    const rows = await this.db.office.findMany({
      where: { name: { in: [...names] } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((r) => [r.name, r.id]));
  }

  async startRun(source: string): Promise<string> {
    const run = await this.db.syncRun.create({
      data: { source: syncRunSource(source), status: 'running' },
    });
    return run.id;
  }

  async finishRun(runId: string, report: IndexReport): Promise<void> {
    const started = await this.db.syncRun.findUnique({
      where: { id: runId },
      select: { startedAt: true },
    });
    const skipped =
      report.skipped.outside_folders + report.skipped.excluded_id + report.skipped.excluded_title;
    await this.db.syncRun.update({
      where: { id: runId },
      data: {
        status: 'success',
        completedAt: new Date(),
        durationMs: started ? Date.now() - started.startedAt.getTime() : null,
        totalScanned: report.listed,
        updated: report.indexed,
        unchanged: report.unchangedByDate + report.unchangedByText,
        skipped,
        errored: report.failed,
        details: report as unknown as Prisma.InputJsonValue,
        summary:
          `${report.source}: ${report.selected} in the corpus, ${report.indexed} indexed ` +
          `(${report.passages} passages), ${report.unchangedByDate + report.unchangedByText} unchanged, ` +
          `${report.failed} failed, ${report.removed} removed.`,
      },
    });
  }

  async indexed(
    doc: DocumentInput,
    hash: string,
    passages: EmbeddedPassage[],
    runId: string,
  ): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const row = await upsert(tx, doc, runId, {
        contentHash: hash,
        indexedAt: new Date(),
        error: null,
        removedAt: null,
      });
      await tx.knowledgeChunk.deleteMany({ where: { documentId: row.id } });
      for (let i = 0; i < passages.length; i += INSERT_BATCH) {
        const tuples = passages.slice(i, i + INSERT_BATCH).map(
          (p) => Prisma.sql`(
            ${randomUUID()}::uuid, ${row.id}::uuid, ${p.ord}, ${p.locator}, ${p.text},
            ${MODEL_TAG}, ${`[${p.embedding.join(',')}]`}::vector
          )`,
        );
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO knowledge_chunks (id, document_id, ord, locator, text, model, embedding)
          VALUES ${Prisma.join(tuples)}
        `);
      }
    });
  }

  async unchanged(doc: DocumentInput, runId: string): Promise<void> {
    await upsert(this.db, doc, runId, { error: null });
  }

  async failed(doc: DocumentInput, error: string, runId: string): Promise<void> {
    await this.db.$transaction(async (tx) => {
      const row = await upsert(tx, doc, runId, {
        error,
        contentHash: null,
        indexedAt: null,
        removedAt: null,
      });
      await tx.knowledgeChunk.deleteMany({ where: { documentId: row.id } });
    });
  }

  async removed(source: string, driveFileIds: readonly string[], runId: string): Promise<void> {
    await this.db.$transaction([
      this.db.knowledgeChunk.deleteMany({
        where: { document: { source, driveFileId: { in: [...driveFileIds] } } },
      }),
      this.db.knowledgeDocument.updateMany({
        where: { source, driveFileId: { in: [...driveFileIds] }, removedAt: null },
        data: { removedAt: new Date(), syncRunId: runId },
      }),
    ]);
  }
}

type Db = Pick<PrismaClient, 'knowledgeDocument'>;

function upsert(
  db: Db,
  doc: DocumentInput,
  runId: string,
  state: Partial<{
    contentHash: string | null;
    indexedAt: Date | null;
    error: string | null;
    removedAt: Date | null;
  }>,
): Promise<{ id: string }> {
  const fields = {
    driveId: doc.driveId,
    title: doc.title,
    officeId: doc.officeId,
    folderPath: doc.folderPath,
    mimeType: doc.mimeType,
    link: doc.link,
    modifiedAt: doc.modifiedAt,
    syncRunId: runId,
    ...state,
  };
  return db.knowledgeDocument.upsert({
    where: { source_driveFileId: { source: doc.source, driveFileId: doc.driveFileId } },
    create: { source: doc.source, driveFileId: doc.driveFileId, ...fields },
    update: fields,
    select: { id: true },
  });
}
