/**
 * forward/run.ts — the Activity-driven forward driver (forward-sync v2).
 *
 * One window per queue row: ask the Activity API what changed since the
 * scope's timestamp cursor, scan exactly those files through the scan core
 * in PROPOSE mode (forward proposes; review applies — see
 * docs/forward-sync-v2-design.md), tally per-editor edit events, and
 * advance the cursor once the window has committed. A window drains whole:
 * there is never a continuation chain.
 *
 * The window runs in three steps, so the scheduler (D54, ub-drive-sync#115;
 * forward/scope-source.ts) can run it as one day of its scope:
 *   - prepareForwardWindow: the Activity window and the changed files'
 *     metadata (outside the scheduler, like a backfill's first listing);
 *   - openForwardBatch: the files as a DayBatch, each read as its own task;
 *   - commitForwardWindow: after the batch merged, the gates, the edit
 *     stats, the cursor and the reviewer notify.
 * runForward runs the three in one go, the files through processBatch.
 */

import { config } from '../config';
import { prisma } from '../prisma';
import { getFileMetadata } from '../drive/client';
import type { drive_v3 } from 'googleapis';
import { contentMarkers } from '../drive/file-markers';
import { isOutsideFolderMap } from '../drive/folder-tree';
import { notifyReviewers } from '../drive/notify';
import type { TraversedFile } from '../drive/types';
import { summarizeError } from '../progress';
import { loadEntity, type EntityCtx } from '../backfill/entity';
import { loadScope, persistDriveForwardCursor, scopeLabel, type SyncScope } from '../drive/scope';
import type { Args, BackfillRunResult } from '../backfill/args';
import { resolveAccountStructure, type StructureStageResult } from '../backfill/structure-stage';
import {
  openDayBatch,
  processBatch,
  type DayBatch,
  type ProcessBatchOptions,
} from '../scan/process-batch';
import type { BatchOutcome } from '../scan/batch-types';
import { gateCutoff } from '../scan/content-gate';
import { isTransientFailure } from '../scan/failure-class';
import { runWithConcurrency } from '../scan/util';
import { log, rule, fmtMs, getLogCapture, setLogCapture } from '../scan/output';
import { cutOffFlag } from '../scan/failure-class';
import { resetPhaseTimer, printPhaseSummary, timed } from '../scan/timing';
import { queryActivityWindow, foldEvents, ymdUtc } from './activity';
import { resolveActors } from './people';
import { writeRunEditStats } from './stats';
import { reconcileCandidates } from '../drive/insight-reconcile';
import { proposeInsightOps } from '../scan/propose';

/** Absorbs Activity API ingestion lag at the window edge (design Q4). */
const OVERLAP_MS = 2 * 60 * 1000;

export interface ForwardArgs {
  accountId: string;
  /** The scope's office (D48); null or absent: the account's global drives. */
  officeId?: string | null;
  /** The drive_sync_runs row driving this run — stats key their
   *  contribution to it (run framing; retries replace themselves), and the
   *  snapshot and proposal rows the scan writes carry it as drive_sync_run_id. */
  syncRunId: string;
  captureLog?: string[];
}

/** The changed files, ready to scan: what the window's batch reads. */
export interface ForwardScan {
  ctx: EntityCtx;
  structure: StructureStageResult;
  files: TraversedFile[];
  /** Files dropped because their metadata stayed unreadable (permanent errors). */
  filesUnfetchable: number;
  actorEmailBy: Map<string, string>;
}

/**
 * One prepared window. The same window is scanned again when a later step
 * fails: its end (`to`) holds, and so does the cursor.
 */
export interface ForwardWindow {
  accountId: string;
  officeId: string | null;
  syncRunId: string;
  startedAt: number;
  scope: SyncScope;
  /** The window's end: the cursor moves here once the window commits. */
  to: Date;
  /** The scan's date, YYYY-MM-DD: the window's end (the scheduler's day label). */
  scanDate: string;
  /** The event days, oldest first. */
  days: string[];
  editTallies: Map<string, number>;
  /** Null when nothing changed in the window: only the cursor moves. */
  scan: ForwardScan | null;
}

/**
 * The Activity window and the changed files' metadata. Null when the scope
 * has nothing to sync (no drive, or a drive still backfilling). Throws when
 * the window can't be read whole (an Activity or transient metadata
 * failure): the cursor holds and a retry prepares it again.
 */
export async function prepareForwardWindow(fargs: ForwardArgs): Promise<ForwardWindow | null> {
  const startedAt = Date.now();
  log('');
  log(rule('Forward sync (Activity-driven — proposes for review)'));

  // The scope's drives (D48): one office's, or the global ones. Each keeps
  // its own window; their changes are scanned together, as one batch.
  const officeId = fargs.officeId ?? null;
  const [account, scope] = await Promise.all([
    prisma.account.findUniqueOrThrow({ where: { id: fargs.accountId }, select: { name: true } }),
    loadScope(fargs.accountId, officeId),
  ]);
  if (scope.drives.length === 0) {
    log(`  No ${scopeLabel(scope)} drive — nothing to sync.`);
    return null;
  }
  if (scope.drives.some((d) => !d.bootstrapCompletedAt)) {
    log('  Bootstrap not complete — forward sync starts after bootstrap. Skipping.');
    return null;
  }

  const to = new Date();
  log(`  Account: ${account.name}  (${fargs.accountId})  ·  ${scopeLabel(scope)}`);
  const events: Awaited<ReturnType<typeof queryActivityWindow>> = [];
  for (const drive of scope.drives) {
    // The first window starts at the backfill's line (D53): files created or
    // edited while a long backfill ran are read here. A drive listed before
    // the line existed starts where its backfill finished, as before.
    const from =
      drive.forwardCursorAt ??
      (drive.backfillLine
        ? new Date(`${drive.backfillLine}T00:00:00Z`)
        : drive.bootstrapCompletedAt!);
    const queryFrom = new Date(from.getTime() - OVERLAP_MS);
    log(
      `  Window (${drive.name}):  (${from.toISOString()} → ${to.toISOString()}]  (+${OVERLAP_MS / 1000}s overlap)`,
    );
    events.push(
      ...(await timed('activity_query', () =>
        queryActivityWindow(drive.folderId, queryFrom.toISOString(), to.toISOString()),
      )),
    );
  }
  const folded = foldEvents(events);
  log(
    `  Activity: ${folded.totalEvents} event(s) → ${[...folded.filesByDay.values()].reduce((n, s) => n + s.size, 0)} file-day(s) across ${folded.filesByDay.size} day(s)` +
      `${folded.deletionEvents > 0 ? `; ${folded.deletionEvents} deletion(s) observed (dossiers do not react — Q2)` : ''}`,
  );

  // Run-date stamping (user ruling, 2026-08-14): this is TODAY's scan of
  // everything since the cursor — ONE batch, one date, regardless of which
  // calendar days the events fell on. Each changed file is scanned exactly
  // once with its current content (a file edited on both sides of midnight
  // is one scan, not two). Event-day precision lives where it belongs:
  // drive_edit_stats stays keyed by the true event day below.
  const window: ForwardWindow = {
    accountId: fargs.accountId,
    officeId,
    syncRunId: fargs.syncRunId,
    startedAt,
    scope,
    to,
    scanDate: ymdUtc(to.toISOString()),
    days: [...folded.filesByDay.keys()].sort(),
    editTallies: folded.editTallies,
    scan: null,
  };
  if (folded.filesByDay.size === 0) return window;

  const actorEmailBy = await timed('actor_resolve', () => resolveActors(folded.actorResources));

  // Same context + attribution the day-walk driver uses — but with the
  // forward cache policy: re-gather every run, re-classify only on
  // fingerprint drift.
  const ctxArgs: Args = {
    accountId: fargs.accountId,
    officeId,
    newestFirst: false,
    outputPath: null,
    structureOnly: false,
    dryrun: false,
  };
  const ctx = await timed('setup', () => loadEntity(ctxArgs));
  const structure = await resolveAccountStructure(ctx, {
    trustCache: false,
    persistCache: true,
  });

  const changedIds: string[] = [];
  for (const set of folded.filesByDay.values()) for (const id of set) changedIds.push(id);
  const unique = [...new Set(changedIds)];
  log('');
  log(
    rule(
      `Forward scan ${window.scanDate}: ${unique.length} changed file${unique.length === 1 ? '' : 's'} across ${window.days.length} event day(s)`,
    ),
  );

  const fetched = await fetchChangedMetadata(unique, {
    concurrency: config.DRIVE_INFLIGHT_MAX ?? 4,
  });
  if (fetched.transient > 0) {
    throw new Error(
      `${fetched.transient} transient metadata failure(s) — cursor NOT advanced; retry re-runs this window`,
    );
  }

  const files: TraversedFile[] = [];
  // Changed files whose parent is neither the root nor a folder in this
  // run's freshly gathered map: moved out of the tree, or under a parent the
  // bot cannot see. Counted and logged only — they are still scanned and
  // attributed to the account exactly as before (no tombstone yet).
  let outsideFolderMap = 0;
  for (const [i, id] of unique.entries()) {
    const meta = fetched.metas[i];
    if (meta === undefined) continue; // unreadable: counted in filesUnfetchable
    if (!meta?.id || !meta.name) {
      log(`    (file ${id} gone — skipped)`);
      continue;
    }
    if (meta.mimeType === 'application/vnd.google-apps.folder') continue;
    const parentId = meta.parents?.[0] ?? null;
    if (
      ctx.scope.drives.every((d) =>
        isOutsideFolderMap(parentId, d.folderId, structure.folderPathById),
      )
    ) {
      outsideFolderMap++;
    }
    const parentPath = (parentId && structure.folderPathById.get(parentId)) || ctx.name;
    files.push({
      id: meta.id,
      name: meta.name,
      mimeType: meta.mimeType ?? 'application/octet-stream',
      parents: meta.parents ?? [],
      path: `${parentPath} / ${meta.name}`,
      modifiedTime: meta.modifiedTime ?? null,
      modifiedByEmail: meta.lastModifyingUser?.emailAddress ?? null,
      createdTime: meta.createdTime ?? null,
      size: meta.size ? Number(meta.size) : null,
      isFolder: false,
      ...(meta.shortcutDetails?.targetId && meta.shortcutDetails?.targetMimeType
        ? {
            shortcutTarget: {
              id: meta.shortcutDetails.targetId,
              mimeType: meta.shortcutDetails.targetMimeType,
            },
          }
        : {}),
      ...contentMarkers(meta),
    });
  }
  if (outsideFolderMap > 0) {
    log(
      `  Parent map: out_of_scope=${outsideFolderMap} changed file(s) outside the folder map (moved out of the tree, or parent not visible)`,
    );
  }
  window.scan = {
    ctx,
    structure,
    files,
    filesUnfetchable: fetched.unfetchable,
    actorEmailBy,
  };
  return window;
}

/**
 * Current metadata for the changed files, `concurrency` fetches at a time
 * (each one goes through the shared Drive limiter, which paces and caps
 * them). `metas[i]` is the file's metadata, null when it is gone (404), and
 * undefined when it could not be read.
 *
 * getFileMetadata has already spent the effort (the limiter retries rate
 * limits, withTransientRetry retries 5xx + dropped sockets). What still
 * fails splits by class:
 *   - TRANSIENT (rate limit, 5xx, timeout, connection): the window fails
 *     before any LLM spend and the cursor holds — the retry re-runs it,
 *     when the same fetch very likely works. Advancing past it would lose
 *     the file's changes for good. No new fetch starts after the first one:
 *     each further stuck fetch would only add its full retry budget
 *     (minutes) to a window that is already going to fail.
 *   - PERMANENT (permission and other 4xx): the file is LOST, not fatal —
 *     matching how processBatch treats a file that fails extraction.
 *     Failing the window on it would stall the scope indefinitely: every
 *     later run would re-enter the same window, hit the same file, and die
 *     again.
 *
 * The lost count rides the final summary line, which survives the 40-line
 * log_summary tail clip — otherwise a run that silently dropped a dozen
 * files reads exactly like a clean one.
 */
export async function fetchChangedMetadata(
  ids: readonly string[],
  o: {
    concurrency: number;
    getMetadata?: (id: string) => Promise<drive_v3.Schema$File | null>;
  },
): Promise<{
  metas: Array<drive_v3.Schema$File | null | undefined>;
  unfetchable: number;
  transient: number;
}> {
  const get = o.getMetadata ?? getFileMetadata;
  let unfetchable = 0;
  let transient = 0;
  const metas = await runWithConcurrency([...ids], o.concurrency, async (id) => {
    if (transient > 0) return undefined;
    try {
      return await timed('file_metadata', () => get(id));
    } catch (err) {
      if (isTransientFailure(err)) {
        transient++;
        log(
          `    ⚠ metadata fetch failed for ${id} after retries (transient): ${summarizeError(err)} — the window will be re-run`,
        );
      } else {
        unfetchable++;
        log(
          `    ⚠ metadata unreadable for ${id} after retries: ${summarizeError(err)} — file dropped from this window`,
        );
      }
      return undefined;
    }
  });
  return { metas, unfetchable, transient };
}

/**
 * The scan core's options for the window's batch (PROPOSE mode), with the
 * unchanged-content gate (SKIP_UNCHANGED_CONTENT=on). The gate trusts only
 * the snapshot rows written up to the scope's last completed run (less a
 * clock-skew margin): a retried window's failed attempt wrote rows whose
 * observations may never have landed. No completed run yet, or a failed
 * read: every file is interpreted, as with the flag off.
 */
export async function forwardBatchOptions(
  w: ForwardWindow,
  scan: ForwardScan,
): Promise<Omit<ProcessBatchOptions, 'concurrency'>> {
  let unchangedGate: { notAfter: Date } | null = null;
  if (config.SKIP_UNCHANGED_CONTENT === 'on') {
    try {
      const notAfter = await gateCutoff(w.accountId, w.officeId);
      if (notAfter) {
        unchangedGate = { notAfter };
        log(`  ⏭ unchanged-content gate on — compared with rows up to ${notAfter.toISOString()}`);
      } else {
        log('  ⏭ unchanged-content gate on — no completed run yet, every file is interpreted');
      }
    } catch (err) {
      log(
        `  ⚠ unchanged-content cutoff unreadable (${summarizeError(err)}) — every file is interpreted`,
      );
    }
  }
  return {
    ctx: scan.ctx,
    attributor: scan.structure.attributor,
    nameDirectory: scan.structure.nameDirectory,
    folderPathById: scan.structure.folderPathById,
    piecesById: null,
    familyByCampaignId: scan.structure.familyByCampaignId,
    application: 'propose',
    editedAt: w.scanDate,
    unchangedGate,
    driveSyncRunId: w.syncRunId,
  };
}

/** The window's files as a DayBatch (read by the scheduler), or null when there are none. */
export async function openForwardBatch(w: ForwardWindow): Promise<DayBatch | null> {
  if (!w.scan || w.scan.files.length === 0) return null;
  return openDayBatch(w.scan.files, await forwardBatchOptions(w, w.scan));
}

function runResult(startedAt: number, over: Partial<BackfillRunResult>): BackfillRunResult {
  return {
    scansProcessed: 0,
    filesProcessed: 0,
    durationMs: Date.now() - startedAt,
    finalCursorYmd: null,
    // Forward runs process a window, not a backfill day.
    day: null,
    activeDaysFirst: null,
    activeDaysLast: null,
    activeDaysCount: 0,
    structureOnlyMode: false,
    // Forward never chains continuations — the run drains its window.
    bootstrapCompleted: true,
    ...over,
  };
}

/**
 * Commit a window whose batch merged (`outcome`; null when it had no files):
 * the window-commit gates, the insight ops, the edit stats, the cursor, then
 * the reviewer notify. Throws (cursor held) when the window must be re-run.
 */
export async function commitForwardWindow(
  w: ForwardWindow,
  outcome: BatchOutcome | null,
): Promise<BackfillRunResult> {
  const advanceCursor = async (toWhen: Date): Promise<void> => {
    for (const drive of w.scope.drives) {
      await persistDriveForwardCursor(w.accountId, drive, toWhen);
    }
  };

  if (!w.scan) {
    await advanceCursor(w.to);
    log('  Nothing changed in the window. Cursor advanced.');
    return runResult(w.startedAt, {});
  }
  const scan = w.scan;

  let filesProcessed = 0;
  let scansProcessed = 0;
  let filesUnchanged = 0;
  if (outcome) {
    filesUnchanged = outcome.filesUnchanged;
    // Window-commit gate: don't advance the cursor unless every entity's
    // proposals landed (stage 3, failed distills included) and no file's
    // observations were lost to a transient error — the retry re-runs the
    // identical window.
    if (outcome.stage3Failures > 0 || outcome.transientFileErrors > 0) {
      const causes = [
        ...(outcome.stage3Failures > 0 ? [`${outcome.stage3Failures} stage-3 failure(s)`] : []),
        ...(outcome.transientFileErrors > 0
          ? [`${outcome.transientFileErrors} transient file error(s)`]
          : []),
      ];
      throw new Error(`${causes.join(' + ')} — cursor NOT advanced; retry re-runs this window`);
    }
    // Cut-off answers don't hold the window (a retry is cut off the same
    // way); the entities keep their prior write-up until #133 lands.
    if (outcome.cutOffEntities.length > 0) {
      log(`  ⚑ window flagged: ${cutOffFlag(outcome.cutOffEntities)}`);
    }
    // A snapshot row that failed to write leaves its file stale in the Drive
    // name index. The retry re-runs the identical window and writes its rows
    // again — history is append-only, so every failed attempt leaves one more
    // row per file (up to the attempts, and again on later runs while the
    // cursor is held); readers take the latest.
    if (outcome.snapshotWriteFailures > config.SNAPSHOT_WRITE_FAILURE_LIMIT) {
      throw new Error(
        `${outcome.snapshotWriteFailures} snapshot write failure(s) (SNAPSHOT_WRITE_FAILURE_LIMIT=${config.SNAPSHOT_WRITE_FAILURE_LIMIT}) — cursor NOT advanced; retry re-runs this window`,
      );
    }

    // D4 (#40): flag-gated insight-op emit — reconcile the window's
    // candidates (D3) and propose each non-NOOP op as a review-gated
    // insight_op card (B1 ruling). Fail-soft ON PURPOSE, unlike the field
    // proposals above: insights are an additive dark-launched tier, and a
    // reconcile/emit failure (missing preset, embed outage) must not stall
    // the forward cursor for the main proposal pipeline. The cost of a
    // missed window is bounded — the candidates' facts resurface when the
    // entity's docs next change, and D5's seed/backfill replays history.
    if (config.INSIGHT_RECONCILE === 'propose' && outcome.candidates.length > 0) {
      try {
        const ops = await timed('insight_reconcile', () =>
          reconcileCandidates(outcome.candidates, {
            warn: (m) => log(`  ⚠ ${m}`),
          }),
        );
        const res = await proposeInsightOps({
          ops,
          reviewer: {
            reviewerEmail: scan.ctx.reviewerEmail ?? null,
            reviewerStaffId: scan.ctx.reviewerStaffId ?? null,
          },
          driveSyncRunId: w.syncRunId,
        });
        log(
          `  ◆ insight ops: ${res.emitted} proposed, ${res.duplicatesSkipped} already pending, ${res.noops} NOOP — from ${outcome.candidates.length} candidate(s)`,
        );
      } catch (err) {
        log(
          `  ⚠ insight-op emit failed (window still commits; facts re-surface on next doc change): ${summarizeError(err)}`,
        );
      }
    }

    filesProcessed = scan.files.length;
    scansProcessed = 1;
  }

  // Edit stats use the SAME day framing as the scan (user ruling
  // 2026-08-15): this run's whole-window tallies, dated by the run.
  // Written before the cursor advances; a retry replaces its own rows.
  const statRows = await writeRunEditStats({
    accountId: w.accountId,
    syncRunId: w.syncRunId,
    day: w.scanDate,
    tallies: w.editTallies,
    actorEmailBy: scan.actorEmailBy,
  });
  if (statRows > 0) log(`  ✎ edit stats: ${statRows} (file × actor) row(s) dated ${w.scanDate}`);

  await advanceCursor(w.to);

  // Reviewer fan-out for whatever this window proposed (existing notify
  // machinery; grouped per reviewer; console mail driver in dev).
  try {
    const notified = await notifyReviewers();
    log(`  ✉ notify: ${JSON.stringify(notified)}`);
  } catch (err) {
    log(`  ⚠ notify failed (proposals remain pending): ${summarizeError(err)}`);
  }

  const overallMs = Date.now() - w.startedAt;
  log('');
  if (scan.filesUnfetchable > 0) {
    log(
      `  ⚠ ${scan.filesUnfetchable} file(s) dropped — metadata unreadable after retries; their changes are not in this scan`,
    );
  }
  if (filesUnchanged > 0) {
    log(`  ⏭ ${filesUnchanged} file(s) unchanged since their last interpret — model calls skipped`);
  }
  log(
    rule(
      `Forward sync done — ${scansProcessed} day-scan(s) / ${filesProcessed} file(s)` +
        `${scan.filesUnfetchable > 0 ? ` / ${scan.filesUnfetchable} dropped` : ''} in ${fmtMs(overallMs)}`,
    ),
  );

  return runResult(w.startedAt, {
    scansProcessed,
    filesProcessed,
    finalCursorYmd: w.scanDate,
    activeDaysFirst: w.days[0] ?? null,
    activeDaysLast: w.days[w.days.length - 1] ?? null,
    activeDaysCount: w.days.length,
  });
}

/**
 * One whole window in one go, outside the scheduler: prepare it, read its
 * files through processBatch (FILE_SLOTS at a time), commit it. The run
 * summary is printed whether it commits or fails (a failed window repeats,
 * because the cursor is held, and needs its token totals most).
 */
export async function runForward(fargs: ForwardArgs): Promise<BackfillRunResult> {
  const prevCapture = getLogCapture();
  if (fargs.captureLog) setLogCapture(fargs.captureLog);
  const startedAt = Date.now();
  resetPhaseTimer();
  try {
    const w = await prepareForwardWindow(fargs);
    if (!w) return runResult(startedAt, {});
    const outcome =
      w.scan && w.scan.files.length > 0
        ? await processBatch(w.scan.files, {
            ...(await forwardBatchOptions(w, w.scan)),
            concurrency: config.FILE_SLOTS ?? 32,
          })
        : null;
    const result = await commitForwardWindow(w, outcome);
    printPhaseSummary(Date.now() - startedAt);
    return result;
  } catch (err) {
    printPhaseSummary(Date.now() - startedAt);
    throw err;
  } finally {
    setLogCapture(prevCapture);
  }
}
