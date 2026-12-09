// Part of the backfill engine (see index.ts). Extracted verbatim from the
// former scripts/backfill.ts monolith — behavior-preserving reorganization.
import {
  isListingUnavailableError,
  LIST_PAGE_SIZE,
  listingFailureCause,
  listSharedDriveFiles,
  probeFolder,
} from '../drive/client';
import { listSharedDriveFilePages, listSubtreeFilePages } from '../drive/listing-pages';
import type { ParentMapStats } from '../drive/folder-tree';
import { listSubtreeFiles } from '../drive/subtree';
import { traverseFolder } from '../drive/traversal';
import { log } from '../scan/output';
import type { TraversedFile } from '../drive/types';

// ── Phase 1: gather all files ───────────────────────────────────────────────

export async function gatherFilesAuto(
  folderId: string,
  label: string,
  newestFirst: boolean,
): Promise<TraversedFile[]> {
  const probe = await probeFolder(folderId);
  if (probe.isSharedDriveRoot && probe.driveId) {
    log(`  Folder type: shared drive root (driveId=${probe.driveId})`);
    log(`  Using FLAT list (orderBy=createdTime ${newestFirst ? 'desc' : 'asc'})…`);
    return listSharedDriveFiles(probe.driveId, {
      orderBy: newestFirst ? 'createdTime desc' : 'createdTime asc',
    });
  }
  log(`  Folder type: folder inside drive (driveId=${probe.driveId ?? 'My Drive'})`);
  if (probe.driveId) {
    // A folder inside a shared drive: list the drive flat and cut this
    // folder's subtree out, instead of one files.list per folder. Paths
    // match the recursive walk's. A refused drive listing (the bot can hold
    // a folder share without drive membership) falls back to the walk.
    log('  Using FLAT list of the drive, cut to this folder…');
    try {
      const { files, depthCapHits, stats } = await listSubtreeFiles(folderId, label, probe.driveId);
      log(
        `  Parent map (files): in_scope=${stats.in_scope} out_of_scope=${stats.out_of_scope} orphans=${stats.orphans} multi_parent=${stats.multi_parent} depth_cap=${stats.depth_cap}`,
      );
      if (depthCapHits > 0)
        log(`  ⚠ ${depthCapHits} subfolder(s) past depth cap — files beneath NOT listed`);
      return sortByCreatedTime(files, newestFirst);
    } catch (err) {
      if (!isListingUnavailableError(err)) throw err;
      log(
        `  ⚠ flat listing unavailable (${listingFailureCause(err)}) — falling back to the recursive walk`,
      );
    }
  }
  log('  Using RECURSIVE walk…');
  return gatherFilesRecursive(folderId, label, newestFirst);
}

export async function gatherFilesRecursive(
  folderId: string,
  label: string,
  newestFirst: boolean,
): Promise<TraversedFile[]> {
  const files: TraversedFile[] = [];
  let folderCount = 0;
  let subfolderErrors = 0;
  let depthCapHits = 0;
  let lastTick = Date.now();
  let lastPath = '';
  const isTTY = process.stdout.isTTY === true;
  const tick = (): void => {
    if (!isTTY) return;
    const now = Date.now();
    if (now - lastTick < 250) return;
    lastTick = now;
    const pathTail = lastPath.length > 40 ? '…' + lastPath.slice(-40) : lastPath;
    const line = `  Listing files…  ${files.length} files, ${folderCount} folders   ${pathTail}`;
    process.stdout.write('\r' + line.padEnd(100).slice(0, 100));
  };
  for await (const f of traverseFolder(folderId, label, {
    onFolderError: () => {
      subfolderErrors++;
    },
    onDepthCap: () => {
      depthCapHits++;
    },
  })) {
    if (f.isFolder) {
      folderCount++;
      lastPath = f.path;
    } else {
      files.push(f);
    }
    tick();
  }
  if (isTTY) process.stdout.write('\r' + ' '.repeat(100) + '\r');
  if (subfolderErrors > 0) log(`  ⚠ ${subfolderErrors} subfolder(s) unreadable (skipped)`);
  if (depthCapHits > 0)
    log(`  ⚠ ${depthCapHits} subfolder(s) past depth cap — files beneath NOT listed`);
  return sortByCreatedTime(files, newestFirst);
}

// ── Phase 1, page by page (D54, ub-drive-sync#115 item H) ──────────────────
//
// The same listing as gatherFilesAuto, yielded a page at a time for the
// backfill queue's page writer (queue-listing.ts), so the whole drive is never
// held at once. Two differences, neither of which changes a file's day:
//   - Always oldest first (createdTime asc): the queue dates every file, so
//     the listing's direction does not matter to it.
//   - No final sort. The flat listings already come in createdTime order
//     (the sort only settled ties); the walk's pages come depth-first, so
//     files of one day can be queued in a different order than
//     gatherFilesAuto's.

/** Files per page from the recursive walk, which has no pages of its own. */
const WALK_PAGE_FILES = LIST_PAGE_SIZE;

/**
 * gatherFilesAuto, one page at a time: a shared-drive root is listed flat; a
 * folder inside a shared drive gets the drive's folder map first, then the
 * drive's file pages cut to its subtree; a My Drive folder, or a refused
 * drive listing, is walked. A refusal after the first page has been yielded
 * is rethrown, not walked: the caller has already used those pages.
 */
export async function* gatherFilePagesAuto(
  folderId: string,
  label: string,
): AsyncGenerator<TraversedFile[]> {
  const probe = await probeFolder(folderId);
  if (probe.isSharedDriveRoot && probe.driveId) {
    log(`  Folder type: shared drive root (driveId=${probe.driveId})`);
    log('  Using FLAT list, page by page (orderBy=createdTime asc)…');
    yield* listSharedDriveFilePages(probe.driveId, { orderBy: 'createdTime asc' });
    return;
  }
  log(`  Folder type: folder inside drive (driveId=${probe.driveId ?? 'My Drive'})`);
  if (probe.driveId) {
    log('  Using FLAT list of the drive, cut to this folder, page by page…');
    let yielded = false;
    let stats: ParentMapStats | null = null;
    try {
      for await (const page of listSubtreeFilePages(folderId, label, probe.driveId, {
        onStats: (s) => {
          stats = s;
        },
      })) {
        yielded = true;
        yield page;
      }
      const s = stats as ParentMapStats | null;
      if (s) {
        log(
          `  Parent map (files): in_scope=${s.in_scope} out_of_scope=${s.out_of_scope} orphans=${s.orphans} multi_parent=${s.multi_parent} depth_cap=${s.depth_cap}`,
        );
        if (s.depth_cap > 0)
          log(`  ⚠ ${s.depth_cap} subfolder(s) past depth cap — files beneath NOT listed`);
      }
      return;
    } catch (err) {
      if (yielded || !isListingUnavailableError(err)) throw err;
      log(
        `  ⚠ flat listing unavailable (${listingFailureCause(err)}) — falling back to the recursive walk`,
      );
    }
  }
  log('  Using RECURSIVE walk, page by page…');
  yield* gatherFilePagesRecursive(folderId, label);
}

/** gatherFilesRecursive's walk, in pages of WALK_PAGE_FILES, in walk order. */
async function* gatherFilePagesRecursive(
  folderId: string,
  label: string,
): AsyncGenerator<TraversedFile[]> {
  let page: TraversedFile[] = [];
  let subfolderErrors = 0;
  let depthCapHits = 0;
  for await (const f of traverseFolder(folderId, label, {
    onFolderError: () => {
      subfolderErrors++;
    },
    onDepthCap: () => {
      depthCapHits++;
    },
  })) {
    if (f.isFolder) continue;
    page.push(f);
    if (page.length >= WALK_PAGE_FILES) {
      yield page;
      page = [];
    }
  }
  if (page.length > 0) yield page;
  if (subfolderErrors > 0) log(`  ⚠ ${subfolderErrors} subfolder(s) unreadable (skipped)`);
  if (depthCapHits > 0)
    log(`  ⚠ ${depthCapHits} subfolder(s) past depth cap — files beneath NOT listed`);
}

/** In place, by createdTime (missing = epoch); stable, so ties keep listing order. */
function sortByCreatedTime(files: TraversedFile[], newestFirst: boolean): TraversedFile[] {
  files.sort((a, b) => {
    const at = a.createdTime ? new Date(a.createdTime).getTime() : 0;
    const bt = b.createdTime ? new Date(b.createdTime).getTime() : 0;
    return newestFirst ? bt - at : at - bt;
  });
  return files;
}
