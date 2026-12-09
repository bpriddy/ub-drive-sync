/**
 * drive/listing-pages.ts — the flat listings, one files.list page at a time
 * (gcp-universal-backend D54, ub-drive-sync#115 item H).
 *
 * listSharedDriveFiles (client.ts) and listSubtreeFiles (subtree.ts) return a
 * drive's whole listing as one array; on a big drive that array is most of
 * the job's memory (Diageo NYC peaked at 1.45 GB of 2 GiB). These generators
 * make the same calls and build the same TraversedFiles, but yield each page
 * as it arrives, so a caller that writes pages out (the backfill queue,
 * backfill/queue-listing.ts) holds one page at a time.
 *
 * What still grows with the drive: the subtree listing's folder map (one
 * entry per folder, as listSubtreeFiles holds) and the set of file ids seen
 * (as listDriveFilesFlat keeps, so an id listed twice is yielded once).
 */

import type { drive_v3 } from 'googleapis';
import {
  driveClient,
  FlatListingUnavailableError,
  flatFileFields,
  fileFields,
  LIST_PAGE_SIZE,
  listAllFoldersInDrive,
  photoTaken,
  runThroughDriveLimiter,
  type FlatListOptions,
} from './client';
import { contentMarkers } from './file-markers';
import {
  buildTreeFromFlat,
  makeReach,
  MAX_DEPTH,
  subtreeParentPaths,
  type ParentMapStats,
} from './folder-tree';
import { withTransientRetry } from './retry';
import type { TraversedFile } from './types';

const NOT_FOLDERS = 'trashed = false and mimeType != "application/vnd.google-apps.folder"';

/** The TraversedFile listSharedDriveFiles and listSubtreeFiles build, at `path`. */
function toTraversedFile(f: drive_v3.Schema$File, path: string): TraversedFile {
  return {
    id: f.id!,
    name: f.name!,
    mimeType: f.mimeType!,
    ...(f.parents ? { parents: f.parents } : {}),
    path,
    modifiedTime: f.modifiedTime ?? null,
    modifiedByEmail: f.lastModifyingUser?.emailAddress ?? null,
    createdTime: f.createdTime ?? null,
    ...photoTaken(f),
    size: f.size ? Number(f.size) : null,
    isFolder: false,
    ...(f.shortcutDetails?.targetId && f.shortcutDetails?.targetMimeType
      ? {
          shortcutTarget: {
            id: f.shortcutDetails.targetId,
            mimeType: f.shortcutDetails.targetMimeType,
          },
        }
      : {}),
    ...contentMarkers(f),
  };
}

/**
 * listSharedDriveFiles, page by page: the same request (fileFields(), the
 * limiter without a transient retry, `orderBy` default 'createdTime asc'), the
 * same files (path = name) in the same order. A page Drive returns empty is
 * skipped; `maxFiles` cuts the last page short.
 */
export async function* listSharedDriveFilePages(
  driveId: string,
  options: FlatListOptions = {},
): AsyncGenerator<TraversedFile[]> {
  const client = await driveClient();
  const maxFiles = options.maxFiles ?? null;
  const orderBy = options.orderBy ?? 'createdTime asc';
  let listed = 0;
  let pageToken: string | undefined;
  do {
    const res = await runThroughDriveLimiter(() =>
      client.files.list({
        corpora: 'drive',
        driveId,
        q: NOT_FOLDERS,
        orderBy,
        fields: `nextPageToken, files(${fileFields()})`,
        pageSize: LIST_PAGE_SIZE,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        ...(pageToken ? { pageToken } : {}),
      }),
    );
    const page: TraversedFile[] = [];
    for (const f of res.data.files ?? []) {
      if (!f.id || !f.name || !f.mimeType) continue;
      page.push(toTraversedFile(f, f.name));
      if (maxFiles !== null && listed + page.length >= maxFiles) break;
    }
    listed += page.length;
    if (page.length > 0) yield page;
    if (maxFiles !== null && listed >= maxFiles) return;
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
}

/**
 * listDriveFilesFlat, page by page: the same request (flatFileFields(), a
 * transient retry around the limiter, createdTime order), each page filtered
 * by `keep` and an id seen before dropped. Pages `keep` empties are skipped.
 */
async function* listDriveFilePagesFlat(
  driveId: string,
  keep: (file: drive_v3.Schema$File) => boolean,
): AsyncGenerator<drive_v3.Schema$File[]> {
  const client = await driveClient();
  const seen = new Set<string>();
  let pageToken: string | undefined;
  do {
    const res = await withTransientRetry(() =>
      runThroughDriveLimiter(() =>
        client.files.list({
          corpora: 'drive',
          driveId,
          q: NOT_FOLDERS,
          orderBy: 'createdTime',
          fields: `nextPageToken, files(${flatFileFields()})`,
          pageSize: LIST_PAGE_SIZE,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
          ...(pageToken ? { pageToken } : {}),
        }),
      ),
    );
    const page: drive_v3.Schema$File[] = [];
    for (const f of res.data.files ?? []) {
      if (f.id && seen.has(f.id)) continue;
      if (f.id) seen.add(f.id);
      if (keep(f)) page.push(f);
    }
    if (page.length > 0) yield page;
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
}

export interface SubtreePagesOptions {
  /**
   * Called once the folder sweep is done, with the parent-map counters; the
   * file sweep keeps updating the same object, so read it after the last page.
   */
  onStats?: (stats: ParentMapStats) => void;
}

/**
 * listSubtreeFiles, page by page: the folder sweep first (the whole drive's
 * folders, to build the parent map and the breadcrumb paths), then the file
 * sweep, each page cut to the root's subtree as it arrives. The same files
 * with the same paths as listSubtreeFiles, in listing order.
 *
 * Throws FlatListingUnavailableError before any page when the folder listing
 * does not hold the root, as listSubtreeFiles does.
 */
export async function* listSubtreeFilePages(
  rootId: string,
  rootLabel: string,
  driveId: string,
  options: SubtreePagesOptions = {},
): AsyncGenerator<TraversedFile[]> {
  const flatFolders = await listAllFoldersInDrive(driveId);
  if (rootId !== driveId && !flatFolders.some((f) => f.id === rootId)) {
    throw new FlatListingUnavailableError('root folder is not in the drive listing');
  }
  const folders = buildTreeFromFlat(rootId, rootLabel, flatFolders);
  const parentPathOf = subtreeParentPaths(rootId, rootLabel, folders);
  const reach = makeReach(rootId, driveId, flatFolders);
  const stats: ParentMapStats = {
    in_scope: 0,
    out_of_scope: 0,
    orphans: 0,
    multi_parent: 0,
    depth_cap: folders.filter((f) => f.depth > MAX_DEPTH).length,
  };
  options.onStats?.(stats);

  const keep = (f: drive_v3.Schema$File): boolean => {
    if (!f.id || !f.name || !f.mimeType) return false;
    if ((f.parents?.length ?? 0) > 1) stats.multi_parent++;
    const parentId = f.parents?.[0];
    if (parentPathOf(parentId) !== null) {
      stats.in_scope++;
      return true;
    }
    const r = reach(parentId);
    if (r === 'out') stats.out_of_scope++;
    else if (r === 'orphan') stats.orphans++;
    // 'in' here means beneath the depth cap: not listed, as in traverseFolder.
    return false;
  };
  for await (const raw of listDriveFilePagesFlat(driveId, keep)) {
    yield raw.map((f) => toTraversedFile(f, `${parentPathOf(f.parents?.[0])} / ${f.name}`));
  }
}
