/**
 * drive.client.ts — Google Drive API client.
 *
 * Auth: bot-user OAuth via the 'drive' row in `bot_credentials`. The
 * Drive bot is authorized once via gub-admin Settings → Sync Credentials;
 * its refresh token persists in the DB and `buildBotOAuthClient` mints
 * short-lived access tokens at sync time. No SA, no Domain-Wide
 * Delegation, no impersonation chain.
 *
 * The earlier Path A (legacy key-file SA) and Path B (STS impersonation
 * chain) were rejected as part of the auth-no-DWD migration — see
 * docs/proposals/auth-no-dwd.md for the parent decision and
 * docs/proposals/bot-oauth-design.md for how the bot is provisioned.
 *
 * Bot user setup:
 *   1. Provision the Drive bot OAuth client + bot user out-of-band
 *      (per docs/proposals/bot-oauth-design.md setup runbook).
 *   2. Share each Drive folder the sync needs to read with
 *      <drive-bot>@<domain> (whatever the bot user is named).
 *   3. Authorize via gub-admin Settings → Sync Credentials → click
 *      Authorize on the 'drive' row.
 *
 * Until the bot is authorized, every public function in this module
 * throws `BotCredentialsMissingError` from `buildBotOAuthClient` with a
 * pointer to the Settings page.
 */

import { google, type drive_v3 } from 'googleapis';
import { Readable } from 'stream';
import { config } from '../config';
import { logger } from '../logger';
import { jitteredDelayMs } from '../backoff';
import { isRateLimitError, RequestTimeoutError, withTransientRetry } from './retry';
import { buildBotOAuthClient } from '../workspace';
import { contentMarkers } from './file-markers';
import { StartRatePacer } from './pacing';
import { currentPriority } from '../sched/context';
import type { LimitsObserver } from '../sched/types';
import { limits, limitsObserver, type Aimd } from '../limits';

// Re-exported: the classifier lives in the config-free ./retry so the scan
// core can classify a failure without the client's auth imports.
export { isRateLimitError };

const DRIVE_READONLY_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

// ── Proactive rate limiting ──────────────────────────────────────────────────
//
// Drive API enforces a per-user request rate (12,000 / min per user per
// project; real-world enforcement is often tighter: bot user quotas,
// sliding-window edges, other processes sharing the bot user). The backfill
// engine bursts paginated `files.list` calls back-to-back at the start of
// every Job execution, and a day's file workers each fire metadata and media
// calls; at an unconstrained burst these trip a 403 `userRateLimitExceeded`.
//
// Proactive throttle (this) is the right pattern, not reactive retry: every
// Drive API call site funnels through the process limiter, which
//   - paces call STARTS at `callsPerSec` (a StartRatePacer: the start slot
//     is reserved synchronously and not held for the call's duration), and
//   - caps calls in flight at `maxInFlight`.
// Before D54 the limiter held its slot for the whole call and then waited
// out the interval, so no two Drive calls ever overlapped (ub-drive-sync#115).
//
// A caller takes its in-flight slot first, then its start slot, so start
// reservations never pile up behind a full in-flight cap.

/** Rate-limit retries, as before: 5 attempts, jittered 2 s → 4 s → 8 s → 16 s (cap 30 s). */
const DRIVE_MAX_ATTEMPTS = 5;

export interface DriveLimiterOptions {
  callsPerSec: number;
  maxInFlight: number;
  /** Each call that succeeds. The adaptive controller (D54 B) wires this. */
  onSuccess?: () => void;
  /** Each attempt that is rate-limited, retried or not. */
  onRateLimited?: () => void;
  /** Measurement hooks: `acquired` once a call may start, `released` when it ends. */
  observer?: LimitsObserver;
}

export class DriveRateLimiter {
  private readonly pacer: StartRatePacer;
  private maxInFlight: number;
  private active = 0;
  private pending = 0;
  /** FIFO of callers waiting for an in-flight slot. */
  private readonly slotWaiters: Array<() => void> = [];
  private readonly endListeners = new Set<() => void>();

  constructor(private readonly o: DriveLimiterOptions) {
    this.pacer = new StartRatePacer(o.callsPerSec);
    this.maxInFlight = clampInFlight(o.maxInFlight);
  }

  /** Calls running now (each holds an in-flight slot). */
  get inFlight(): number {
    return this.active;
  }

  /** Callers waiting for an in-flight slot or for their start slot. */
  get waiting(): number {
    return this.pending;
  }

  /** The in-flight cap now. */
  get maxCallsInFlight(): number {
    return this.maxInFlight;
  }

  /** How long a call starting now would wait for its start slot (0: at once). Reserves nothing. */
  delayUntilNextMs(): number {
    return this.pacer.delayUntilNextMs();
  }

  /** Call `fn` when a call's start slot comes up, in that caller's async context. */
  onCallStart(fn: () => void): () => void {
    return this.pacer.onStart(fn);
  }

  /** Call `fn` when a call ends and frees its in-flight slot. */
  onCallEnd(fn: () => void): () => void {
    this.endListeners.add(fn);
    return () => {
      this.endListeners.delete(fn);
    };
  }

  /**
   * Change the in-flight cap. Raising it starts waiting callers at once;
   * lowering it lets running calls finish and holds new ones until the
   * count drops below the new cap.
   */
  setMaxInFlight(n: number): void {
    this.maxInFlight = clampInFlight(n);
    this.wakeWaiters();
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    // Defense in depth: even with pacing, transient quota throttles can
    // slip through. Retry rate-limit errors with jittered exponential
    // backoff; during the backoff the call gives up its in-flight slot, and
    // takes a fresh one (and a fresh start slot) before trying again.
    // Non-rate-limit errors propagate immediately.
    for (let attempt = 1; ; attempt++) {
      await this.acquire();
      try {
        const result = await fn();
        this.o.onSuccess?.();
        return result;
      } catch (err) {
        if (!isRateLimitError(err)) throw err;
        this.o.onRateLimited?.();
        if (attempt >= DRIVE_MAX_ATTEMPTS) throw err;
      } finally {
        this.release();
      }
      const backoffMs = jitteredDelayMs(Math.min(2000 * Math.pow(2, attempt - 1), 30_000));
      logger.warn(
        { attempt, MAX_ATTEMPTS: DRIVE_MAX_ATTEMPTS, backoffMs },
        '[drive.client] rate-limited despite pacing — backing off and retrying',
      );
      await new Promise((resolve) => setTimeout(resolve, backoffMs));
    }
  }

  private async acquire(): Promise<void> {
    const waitStart = Date.now();
    this.pending++;
    try {
      if (this.active < this.maxInFlight && this.slotWaiters.length === 0) this.active++;
      else await new Promise<void>((resolve) => this.slotWaiters.push(resolve));
      await this.pacer.acquire();
    } finally {
      this.pending--;
    }
    this.o.observer?.acquired('drive', Date.now() - waitStart, 1, currentPriority());
  }

  private release(): void {
    this.active--;
    this.o.observer?.released('drive', 1);
    this.wakeWaiters();
    for (const fn of this.endListeners) fn();
  }

  /** Hand free in-flight slots to waiters, in arrival order. */
  private wakeWaiters(): void {
    while (this.active < this.maxInFlight && this.slotWaiters.length > 0) {
      this.active++;
      this.slotWaiters.shift()!();
    }
  }
}

function clampInFlight(n: number): number {
  return Math.max(1, Math.floor(n));
}

let driveLimiter: DriveRateLimiter | null = null;

/**
 * The single shared rate limiter for ALL Drive API calls in this process.
 *
 * DRIVE_CALLS_PER_SEC starts/sec and DRIVE_INFLIGHT_INITIAL in flight
 * (defaults 4 and 4: today's safety, conservative against the 12,000/min
 * per-user quota until the D54 trial tunes them). If it still hits the
 * limit, the retry-with-backoff inside .run() absorbs it.
 *
 * Every success and rate limit feeds limits().driveAimd. Only the scheduler
 * subscribes the limiter's cap to it (run-scheduler.ts), so the one-day path
 * keeps its fixed cap.
 *
 * Built on first use, so a test that mocks ./pacing can still load this module.
 * The limits module is loaded on first use too: it reads config.
 */
export function driveLimiterInstance(): DriveRateLimiter {
  driveLimiter ??= new DriveRateLimiter({
    callsPerSec: config.DRIVE_CALLS_PER_SEC ?? 4,
    maxInFlight: config.DRIVE_INFLIGHT_INITIAL ?? 4,
    onSuccess: () => driveAimd()?.onSuccess(),
    onRateLimited: () => driveAimd()?.onRateLimited(),
    observer: limitsObserver(),
  });
  return driveLimiter;
}

/** The shared Drive AIMD, or null where the limits can't load (a unit suite's partial config). */
function driveAimd(): Aimd | null {
  try {
    return limits().driveAimd;
  } catch {
    return null;
  }
}

/**
 * Run a call through the shared limiter (pacing + rate-limit retry) — for
 * Drive-family calls made outside this module, e.g. the Activity query.
 * Compose a transient retry OUTSIDE it, never inside (see ./retry):
 *   withTransientRetry(() => runThroughDriveLimiter(() => call()))
 */
export function runThroughDriveLimiter<T>(fn: () => Promise<T>): Promise<T> {
  return driveLimiterInstance().run(fn);
}

// ── Drive API client (lazy singleton, OAuth-backed) ──────────────────────────

let cachedClient: drive_v3.Drive | null = null;

/**
 * Returns a googleapis Drive client wired to the 'drive' bot's OAuth
 * credentials. Cached after first successful build. The first call does
 * a DB lookup via `buildBotOAuthClient`; subsequent calls reuse the same
 * `OAuth2Client`, which in turn handles access-token refresh internally.
 *
 * Async because the credential lookup hits the DB.
 */
export async function driveClient(): Promise<drive_v3.Drive> {
  if (cachedClient) return cachedClient;

  const auth = await buildBotOAuthClient('drive', [DRIVE_READONLY_SCOPE]);
  logger.info('[drive.client] initialized Drive client (bot-user OAuth)');

  // Service-level gaxios timeout: every metadata/list call aborts after
  // DRIVE_READ_TIMEOUT_MS (gaxios then retries a timed-out GET twice).
  cachedClient = google.drive({ version: 'v3', auth, timeout: config.DRIVE_READ_TIMEOUT_MS });
  return cachedClient;
}

// ── Low-level helpers ────────────────────────────────────────────────────────

/** Fields we always request on a file. */
export const FILE_FIELDS =
  'id,name,mimeType,parents,modifiedTime,createdTime,imageMediaMetadata(time),size,lastModifyingUser(emailAddress,displayName),shortcutDetails(targetId,targetMimeType)';

/**
 * A photo's capture time as ISO 8601, from Drive's EXIF-style
 * `imageMediaMetadata.time` ("2019:06:01 12:30:00", no timezone: read as UTC).
 * Spread into a TraversedFile; empty when Drive gave none or it doesn't parse.
 */
export function photoTaken(f: drive_v3.Schema$File): { imageTakenTime?: string } {
  const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(
    f.imageMediaMetadata?.time ?? '',
  );
  if (!m) return {};
  const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}.000Z`;
  return Number.isNaN(Date.parse(iso)) ? {} : { imageTakenTime: iso };
}

/** Drive's content markers, read by the unchanged-content gate (src/scan/content-gate.ts). */
export const CONTENT_MARKER_FIELDS = 'version,md5Checksum,headRevisionId,trashed';

/**
 * The per-file fields every listing and files.get asks for: FILE_FIELDS, plus
 * the content markers when SKIP_UNCHANGED_CONTENT is on. Off, the request is
 * exactly the one before the gate (and the bootstrap files cache, which
 * stores TraversedFiles, does not grow).
 */
export function fileFields(): string {
  return config.SKIP_UNCHANGED_CONTENT === 'on'
    ? `${FILE_FIELDS},${CONTENT_MARKER_FIELDS}`
    : FILE_FIELDS;
}

/**
 * Items per `files.list` page: the documented maximum. Drive may still
 * return a short or empty page before the end, so every caller follows
 * nextPageToken until it is absent.
 */
export const LIST_PAGE_SIZE = 1000;

/**
 * List immediate children of a folder, following pagination.
 * Includes both files and subfolders. Trashed items excluded.
 */
export async function listFolderChildren(folderId: string): Promise<drive_v3.Schema$File[]> {
  const client = await driveClient();
  const out: drive_v3.Schema$File[] = [];
  let pageToken: string | undefined;
  do {
    const res = await driveLimiterInstance().run(() =>
      client.files.list({
        q: `'${folderId}' in parents and trashed = false`,
        fields: `nextPageToken, files(${fileFields()})`,
        pageSize: LIST_PAGE_SIZE,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        ...(pageToken ? { pageToken } : {}),
      }),
    );
    out.push(...(res.data.files ?? []));
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

/**
 * List the immediate SUBFOLDERS of a folder (folders only, no files),
 * following pagination. Cheaper than listFolderChildren when you only
 * need the folder skeleton — the structure-resolution walk uses this to
 * map an account's campaign topology without pulling file metadata.
 */
export interface SubfolderNode {
  id: string;
  name: string;
}

export async function listSubfolders(folderId: string): Promise<SubfolderNode[]> {
  const client = await driveClient();
  const out: SubfolderNode[] = [];
  let pageToken: string | undefined;
  do {
    const res = await driveLimiterInstance().run(() =>
      client.files.list({
        q: `'${folderId}' in parents and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        fields: 'nextPageToken, files(id,name)',
        pageSize: LIST_PAGE_SIZE,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        ...(pageToken ? { pageToken } : {}),
      }),
    );
    for (const f of res.data.files ?? []) {
      if (f.id && f.name) out.push({ id: f.id, name: f.name });
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

/**
 * HTTP status of a googleapis error, however it is shaped: `code` (the API
 * body's error code), `status` (gaxios) or `response.status`. Undefined for
 * a transport fault, whose `code` is a string such as ECONNRESET.
 */
export function httpStatusOf(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const e = err as { code?: unknown; status?: unknown; response?: { status?: unknown } };
  if (typeof e.code === 'number') return e.code;
  if (typeof e.status === 'number') return e.status;
  if (typeof e.response?.status === 'number') return e.response.status;
  return undefined;
}

/** Every `reason` a googleapis error carries, from either body shape. */
function errorReasons(err: unknown): string[] {
  if (!err || typeof err !== 'object') return [];
  const e = err as {
    errors?: Array<{ reason?: string }>;
    response?: { data?: { error?: { errors?: Array<{ reason?: string }> } } };
  };
  return [...(e.errors ?? []), ...(e.response?.data?.error?.errors ?? [])]
    .map((x) => x.reason ?? '')
    .filter((r) => r !== '');
}

/**
 * A flat drive listing that came back without the root folder in it: the bot
 * sees part of the drive, not this root's subtree. Handled as a refusal.
 */
export class FlatListingUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlatListingUnavailableError';
  }
}

/**
 * The bot was refused a flat drive listing: 404 (no such drive for this
 * user), a 403 that names no limit (for example, not a member of the drive),
 * or a listing without the root in it. The root folder itself may still be
 * shared with the bot, so a root inside the drive falls back to walking it.
 *
 * A 403 whose reason names a limit or a quota (userRateLimitExceeded,
 * dailyLimitExceeded, sharingRateLimitExceeded, quotaExceeded, …) is NOT a
 * refusal: the limiter has already backed off where it could, and a walk
 * would only hit the same limit harder.
 */
export function isListingUnavailableError(err: unknown): boolean {
  if (err instanceof FlatListingUnavailableError) return true;
  const status = httpStatusOf(err);
  if (status === 404) return true;
  if (status !== 403) return false;
  return !errorReasons(err).some((r) => /limit|quota/i.test(r));
}

/** Why a flat listing was unavailable, for a log line: status and reasons only. */
export function listingFailureCause(err: unknown): string {
  if (err instanceof FlatListingUnavailableError) return 'root not in the drive listing';
  return [`HTTP ${httpStatusOf(err) ?? '?'}`, ...errorReasons(err)].join(' ');
}

/**
 * Flat-list EVERY folder in a shared drive in one paginated sweep
 * (`corpora=drive`, mimeType=folder). ONLY valid for shared-drive ids.
 *
 * The recursive folders-only walk (listSubfolders per folder) is O(folders)
 * sequential round-trips — minutes on a big drive. This is O(folders/1000)
 * paginated calls. The caller reconstructs the tree in memory from the
 * `parentId` pointers and cuts out the subtree of any root in the drive
 * (drive/folder-tree.ts). Mirrors listSharedDriveFiles for the folder
 * skeleton.
 *
 * Each page retries transient faults (5xx, dropped sockets): one failed page
 * fails the whole sweep, where a walk would have skipped one subfolder.
 */
export interface DriveFolderRec {
  id: string;
  name: string;
  /** Immediate parent id (shared-drive folders have at most one parent). */
  parentId: string | null;
  /** How many parents Drive listed; parentId is the first. Above 1 is a legacy multi-parent item. */
  parentCount: number;
}

export async function listAllFoldersInDrive(
  driveId: string,
  opts: { onPage?: (totalSoFar: number) => void } = {},
): Promise<DriveFolderRec[]> {
  const client = await driveClient();
  const out: DriveFolderRec[] = [];
  let pageToken: string | undefined;
  do {
    const res = await withTransientRetry(() =>
      driveLimiterInstance().run(() =>
        client.files.list({
          corpora: 'drive',
          driveId,
          q: 'trashed = false and mimeType = "application/vnd.google-apps.folder"',
          fields: 'nextPageToken, files(id,name,parents)',
          pageSize: LIST_PAGE_SIZE,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
          ...(pageToken ? { pageToken } : {}),
        }),
      ),
    );
    for (const f of res.data.files ?? []) {
      if (!f.id || !f.name) continue;
      out.push({
        id: f.id,
        name: f.name,
        parentId: f.parents?.[0] ?? null,
        parentCount: f.parents?.length ?? 0,
      });
    }
    if (opts.onPage) opts.onPage(out.length);
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

/**
 * Detect whether a folderId refers to a SHARED DRIVE ROOT vs a folder
 * inside one (or a folder in personal My Drive).
 *
 * Drive's data model: a shared drive has the same id as its root folder.
 * For `files.get(folderId, fields='id,driveId')`:
 *   - shared-drive root  → driveId === id
 *   - folder in shared drive → driveId !== id (and is present)
 *   - folder in My Drive → driveId is absent
 *
 * Knowing this matters for performance: any folder with a driveId can use
 * `files.list(corpora='drive', driveId=X, orderBy=...)`, which returns the
 * entire drive's contents in one paginated query; a folder inside the drive
 * then cuts its own subtree out in memory (drive/folder-tree.ts). Only a My
 * Drive folder (no driveId) is limited to `'X' in parents` — direct
 * children only — forcing recursive traversal.
 */
export interface SharedDriveProbe {
  isSharedDriveRoot: boolean;
  /** When the folder lives inside a shared drive: the shared drive's id. */
  driveId: string | null;
  /** The mimeType reported by Drive. Should be folder; surfaced for sanity. */
  mimeType: string | null;
}

export async function probeFolder(folderId: string): Promise<SharedDriveProbe> {
  const client = await driveClient();
  const res = await driveLimiterInstance().run(() =>
    client.files.get({
      fileId: folderId,
      fields: 'id,driveId,mimeType',
      supportsAllDrives: true,
    }),
  );
  const id = res.data.id ?? null;
  const driveId = res.data.driveId ?? null;
  const mimeType = res.data.mimeType ?? null;
  return {
    isSharedDriveRoot: !!id && !!driveId && id === driveId,
    driveId,
    mimeType,
  };
}

/**
 * When a drive (or folder) was created: a shared drive's own creation time,
 * else the folder's createdTime. The last fallback for dating a file whose
 * metadata holds no real date (gcp-universal-backend D53). Null when Drive
 * gives neither.
 */
export async function driveStartTime(folderId: string): Promise<string | null> {
  const client = await driveClient();
  const probe = await probeFolder(folderId);
  if (probe.isSharedDriveRoot && probe.driveId) {
    try {
      const res = await driveLimiterInstance().run(() =>
        client.drives.get({ driveId: probe.driveId!, fields: 'createdTime' }),
      );
      if (res.data.createdTime) return res.data.createdTime;
    } catch (err) {
      if (!isListingUnavailableError(err)) throw err;
    }
  }
  const res = await driveLimiterInstance().run(() =>
    client.files.get({ fileId: folderId, fields: 'createdTime', supportsAllDrives: true }),
  );
  return res.data.createdTime ?? null;
}

/**
 * Flat-list every non-folder file in a shared drive, paginated and
 * (optionally) ordered. ONLY valid for shared-drive ids. A folder inside a
 * drive uses listSubtreeFiles (drive/subtree.ts) instead, which lists the
 * drive flat and cuts the folder's subtree out with breadcrumb paths.
 *
 * Used by backfill to skip the recursive walk for shared-drive-root entities.
 * Returns TraversedFile shape with `path = name` (no breadcrumb). The
 * per-file interpret prompt reads that path, so it stays as it is.
 */
export interface FlatListOptions {
  /** Stop after this many files. Use for capped iteration. */
  maxFiles?: number;
  /** `orderBy` value. Default 'createdTime asc' for "oldest first." */
  orderBy?: string;
}

export async function listSharedDriveFiles(
  driveId: string,
  options: FlatListOptions = {},
): Promise<import('./types').TraversedFile[]> {
  const client = await driveClient();
  const out: import('./types').TraversedFile[] = [];
  const maxFiles = options.maxFiles ?? null;
  const orderBy = options.orderBy ?? 'createdTime asc';
  let pageToken: string | undefined;
  do {
    const res = await driveLimiterInstance().run(() =>
      client.files.list({
        corpora: 'drive',
        driveId,
        q: 'trashed = false and mimeType != "application/vnd.google-apps.folder"',
        orderBy,
        fields: `nextPageToken, files(${fileFields()})`,
        pageSize: LIST_PAGE_SIZE,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        ...(pageToken ? { pageToken } : {}),
      }),
    );
    for (const f of res.data.files ?? []) {
      if (!f.id || !f.name || !f.mimeType) continue;
      out.push({
        id: f.id,
        name: f.name,
        mimeType: f.mimeType,
        ...(f.parents ? { parents: f.parents } : {}),
        path: f.name, // flat list has no breadcrumb; degraded vs traversal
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
      });
      if (maxFiles !== null && out.length >= maxFiles) return out;
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

/**
 * Fields for the flat file listing: as before the gate, FILE_FIELDS plus
 * `version` and `md5Checksum` (for a later check of which files really
 * changed); with SKIP_UNCHANGED_CONTENT on, fileFields(), which holds them.
 */
export function flatFileFields(): string {
  return config.SKIP_UNCHANGED_CONTENT === 'on'
    ? fileFields()
    : `${FILE_FIELDS},version,md5Checksum`;
}

/**
 * Flat-list every non-folder file in a shared drive, keeping only the files
 * `keep` accepts. ONLY valid for shared-drive ids. The filter runs page by
 * page, so a small root inside a big drive holds its own files, not the
 * drive's. Each page retries transient faults, as listAllFoldersInDrive does.
 *
 * Ordered by createdTime, which an edit does not change, so a file edited
 * while the sweep pages cannot shift to another page and be listed twice or
 * skipped; an id seen twice is kept once all the same. The caller still
 * sorts (direction, ties).
 */
export async function listDriveFilesFlat(
  driveId: string,
  keep: (file: drive_v3.Schema$File) => boolean,
): Promise<drive_v3.Schema$File[]> {
  const client = await driveClient();
  const out: drive_v3.Schema$File[] = [];
  const seen = new Set<string>();
  let pageToken: string | undefined;
  do {
    const res = await withTransientRetry(() =>
      driveLimiterInstance().run(() =>
        client.files.list({
          corpora: 'drive',
          driveId,
          q: 'trashed = false and mimeType != "application/vnd.google-apps.folder"',
          orderBy: 'createdTime',
          fields: `nextPageToken, files(${flatFileFields()})`,
          pageSize: LIST_PAGE_SIZE,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
          ...(pageToken ? { pageToken } : {}),
        }),
      ),
    );
    for (const f of res.data.files ?? []) {
      if (f.id && seen.has(f.id)) continue;
      if (f.id) seen.add(f.id);
      if (keep(f)) out.push(f);
    }
    pageToken = res.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

/**
 * Fetch one file's metadata (fileFields()) by id. Returns null on 404 /
 * gone — the forward driver treats vanished files as skips (the
 * Activity window may reference items deleted moments later).
 *
 * Retries transient transport faults (5xx, dropped sockets); rate limits
 * are already retried inside the limiter. Anything still failing after
 * that has had sufficient effort spent on it and propagates — callers
 * decide whether to lose the file or fail the run.
 */
export async function getFileMetadata(fileId: string): Promise<drive_v3.Schema$File | null> {
  const client = await driveClient();
  try {
    const res = await withTransientRetry(() =>
      driveLimiterInstance().run(() =>
        client.files.get({ fileId, fields: fileFields(), supportsAllDrives: true }),
      ),
    );
    return res.data;
  } catch (err) {
    const status =
      (err as { code?: number; response?: { status?: number } }).code ??
      (err as { response?: { status?: number } }).response?.status;
    if (status === 404) return null;
    throw err;
  }
}

/**
 * Download file bytes via `files.get(alt=media)`.
 * Use `exportMedia` instead for Google-native docs (Docs/Sheets/Slides).
 */
export async function downloadFileBuffer(fileId: string): Promise<Buffer> {
  const client = await driveClient();
  // One deadline for the whole download. gaxios' `timeout` stops at the
  // response headers; the abort signal also covers a body that stalls
  // mid-stream. The per-request `timeout` overrides the service-level read
  // timeout, which is far too short for a large binary. The deadline is
  // armed when the request starts, inside the limiter, so time spent
  // queued behind other Drive calls never counts against it.
  const timeoutMs = config.DRIVE_MEDIA_TIMEOUT_MS;
  const abort = new AbortController();
  let timer: NodeJS.Timeout | null = null;
  try {
    const res = await driveLimiterInstance().run(() => {
      if (timer) clearTimeout(timer); // a rate-limit retry re-arms
      if (timeoutMs > 0) timer = setTimeout(() => abort.abort(), timeoutMs);
      return client.files.get(
        { fileId, alt: 'media', supportsAllDrives: true },
        { responseType: 'stream', timeout: timeoutMs, signal: abort.signal },
      );
    });
    return await streamToBuffer(res.data as Readable);
  } catch (err) {
    if (abort.signal.aborted) {
      throw new RequestTimeoutError(`media download timed out after ${timeoutMs} ms`, {
        cause: err,
      });
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBuffer));
  }
  return Buffer.concat(chunks);
}

// ── Changes API (incremental polling) ─────────────────────────────────────────

/**
 * Ask Drive for a fresh start page token. The token represents "right now —
 * any subsequent change is captured." Persist it; pass to `listChanges` later.
 *
 * Used at the end of /run-full-sync (so the very first /poll has a token to
 * call from) and as the recovery path when a previously-saved token has
 * expired (~7 days idle).
 */
export async function getStartPageToken(): Promise<string> {
  const client = await driveClient();
  const res = await client.changes.getStartPageToken({
    supportsAllDrives: true,
  });
  if (!res.data.startPageToken) {
    throw new Error('Drive returned no startPageToken');
  }
  return res.data.startPageToken;
}

/**
 * The fields we care about per change. `removed` flags deletions; `file` carries
 * the post-change file metadata when available. `fileId` is always present.
 */
export const CHANGE_FIELDS =
  'fileId,removed,changeType,time,file(id,name,mimeType,parents,modifiedTime,size,trashed,lastModifyingUser(emailAddress,displayName))';

/**
 * Iterate all changes since `startToken`, paginating internally. Yields the
 * full list of changes plus the terminal `newStartPageToken` to persist for
 * the next call.
 *
 * Critical contract:
 *   - `nextPageToken` (intermediate) is followed automatically. Callers never
 *     see it. Don't persist intermediate tokens; doing so would cause the
 *     next poll to re-process the changes between intermediate and terminal.
 *   - `newStartPageToken` (terminal, returned only on the last page) is what
 *     callers persist for the next poll cycle.
 *
 * Throws `PageTokenExpiredError` when Drive returns 410 / INVALID_PAGE_TOKEN —
 * the saved token aged past Drive's ~7-day idle window. Recovery: clear
 * persisted token, run /run-full-sync to bootstrap, persist the fresh token
 * captured at end of run.
 */
export class PageTokenExpiredError extends Error {
  constructor() {
    super('Drive page token has expired (>7d idle). Re-run /run-full-sync to recover.');
    this.name = 'PageTokenExpiredError';
  }
}

export interface ListChangesResult {
  changes: drive_v3.Schema$Change[];
  newStartPageToken: string;
}

export async function listChanges(startToken: string): Promise<ListChangesResult> {
  const client = await driveClient();
  const all: drive_v3.Schema$Change[] = [];
  let pageToken: string | undefined = startToken;
  let newStartPageToken: string | undefined;

  while (pageToken) {
    let res;
    try {
      res = await client.changes.list({
        pageToken,
        fields: `nextPageToken, newStartPageToken, changes(${CHANGE_FIELDS})`,
        pageSize: 100,
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
        // Restrict to "my drive"-ish surface: only changes for files the bot
        // can see. We additionally filter to our configured root tree at
        // the consumer (drive.poll.ts) as a defensive belt.
        spaces: 'drive',
      });
    } catch (err) {
      if (isPageTokenExpired(err)) {
        throw new PageTokenExpiredError();
      }
      throw err;
    }

    all.push(...(res.data.changes ?? []));
    newStartPageToken = res.data.newStartPageToken ?? undefined;
    pageToken = res.data.nextPageToken ?? undefined;
  }

  if (!newStartPageToken) {
    // Drive's contract: every paginated terminal response includes
    // newStartPageToken. If it's missing, something is wrong; treat as
    // expired and bootstrap rather than silently saving nothing.
    throw new PageTokenExpiredError();
  }

  return { changes: all, newStartPageToken };
}

/** Drive returns 410 with reason="invalidPageToken" when the token has aged out. */
function isPageTokenExpired(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: number; errors?: Array<{ reason?: string }> };
  if (e.code === 410) return true;
  if (Array.isArray(e.errors)) {
    return e.errors.some((x) => x?.reason === 'invalidPageToken');
  }
  return false;
}

/**
 * Walk parent references upward from `fileId` until we find `rootFolderId` or
 * exhaust parents. Used as a defensive belt in drive.poll.ts: even though
 * changes.list only returns files the bot can see (which should be just our
 * root tree), an inheritance-broken subfolder could theoretically widen
 * visibility. We reject anything outside the configured root.
 *
 * Returns `true` if `fileId` is inside `rootFolderId` (or is the root itself).
 *
 * Note: this runs `files.get` per ancestor lookup. Cache miss cost scales
 * with tree depth, not breadth. Acceptable for the typical client/project
 * folder shape (3–5 levels deep). If trees get truly deep, add a parent-id
 * cache.
 */
export async function isInsideFolder(fileId: string, rootFolderId: string): Promise<boolean> {
  if (fileId === rootFolderId) return true;
  const client = await driveClient();
  const visited = new Set<string>();
  let current = fileId;
  while (current && !visited.has(current)) {
    visited.add(current);
    let res;
    try {
      res = await driveLimiterInstance().run(() =>
        client.files.get({
          fileId: current,
          fields: 'id,parents',
          supportsAllDrives: true,
        }),
      );
    } catch (err) {
      const e = err as { code?: number };
      if (e?.code === 404) return false; // file/parent gone — not inside
      throw err;
    }
    const parents = res.data.parents ?? [];
    if (parents.includes(rootFolderId)) return true;
    if (parents.length === 0) return false; // root reached
    current = parents[0]!; // walk first parent (shared-drive files have at most one)
  }
  return false;
}
