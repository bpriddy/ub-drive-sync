/**
 * PrismaKnowledgeStore's real SQL against a throwaway Postgres: passages with
 * pgvector embeddings, replaced on re-index, kept on an unchanged file,
 * dropped on a failure and on removal, and the run's sync_runs row. Skipped
 * unless KNOWLEDGE_PG_URL points at a disposable database with the gub-schemas
 * schema pushed, e.g.
 *
 *   docker run --rm -d --name k-pg -p 55443:5432 -e POSTGRES_PASSWORD=password pgvector/pgvector:pg16
 *   psql postgresql://postgres:password@localhost:55443/postgres -c 'CREATE EXTENSION vector'
 *   DATABASE_URL=postgresql://postgres:password@localhost:55443/postgres npx prisma db push --skip-generate
 *   KNOWLEDGE_PG_URL=postgresql://postgres:password@localhost:55443/postgres npx vitest run prisma-store.pg
 *
 * Never point it at a shared database: it deletes every knowledge row.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const PG_URL = vi.hoisted(() => {
  const url = process.env['KNOWLEDGE_PG_URL'];
  if (url) process.env['DATABASE_URL'] = url;
  return url;
});

vi.mock('../../config', () => ({ config: {} }));

import { prisma } from '../../prisma';
import { PrismaKnowledgeStore } from '../prisma-store';
import type { DocumentInput, IndexReport } from '../index-run';

const DIM = 1536;
const unit = (i: number) => Array.from({ length: DIM }, (_, j) => (j === i ? 1 : 0));

const doc: DocumentInput = {
  source: 'ci_corpus',
  driveFileId: 'file-1',
  driveId: 'drive-1',
  title: 'A policy',
  officeId: null,
  folderPath: 'Global',
  mimeType: 'application/pdf',
  link: 'https://drive.google.com/file/d/file-1/view',
  modifiedAt: new Date('2026-11-01T00:00:00Z'),
};

describe.skipIf(!PG_URL)('PrismaKnowledgeStore (Postgres)', () => {
  const store = new PrismaKnowledgeStore(prisma);
  let runId: string;

  beforeAll(async () => {
    await prisma.$connect();
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    await prisma.knowledgeChunk.deleteMany({});
    await prisma.knowledgeDocument.deleteMany({});
    runId = await store.startRun('ci_corpus');
  });

  async function passages() {
    return prisma.$queryRaw<
      Array<{ ord: number; locator: string | null; model: string; nearest: number }>
    >`
      SELECT c.ord, c.locator, c.model, (c.embedding <=> ${`[${unit(0).join(',')}]`}::vector) AS nearest
      FROM knowledge_chunks c JOIN knowledge_documents d ON d.id = c.document_id
      WHERE d.source = 'ci_corpus' ORDER BY c.ord`;
  }

  it('writes a document and its passages with vectors, and replaces them on re-index', async () => {
    await store.indexed(
      doc,
      'hash-1',
      [
        { ord: 0, locator: 'p. 1', text: 'First.', embedding: unit(0) },
        { ord: 1, locator: 'p. 2', text: 'Second.', embedding: unit(1) },
      ],
      runId,
    );
    let rows = await passages();
    expect(rows.map((r) => [r.ord, r.locator, r.model])).toEqual([
      [0, 'p. 1', 'gemini-embedding-001@1536'],
      [1, 'p. 2', 'gemini-embedding-001@1536'],
    ]);
    expect(rows[0]!.nearest).toBeCloseTo(0);
    expect(rows[1]!.nearest).toBeCloseTo(1);

    await store.indexed(
      doc,
      'hash-2',
      [{ ord: 0, locator: null, text: 'Only.', embedding: unit(2) }],
      runId,
    );
    rows = await passages();
    expect(rows).toHaveLength(1);
    const row = await prisma.knowledgeDocument.findFirstOrThrow({ where: { source: 'ci_corpus' } });
    expect(row).toMatchObject({
      contentHash: 'hash-2',
      error: null,
      removedAt: null,
      syncRunId: runId,
    });
    expect(row.indexedAt).not.toBeNull();
  });

  it('keeps passages on an unchanged file and drops them on a failure', async () => {
    await store.indexed(
      doc,
      'hash-1',
      [{ ord: 0, locator: null, text: 'A.', embedding: unit(0) }],
      runId,
    );
    await store.unchanged({ ...doc, title: 'A renamed policy' }, runId);
    expect(await passages()).toHaveLength(1);
    expect((await prisma.knowledgeDocument.findFirstOrThrow()).title).toBe('A renamed policy');

    await store.failed(doc, 'skip: unsupported_mime', runId);
    expect(await passages()).toHaveLength(0);
    expect(await prisma.knowledgeDocument.findFirstOrThrow()).toMatchObject({
      error: 'skip: unsupported_mime',
      contentHash: null,
      indexedAt: null,
    });
  });

  it('marks removed files and drops their passages', async () => {
    await store.indexed(
      doc,
      'hash-1',
      [{ ord: 0, locator: null, text: 'A.', embedding: unit(0) }],
      runId,
    );
    await store.removed('ci_corpus', ['file-1'], runId);
    expect(await passages()).toHaveLength(0);
    expect((await prisma.knowledgeDocument.findFirstOrThrow()).removedAt).not.toBeNull();
  });

  it('closes the run with its counts', async () => {
    const report: IndexReport = {
      source: 'ci_corpus',
      confirm: true,
      listed: 5,
      selected: 3,
      skipped: { outside_folders: 1, excluded_id: 0, excluded_title: 1 },
      unchangedByDate: 1,
      unchangedByText: 0,
      indexed: 2,
      failed: 0,
      removed: 0,
      passages: 4,
      unknownOffices: [],
    };
    await store.finishRun(runId, report);
    const run = await prisma.syncRun.findUniqueOrThrow({ where: { id: runId } });
    expect(run).toMatchObject({
      source: 'knowledge:ci_corpus',
      status: 'success',
      totalScanned: 5,
      updated: 2,
      unchanged: 1,
      skipped: 2,
    });
  });
});
