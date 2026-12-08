// Part of the backfill engine (see index.ts). Extracted verbatim from the
// former scripts/backfill.ts monolith — behavior-preserving reorganization.
import { writeFileSync } from 'node:fs';
import { config } from '../config';
import { prisma } from '../prisma';
import { reconcileCandidates } from '../drive/insight-reconcile';
import type { Attributor } from '../drive/structure';
import type { TraversedFile } from '../drive/types';
import { parseArgs, DEFAULT_CONCURRENCY, type Args, type BackfillRunResult } from './args';
import { log, rule, fmtMs, setOutputFile, getLogCapture, setLogCapture } from '../scan/output';
import { resetPhaseTimer, printPhaseSummary, timed } from '../scan/timing';
import { loadEntity } from './entity';
import { gatherFilesAuto, gatherFilesRecursive } from './discovery';
import { groupFilesByDate, type DayBucket } from './days';
import { persistDriveCursor, type ScopeDrive } from '../drive/scope';
import { driveStartTime } from '../drive/client';
import { drainDay, drivesWithQueue, nextQueuedDay, queueSpan, writeQueue } from './queue';
import type { CampaignNameDirectory } from '../scan/batch-types';
import { processBatch } from '../scan/process-batch';
import { runStructureOnly } from './structure-mode';
import { resolveAccountStructure } from './structure-stage';

// ── Main ─────────────────────────────────────────────────────────────────────
//
// The backfill engine is exported as runBackfill() so programmatic callers
// (gub-drive-sync's watch mode) can drive it directly without shelling out.
// The CLI main() below is a thin wrapper: parse argv → set outputFile →
// runBackfill → exit.

export async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.outputPath) {
    setOutputFile(args.outputPath);
    writeFileSync(args.outputPath, '');
  }
  await runBackfill(args);
}

/**
 * Programmatic entry point for the backfill engine. Same behavior as the
 * CLI, but returns a structured result for queue-driven callers. When
 * args.captureLog is provided, every log() line is appended there in
 * addition to stdout — the watcher uses this to persist a tail as the
 * request's log_summary.
 *
 * Caller is responsible for prisma.$disconnect() (this function shares
 * the singleton; the watcher disconnects on its own shutdown).
 */
export async function runBackfill(args: Args): Promise<BackfillRunResult> {
  const prevCapture = getLogCapture();
  if (args.captureLog) setLogCapture(args.captureLog);
  // Heap watcher — emits a [mem] line every 30s with rss/heap/external
  // so OOM diagnostics survive even though the phase-summary block
  // can't print after SIGKILL. Cloud Run kills on rss exceeding the
  // Job's --memory limit; logging rss correlates directly.
  const memTicker = setInterval(() => {
    const m = process.memoryUsage();
    const mb = (n: number): number => Math.round(n / 1024 / 1024);
    log(
      `  [mem] rss=${mb(m.rss)}MB  heapUsed=${mb(m.heapUsed)}MB  heapTotal=${mb(m.heapTotal)}MB  external=${mb(m.external)}MB`,
    );
  }, 30_000);
  memTicker.unref();
  try {
    return await runBackfillInner(args);
  } finally {
    // Queue mode drains many rows in ONE process (up to 50 per Job
    // execution); an uncleared ticker would keep writing [mem] lines
    // into LATER rows' captureLog. .unref alone only frees the event
    // loop — it does not stop the ticks.
    clearInterval(memTicker);
    setLogCapture(prevCapture);
  }
}

async function runBackfillInner(args: Args): Promise<BackfillRunResult> {
  const overallStart = Date.now();
  const emptyResult = (): BackfillRunResult => ({
    scansProcessed: 0,
    filesProcessed: 0,
    durationMs: Date.now() - overallStart,
    finalCursorYmd: null,
    day: null,
    activeDaysFirst: null,
    activeDaysLast: null,
    activeDaysCount: 0,
    structureOnlyMode: false,
    bootstrapCompleted: false,
  });

  // Fresh phase timer for this invocation. Queue mode drains many rows
  // in the same process, so each row's runBackfill call gets its own
  // timer window.
  resetPhaseTimer();

  log('');
  log(rule(args.dryrun ? 'Backfill (dryrun — no DB writes)' : 'Backfill'));

  const ctx = await timed('setup', () => loadEntity(args));
  log(`  Entity: ${ctx.type}: ${ctx.name}  (${ctx.id})`);
  log(`  Folder: ${ctx.folderId}`);

  // Pieces of the scanned campaign (campaign scans only). Their folders are
  // part of the campaign's content — often SIBLINGS of the campaign root
  // (merged-variant folders) — so discovery gathers them too, tagging each
  // file with its piece. Account scans resolve pieces via the attributor's
  // piece-anchor overlay instead.
  const ctxPieceRows =
    ctx.type === 'campaign'
      ? await prisma.campaignPiece.findMany({
          where: { campaignId: ctx.id },
          select: { id: true, name: true, driveFolderId: true },
        })
      : [];
  const piecesById = new Map(
    ctxPieceRows
      .filter((p): p is typeof p & { driveFolderId: string } => !!p.driveFolderId)
      .map((p) => [p.id, { name: p.name, driveFolderId: p.driveFolderId }]),
  );
  if (piecesById.size > 0) {
    log(`  Pieces: ${piecesById.size} (folders gathered with the campaign)`);
  }

  // ── Stage 1: structure-only mode ──────────────────────────────────────────
  // Resolve + print the entity map, then exit. No file extraction. This is
  // the isolated validation surface for the structure read — eyeball the
  // map against the real tree before any of it drives attribution.
  if (args.structureOnly) {
    log('');
    log(rule('Structure resolution (Stage 1 — map only, no extraction)'));
    await runStructureOnly(ctx);
    return { ...emptyResult(), structureOnlyMode: true };
  }

  log(`  Sort: createdTime ${args.newestFirst ? 'DESC (newest first)' : 'ASC (oldest first)'}`);
  log('');

  // ── Stage 2: structure-aware attribution for account scans ───────────────
  // For account scans, resolve the folder topology FIRST, build the
  // file→entity attributor from it, and pass it into batch processing so
  // every campaign observation routes to its correct campaign bucket.
  // Campaign scans skip this — they scan within a single known campaign
  // and don't need cross-campaign attribution.
  let attributor: Attributor | null = null;
  let nameDirectory: CampaignNameDirectory | null = null;
  let familyByCampaignId: Map<string, string[]> | null = null;
  /** FolderNode.path by folder id — the deterministic breadcrumb (NOT the
   *  LLM-echoed folder_path). Used to persist campaign.driveFolderPath at
   *  creation so the merge's year gate has a structural year to read. */
  let folderPathById: Map<string, string> | null = null;
  if (ctx.type === 'account') {
    const st = await resolveAccountStructure(ctx, {
      trustCache: true, // bootstrap chain: hours-scale, structure barely drifts
      persistCache: !args.dryrun,
    });
    attributor = st.attributor;
    nameDirectory = st.nameDirectory;
    familyByCampaignId = st.familyByCampaignId;
    folderPathById = st.folderPathById;
  }

  // ── The day to scan (D53) ───────────────────────────────────────────────
  //
  // One timeline over the scope's drives (D48). An account scan of drives in
  // account_drives keeps its days in the backfill queue (queue.ts): the first
  // run lists each drive once and writes the days before the line; every run
  // takes the oldest queued day and drains it. Nothing else is persisted:
  // a dryrun, --flat, a campaign scan and a legacy drive (no account_drives
  // row) list their files on every run and walk them in memory, as before.
  log(rule('Discover files'));
  const firstDrive = ctx.scope.drives[0];
  if (!firstDrive) throw new Error(`Account ${ctx.accountId} has no drive in this scope`);
  // A drive whose backfill is done is forward sync's from then on: its later
  // edits are not read again here when another drive of the scope is added.
  const sources =
    ctx.type === 'account'
      ? ctx.scope.drives
          .filter((drive) => !drive.bootstrapCompletedAt)
          .map((drive) => ({ drive, folderId: drive.folderId, label: drive.name }))
      : [{ drive: firstDrive, folderId: ctx.folderId, label: ctx.name }];
  // The line: the start of the listing's day. The backfill covers the days
  // before it; forward sync starts from it.
  const listedAt = new Date().toISOString();
  const lineYmd = listedAt.slice(0, 10);
  const queueMode =
    ctx.type === 'account' &&
    !args.dryrun &&
    !args.flat &&
    sources.length > 0 &&
    sources.every((src) => src.drive.id !== null);

  const driveOfFile = new Map<string, ScopeDrive>();
  /** The day this run scans, its rows (queue mode) and the queue's span. */
  let nextDay: DayBucket | undefined;
  let queuedRowIds: string[] = [];
  let span: { days: number; first: string | null; last: string | null };
  /** In-memory walk only: every active day, for the completion check. */
  let activeDates: DayBucket[] = [];

  for (const src of sources) {
    log(
      `  Cursor (${src.label}): ${src.drive.bootstrapCursor ?? 'none — starting from earliest active day'}`,
    );
  }

  if (queueMode) {
    const drives = sources.map((src) => src.drive as ScopeDrive & { id: string });
    const ids = drives.map((d) => d.id);
    const withRows = await timed('queue_load', () => drivesWithQueue(ids));
    for (const src of sources) {
      const drive = src.drive as ScopeDrive & { id: string };
      // Rows left: carry on draining. No rows but a line: drained, completed
      // below. Neither: list the drive and write its queue.
      if (withRows.has(drive.id) || drive.backfillLine !== null) continue;
      if (sources.length > 1) log(`  Drive: ${src.label}`);
      const files = await timed('file_discovery', () =>
        gatherFilesAuto(src.folderId, src.label, args.newestFirst),
      );
      log(`  Files in folder: ${files.length}`);
      const driveStart = await timed('drive_start', () => driveStartTime(src.folderId));
      // Days up to the cursor were read before (a drive part-way through on
      // the old saved list); days from the line on are forward sync's.
      const days = groupFilesByDate(files, { listedAt, driveStart }).filter(
        (d) => d.date < lineYmd && (!drive.bootstrapCursor || d.date > drive.bootstrapCursor),
      );
      const { rows } = await timed('queue_write', () => writeQueue(drive, days, lineYmd));
      log(
        `  ✓ Queued ${days.length} day(s), ${rows} row(s), before ${lineYmd} (drive started ${driveStart ?? 'unknown'})`,
      );
    }
    const q = await timed('queue_next', () => nextQueuedDay(ids));
    span = await queueSpan(ids);
    if (q) {
      const byId = new Map(drives.map((d) => [d.id, d]));
      const files: TraversedFile[] = [];
      for (const row of q.rows) {
        for (const f of row.files) {
          if (driveOfFile.has(f.id)) continue;
          driveOfFile.set(f.id, byId.get(row.accountDriveId)!);
          files.push(f);
        }
      }
      nextDay = { date: q.day, files };
      queuedRowIds = q.rows.map((r) => r.id);
    }
    log(`  Queue: ${span.days} day(s) left${span.first ? `  (${span.first} → ${span.last})` : ''}`);
  } else {
    // Each drive dated by its own start; the days merged into one timeline.
    const merged = new Map<string, TraversedFile[]>();
    for (const src of sources) {
      if (sources.length > 1) log(`  Drive: ${src.label}`);
      let files = await timed('file_discovery', () =>
        gatherFilesAuto(src.folderId, src.label, args.newestFirst),
      );
      // Campaign scans also gather each piece's folder, tagging files with
      // their piece. Piece-tagged copies WIN on id collision (a piece folder
      // nested inside the campaign root would otherwise double-count).
      if (piecesById.size > 0) {
        const byId = new Map(files.map((f) => [f.id, f]));
        for (const [pieceId, info] of piecesById) {
          const pieceFiles = await timed('file_discovery', () =>
            gatherFilesRecursive(
              info.driveFolderId,
              `${ctx.name} · ${info.name}`,
              args.newestFirst,
            ),
          );
          for (const f of pieceFiles) byId.set(f.id, { ...f, pieceId });
        }
        files = Array.from(byId.values());
        log(`  + piece folders gathered (${piecesById.size}) → total ${files.length} files`);
      }
      log(`  Files in folder: ${files.length}`);
      const fresh = files.filter((f) => !driveOfFile.has(f.id));
      for (const f of fresh) driveOfFile.set(f.id, src.drive);
      const driveStart = await timed('drive_start', () => driveStartTime(src.folderId));
      for (const d of groupFilesByDate(fresh, { listedAt, driveStart })) {
        const bucket = merged.get(d.date);
        if (bucket) bucket.push(...d.files);
        else merged.set(d.date, d.files);
      }
    }
    activeDates = [...merged.entries()]
      .map(([date, files]) => ({ date, files }))
      .filter((d) => args.flat || d.date < lineYmd)
      .sort((a, b) => a.date.localeCompare(b.date));
    if (args.newestFirst) activeDates.reverse();
    span = {
      days: activeDates.length,
      first: activeDates[0]?.date ?? null,
      last: activeDates[activeDates.length - 1]?.date ?? null,
    };
    if (activeDates.length > 0) {
      log(`  Active days: ${activeDates.length}  (${span.first} → ${span.last})`);
    }
    // Each drive keeps its own cursor (D48). A file is pending while its day
    // is past its drive's cursor, so a drive linked later still has its whole
    // history read, and no day is read twice.
    const pendingFiles = (d: DayBucket): TraversedFile[] =>
      d.files.filter((f) => {
        const cursor = driveOfFile.get(f.id)?.bootstrapCursor ?? null;
        return !cursor || d.date > cursor;
      });
    // --flat: one scan over EVERYTHING, stamped today. Ignores the cursor,
    // skips the historical day-walk entirely.
    if (args.flat) {
      nextDay =
        activeDates.length > 0
          ? { date: lineYmd, files: activeDates.flatMap((d) => d.files) }
          : undefined;
    } else {
      for (const d of activeDates) {
        const files = pendingFiles(d);
        if (files.length > 0) {
          nextDay = { date: d.date, files };
          break;
        }
      }
    }
  }
  log('');

  if (args.dryrun) {
    log('  --dryrun is set: nothing will be written to the DB.');
  } else {
    log('  ⚠ Persisting to DB (system-staff attribution). Use --dryrun to preview.');
  }
  log('');

  // ── One-day scan ─────────────────────────────────────────────────────────
  //
  // Locked invariant: **one scan = one active day of file CRUD**. Each
  // invocation scans the oldest pending day, processes its files, records the
  // day, and returns. Walking N days = N invocations — the queue chains
  // continuations one row at a time via backfill-queue.ts; CLI users loop
  // manually.
  //
  // Why one-day-per-scan:
  //   - cursor advancement is unambiguous (scansProcessed ∈ {0,1})
  //   - persist failure can throw without losing other days' work
  //     (there are no other days in this run)
  //   - the structure walk's cost is amortized across the chain at
  //     the queue level, not the engine level
  //   - re-scan overlap on continuation chunks becomes impossible by
  //     construction

  let scansDone = 0;
  let filesProcessed = 0;
  const initialCursor: string | null = ctx.driveBootstrapCursor;
  let finalCursor: string | null = initialCursor;
  let bootstrapCompleted: boolean;
  if (!nextDay) {
    log(rule(`No active days past ${initialCursor ?? '(start)'} — bootstrap caught up`));
    bootstrapCompleted = true;
    // Persist the completion flag even when no day was processed —
    // signals to the queue and UI that bootstrap is done. Cursor stays
    // at the last processed day (or null if the drive was empty).
    if (!args.dryrun) {
      for (const src of sources) {
        if (src.drive.bootstrapCompletedAt) continue;
        await timed('persist_cursor', () =>
          persistDriveCursor(ctx.accountId, src.drive, src.drive.bootstrapCursor ?? lineYmd, true),
        );
      }
    }
  } else {
    log(
      rule(
        `Scan: ${nextDay.date}  (${nextDay.files.length} file${nextDay.files.length === 1 ? '' : 's'})`,
      ),
    );
    filesProcessed = nextDay.files.length;
    log('');

    const scanStart = Date.now();
    const outcome = await processBatch(nextDay.files, {
      ctx,
      attributor,
      nameDirectory,
      folderPathById,
      piecesById: piecesById.size > 0 ? piecesById : null,
      familyByCampaignId,
      application: args.dryrun ? 'dryrun' : 'apply',
      editedAt: nextDay.date,
      concurrency: args.concurrency ?? DEFAULT_CONCURRENCY,
      driveSyncRunId: args.driveSyncRunId ?? null,
    });
    const scanMs = Date.now() - scanStart;

    // ── Print synthesized status_markdowns for this scan ──────────────
    log('');
    log(
      `  ── Synthesized (${outcome.synthesized.length} entit${outcome.synthesized.length === 1 ? 'y' : 'ies'}) ──`,
    );
    if (outcome.synthesized.length === 0) {
      log('     (no entities synthesized this scan)');
    }
    for (const result of outcome.synthesized) {
      log('');
      const header =
        result.entityStatus === 'account'
          ? `Account: "${result.entityName}"`
          : result.entityStatus === 'piece'
            ? `Piece: "${result.entityName}"`
            : result.entityStatus === 'existing'
              ? `Campaign (existing): "${result.entityName}"`
              : `Campaign (NEW candidate): "${result.entityName}"`;
      log(`  ▸ ${header}`);
      log(
        `     ${result.observationsCount} obs / ${result.filesCount} file(s)  ·  synthesis ${fmtMs(result.synthesisMs)}`,
      );
      if (result.distillResult) {
        log(
          `     distill: ${result.distillResult.proposalsCreated} field changes / ${result.distillResult.notesWritten} notes`,
        );
      }
      // D2 (#38): candidate insights assembled from the distilled output.
      // In-memory only — the acceptance surface until D4 persists them.
      if (result.candidates.length > 0) {
        log(
          `     candidates: ${result.candidates.length} insight candidate(s) (not persisted — D2)`,
        );
        for (const c of result.candidates) {
          const scope =
            c.entityType === 'account'
              ? `account ${c.entityId}`
              : `campaign(${c.entityStatus}) ${c.entityId}`;
          const text = c.text.length > 100 ? `${c.text.slice(0, 100)}…` : c.text;
          log(`       · [${c.origin}] "${text}"`);
          log(
            `         ${scope}  ·  account ${c.accountId}  ·  ${c.sourceFileIds.length} source file(s)  ·  confidence ${c.confidence.toFixed(2)}`,
          );
        }
      }
      log('     ┌── status_markdown ──────────────────');
      for (const line of result.synthesizedMarkdown.split('\n')) {
        log(`     │ ${line}`);
      }
      log('     └─────────────────────────────────────');
      if (result.synthesizedSensitiveMarkdown) {
        log('     ┌── status_sensitive_markdown ────── ⚠ restricted');
        for (const line of result.synthesizedSensitiveMarkdown.split('\n')) {
          log(`     │ ${line}`);
        }
        log('     └─────────────────────────────────────');
      }
    }

    // D3 (#39): flag-gated reconciliation over the scan's aggregated
    // candidates. Op producer only — zero DB writes in any mode. Fails
    // soft (a missing preset on an unseeded dev DB must not kill the
    // scan print).
    if (config.INSIGHT_RECONCILE === 'dryrun' && outcome.candidates.length > 0) {
      log('');
      log(
        `  ── Reconciliation ops (${outcome.candidates.length} candidate(s) — D3 dryrun, not persisted) ──`,
      );
      try {
        const reconcileStart = Date.now();
        const ops = await reconcileCandidates(outcome.candidates, {
          warn: (m) => log(`     ⚠ ${m}`),
        });
        for (const op of ops) {
          const c = op.candidate;
          const text = c.text.length > 100 ? `${c.text.slice(0, 100)}…` : c.text;
          const scope =
            c.entityType === 'account'
              ? `account ${c.entityId}`
              : `campaign(${c.entityStatus ?? 'existing'}) ${c.entityId}`;
          const targetIdx = op.targetInsightId
            ? op.retrieval.neighborIds.indexOf(op.targetInsightId)
            : -1;
          const distance = targetIdx >= 0 ? op.retrieval.distances[targetIdx] : undefined;
          const parts = [
            `confidence ${op.confidence.toFixed(2)}`,
            `retrieved ${op.retrieval.neighborIds.length}/${op.retrieval.k}`,
          ];
          if (op.targetInsightId) {
            parts.unshift(
              `target ${op.targetInsightId}${distance !== undefined ? ` (d=${distance.toFixed(3)})` : ''}`,
            );
          }
          if (op.demotedFrom) parts.push(`demoted from ${op.demotedFrom}`);
          if (op.unresolvedEntity) parts.push('unresolved entity');
          log(`     · ${op.op}  "${text}"`);
          log(`         ${scope}  ·  ${parts.join('  ·  ')}`);
        }
        log(`     ✓ ${ops.length} op(s) in ${fmtMs(Date.now() - reconcileStart)}`);
      } catch (err) {
        log(`     ⚠ reconcile skipped: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    log('');
    log(`  ✓ Scan done in ${fmtMs(scanMs)}  (${nextDay.date})`);
    log('');

    // Day-commit gate: a synthesis/apply/propose failure means at least
    // one entity's day is NOT recorded. Throw BEFORE the cursor persists
    // so the queue retry re-runs this day — the alternative is silent
    // permanent loss (the day-walk never revisits a committed day).
    // Dryrun previews report the count but complete normally.
    if (!args.dryrun && outcome.stage3Failures > 0) {
      throw new Error(
        `${outcome.stage3Failures} entity stage-3 failure(s) on ${nextDay.date} — day NOT committed; the queue retry re-runs it`,
      );
    }
    // Same for the Drive name index: a snapshot row that failed to write
    // leaves its file stale there, and a committed day is never revisited.
    // The retry writes the day's rows again (append-only: one more row per
    // file for every failed attempt).
    if (!args.dryrun && outcome.snapshotWriteFailures > config.SNAPSHOT_WRITE_FAILURE_LIMIT) {
      throw new Error(
        `${outcome.snapshotWriteFailures} snapshot write failure(s) on ${nextDay.date} (SNAPSHOT_WRITE_FAILURE_LIMIT=${config.SNAPSHOT_WRITE_FAILURE_LIMIT}) — day NOT committed; the queue retry re-runs it`,
      );
    }

    scansDone = 1;
    finalCursor = nextDay.date;

    // Record the day. NO try/catch — failure must propagate. With only one
    // day per chunk, swallowing here would leave the row reporting
    // `completed` while the day stays pending. Synthesis writes are already
    // committed above (processBatch with persist=true), so letting this
    // throw doesn't lose observation data — only the day's record, which the
    // next chunk redoes from the same starting point.
    if (queueMode) {
      const done = await timed('queue_drain', () =>
        drainDay(
          sources.map((src) => src.drive as ScopeDrive & { id: string }),
          nextDay.date,
          queuedRowIds,
        ),
      );
      bootstrapCompleted = [...done.values()].every(Boolean);
    } else {
      // Every drive has now passed this day. One is done when none of its
      // files is on a later day; the scope is done when every drive is.
      // Only a file still pending (past its drive's cursor) counts; decided
      // before any cursor moves.
      const day = nextDay.date;
      const laterFor = (drive: ScopeDrive): boolean =>
        !args.flat &&
        activeDates.some(
          (d) =>
            d.date > day &&
            (!drive.bootstrapCursor || d.date > drive.bootstrapCursor) &&
            d.files.some((f) => driveOfFile.get(f.id) === drive),
        );
      const doneByDrive = new Map(sources.map((src) => [src.drive, !laterFor(src.drive)]));
      bootstrapCompleted = [...doneByDrive.values()].every(Boolean);
      if (!args.dryrun) {
        for (const src of sources) {
          const cursor = src.drive.bootstrapCursor;
          const ymd = cursor && cursor > day ? cursor : day;
          await timed('persist_cursor', () =>
            persistDriveCursor(ctx.accountId, src.drive, ymd, doneByDrive.get(src.drive)!),
          );
        }
      }
    }
  }

  const overallMs = Date.now() - overallStart;
  log(
    rule(
      `Backfill done — ${scansDone} scan / ${filesProcessed} file${filesProcessed === 1 ? '' : 's'} processed in ${fmtMs(overallMs)}`,
    ),
  );

  // Phase summary goes LAST so it survives the 40-line tailLogSummary
  // and appears in the gub-admin Recent backfill requests row.
  printPhaseSummary(overallMs);
  log('');

  return {
    scansProcessed: scansDone,
    filesProcessed,
    durationMs: overallMs,
    finalCursorYmd: finalCursor !== initialCursor ? finalCursor : null,
    day: scansDone > 0 ? (nextDay?.date ?? null) : null,
    activeDaysFirst: span.first,
    activeDaysLast: span.last,
    activeDaysCount: span.days,
    structureOnlyMode: false,
    bootstrapCompleted,
  };
}
