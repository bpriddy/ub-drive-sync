/**
 * corpus.ts — which files of a shared drive are in a knowledge corpus (UB
 * D49, gcp-universal-backend#277).
 *
 * A corpus is a curated set of documents UB indexes and serves because no
 * other service holds them. It is configured, never discovered:
 *
 *   KNOWLEDGE_CORPORA = JSON array of
 *     { source, driveId, folders: { <folderId>: <office name> | null },
 *       excludeIds?: [<fileId>, …] }
 *
 * - `folders` are the folders whose files (at any depth) are in the corpus,
 *   each with the UB office it belongs to; null is the global folder. A file
 *   outside them (the drive's root, a folder not listed) is out.
 * - `excludeIds` takes single files out by id, for a document that is about
 *   one person rather than a policy.
 * - A source's title rules (below) take out whole kinds of document. For the
 *   HR handbook: hiring-side material (offer and contract templates, briefs,
 *   approval processes, job descriptions, the performance-improvement
 *   process) and documents about people (directories, org charts).
 *
 * Ids live in the environment, not here: this repository is public, so it
 * names no file, folder or person.
 */
import { z } from 'zod';
import type { DriveFolderRec } from '../drive/client';
import type { TraversedFile } from '../drive/types';

export const CorpusSchema = z
  .object({
    source: z.string().regex(/^[a-z][a-z0-9_]*$/, 'a corpus key is lower snake case'),
    driveId: z.string().min(1),
    folders: z
      .record(z.string().min(1), z.string().min(1).nullable())
      .refine((f) => Object.keys(f).length > 0, 'a corpus needs at least one folder'),
    excludeIds: z.array(z.string().min(1)).default([]),
  })
  .strict();

export type Corpus = z.infer<typeof CorpusSchema>;

/** Parse KNOWLEDGE_CORPORA. Throws on anything malformed: a bad corpus must not index. */
export function parseCorpora(raw: string | undefined): Corpus[] {
  if (!raw || raw.trim() === '') return [];
  const corpora = z.array(CorpusSchema).parse(JSON.parse(raw));
  const seen = new Set<string>();
  for (const c of corpora) {
    if (seen.has(c.source)) throw new Error(`KNOWLEDGE_CORPORA lists "${c.source}" twice`);
    seen.add(c.source);
  }
  return corpora;
}

/**
 * Kinds of document a source never indexes, by title. Titles in the drive use
 * hyphens and spaces alike, so each rule allows either.
 */
export const EXCLUDED_TITLES: Record<string, RegExp[]> = {
  hr_handbook: [
    /\boffers?\b/i, // offer letters, offer templates, the offer approval process
    /\bcontracts?\b/i,
    /\btemplates?\b/i,
    /\bbriefs?\b/i, // hiring and recruiting briefs
    /\bapprovals?\b/i,
    /\brecruit(ing|ment|er)?\b/i,
    /\bhiring[- ]process\b/i,
    /\bjob[- ]descriptions?\b|\bjd\b|\bcore[- ]competenc/i,
    /\bperformance[- ]improvement\b|\bpip\b/i,
    /\bwho['’]?s[- ]who\b|\borg[- ]charts?\b|\bdirectory\b/i,
    /\bexception[- ]letter\b/i,
  ],
};

export type SkipReason = 'outside_folders' | 'excluded_id' | 'excluded_title';

export interface SelectedFile {
  file: TraversedFile;
  /** The UB office name of the configured folder it is under; null is global. */
  officeName: string | null;
  /** Folder names from the configured folder down to the file's own folder. */
  folderPath: string;
}

export interface Selection {
  selected: SelectedFile[];
  skipped: Array<{ file: TraversedFile; reason: SkipReason }>;
}

/**
 * Split a drive's files into the corpus and the rest. `folders` is every
 * folder of the drive (listAllFoldersInDrive), used to find which configured
 * folder a file sits under.
 */
export function selectFiles(
  corpus: Corpus,
  folders: readonly DriveFolderRec[],
  files: readonly TraversedFile[],
): Selection {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const titleRules = EXCLUDED_TITLES[corpus.source] ?? [];
  const excludedIds = new Set(corpus.excludeIds);
  const out: Selection = { selected: [], skipped: [] };

  for (const file of files) {
    const home = configuredAncestor(corpus, byId, file.parents?.[0] ?? null);
    if (home === null) {
      out.skipped.push({ file, reason: 'outside_folders' });
    } else if (excludedIds.has(file.id) || excludedIds.has(file.shortcutTarget?.id ?? '')) {
      out.skipped.push({ file, reason: 'excluded_id' });
    } else if (titleRules.some((rule) => rule.test(file.name))) {
      out.skipped.push({ file, reason: 'excluded_title' });
    } else {
      out.selected.push({
        file,
        officeName: corpus.folders[home.folderId] ?? null,
        folderPath: home.path.join(' / '),
      });
    }
  }
  return out;
}

/** The configured folder a folder is (or sits under), and the names down to it. */
function configuredAncestor(
  corpus: Corpus,
  byId: ReadonlyMap<string, DriveFolderRec>,
  folderId: string | null,
): { folderId: string; path: string[] } | null {
  const names: string[] = [];
  const visited = new Set<string>();
  let id = folderId;
  while (id !== null && !visited.has(id)) {
    visited.add(id);
    const folder = byId.get(id);
    if (folder) names.unshift(folder.name);
    if (Object.hasOwn(corpus.folders, id)) return { folderId: id, path: names };
    id = folder?.parentId ?? null;
  }
  return null;
}

const NATIVE_LINKS: Record<string, string> = {
  'application/vnd.google-apps.document': 'https://docs.google.com/document/d/',
  'application/vnd.google-apps.presentation': 'https://docs.google.com/presentation/d/',
  'application/vnd.google-apps.spreadsheet': 'https://docs.google.com/spreadsheets/d/',
};

/** The link a passage cites: the file itself, or a shortcut's target. */
export function linkOf(file: TraversedFile): string {
  const id = file.shortcutTarget?.id ?? file.id;
  const mime = file.shortcutTarget?.mimeType ?? file.mimeType;
  const native = NATIVE_LINKS[mime];
  return native ? `${native}${id}` : `https://drive.google.com/file/d/${id}/view`;
}
