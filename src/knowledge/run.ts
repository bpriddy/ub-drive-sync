/**
 * run.ts — `index-knowledge` wired to Drive, the extractors, the embedder and
 * UB's database (UB D49). The logic is in index-run.ts.
 */
import { config } from '../config';
import { prisma } from '../prisma';
import { embedTexts } from '../ai/embed';
import { listAllFoldersInDrive, listSharedDriveFiles } from '../drive/client';
import { extractText } from '../drive/extract';
import { parseCorpora } from './corpus';
import { runKnowledgeIndex, type IndexReport } from './index-run';
import { PrismaKnowledgeStore } from './prisma-store';

export async function indexKnowledge(opts: {
  source: string;
  confirm: boolean;
}): Promise<IndexReport> {
  const corpus = parseCorpora(config.KNOWLEDGE_CORPORA).find((c) => c.source === opts.source);
  if (!corpus) {
    throw new Error(`KNOWLEDGE_CORPORA has no corpus "${opts.source}"`);
  }
  return runKnowledgeIndex(
    corpus,
    {
      listFolders: (driveId) => listAllFoldersInDrive(driveId),
      listFiles: (driveId) => listSharedDriveFiles(driveId),
      extract: extractText,
      embed: embedTexts,
      store: new PrismaKnowledgeStore(prisma),
    },
    { confirm: opts.confirm },
  );
}
