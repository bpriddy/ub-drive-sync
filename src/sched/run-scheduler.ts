/**
 * The scheduler (D54, ub-drive-sync#115): one long-lived execution that
 * claims every pending request, backfill (`bootstrap`) and `forward` alike,
 * and runs them through the scheduler (core.ts), many scopes at once. A
 * backfill request runs its scope's queue (D53) day by day
 * (BackfillScopeSource); a forward request runs its Activity window as one
 * day (ForwardScopeSource). Run by the `scheduler`, `backfill-pending` and
 * `forward-all` modes (main.ts).
 *
 * Wiring:
 *   - the Scheduler, with SchedMetrics observing it and every limit on one
 *     clock, ticked on a timer for its `[sched.util]` lines;
 *   - the file slots (limits().fileSlots) and a reserving probe (probe.ts)
 *     over the Drive limiter, the Workspace pacers, the download budget's
 *     shape and NATIVE_READS_MAX;
 *   - the Drive limiter's in-flight cap following limits().driveAimd.
 *
 * Claims: while it has room for more open scopes it claims pending requests
 * of both modes (claimPendingRequests), oldest first, one per scope, never a
 * scope with a running row: a scope's forward window and its backfill never
 * run at once. Each claimed request first prepares outside the scheduler's
 * one-at-a-time day opening: a backfill lists the drives that have no queue
 * yet (at most `listingConcurrency` scopes at once), a forward request reads
 * its Activity window and the changed files' metadata. Then it joins the
 * scheduler. Every row held is in one batched heartbeat. With nothing
 * claimed and nothing running for `idleExitMs` it exits.
 *
 * Ending: a drained scope completes its request, a scope out of retries
 * fails it (both in the source). A trial stop, a scope not on the queue, a
 * stop (the abort signal: Cloud Run's SIGTERM) or the exit hands the scope
 * back: one transaction, exactly one pending row, at its place in line. A
 * scope with a task still running is never handed back: on a stop the
 * runner waits up to `stopGraceMs` for its tasks; one still running then
 * keeps its request `running`, which the stale reclaim hands back once the
 * process is gone, so a scope never ends up with no pending request or two.
 */
import { config } from '../config';
import { limits, setLimitsObserver, type Limits } from '../limits';
import { driveLimiterInstance, type DriveRateLimiter } from '../drive/client';
import { workspacePacers } from '../drive/pacing';
import { log } from '../scan/output';
import {
  ClaimHeartbeat,
  claimPendingRequests,
  reclaimStaleClaims,
  resolveScopeFilter,
  type ClaimedRequest,
  type ScopeFilter,
} from '../drive/backfill-queue';
import { BackfillScopeSource, type BackfillScopeSourceOptions } from '../backfill/scope-source';
import { ForwardScopeSource } from '../forward/scope-source';
import { CapacityCounter } from '../limits/counter';
import { Scheduler, type RunResult } from './core';
import { SchedMetrics } from './metrics';
import { ReservingProbe, type GatePacer } from './probe';
import type { ResourceName, ScopeSource } from './types';
import {
  schedulerLockHolder,
  tryAcquireSchedulerLock,
  type SchedulerKind,
  type SchedulerLock,
} from './instance-lock';

/** The modes the scheduler claims. */
export const SCHEDULED_MODES = ['bootstrap', 'forward'] as const;

/** A claimed request's ScopeSource, as the runner drives it (backfill or forward). */
export interface ClaimedScope extends ScopeSource {
  readonly request: ClaimedRequest;
  /** How the scope ended; 'running' until it does. */
  readonly end: string;
  readonly daysMerged: number;
  readonly daysFailed: number;
  readonly lastError: string | null;
  /** The rows it holds `running`: heartbeated while held. */
  readonly liveRunIds: string[];
  /** A task of the scope is running: never hand it back under that task. */
  readonly busy: boolean;
  /** Before the scope joins the scheduler; rejects once the request has failed. */
  prepare(): Promise<void>;
  /** Back to pending at its place in line (one pending row). */
  handBack(why: string): Promise<boolean>;
  /** Retry completing rows whose work is done. */
  flushUndone(): Promise<void>;
}

/** What the runner calls outside itself; the tests replace them. */
export interface RunSchedulerDeps {
  claim: typeof claimPendingRequests;
  resolveFilter: typeof resolveScopeFilter;
  reclaim: typeof reclaimStaleClaims;
  heartbeat: (liveIds: () => string[]) => { start(): void; stop(): void };
  /** A forward request's source, or a backfill's (`o` holds the trial limits). */
  makeSource: (req: ClaimedRequest, o: BackfillScopeSourceOptions) => ClaimedScope;
  driveLimiter: () => DriveRateLimiter;
  pacers: Record<'docs' | 'slides' | 'sheets', GatePacer>;
  limits: () => Limits;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Where the metrics and the `[sched.run]` line go (the scan log). */
  emit: (line: string) => void;
  /** The single-instance guard (instance-lock.ts): null when another scheduler runs. */
  lock: (kind: SchedulerKind) => Promise<SchedulerLock | null>;
  /** Which kind of scheduler holds the lock, null when none. */
  lockHolder: () => Promise<SchedulerKind | null>;
}

const DEFAULT_DEPS: RunSchedulerDeps = {
  claim: claimPendingRequests,
  resolveFilter: resolveScopeFilter,
  reclaim: reclaimStaleClaims,
  heartbeat: (liveIds) => new ClaimHeartbeat(liveIds),
  makeSource: (req, o) =>
    req.mode === 'forward'
      ? new ForwardScopeSource(req, {
          beginRead: o.beginRead,
          maxDayAttempts: o.maxDayAttempts,
          retryBaseMs: o.retryBaseMs,
        })
      : new BackfillScopeSource(req, o),
  driveLimiter: driveLimiterInstance,
  pacers: workspacePacers,
  limits,
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  emit: (line) => log(line),
  lock: (kind) => tryAcquireSchedulerLock(kind, undefined, { log }),
  lockHolder: () => schedulerLockHolder(),
};

export interface RunSchedulerOptions {
  /** account_drive or account ids (SCHED_SCOPE_FILTER): only their scopes are claimed, both modes. */
  scopeFilter?: readonly string[] | undefined;
  /** Backfill trial limits (forward requests run their one window regardless). */
  maxDays?: number | undefined;
  stopAfterFullDays?: number | undefined;
  fullDayMinFiles?: number;
  /** Exit after this long with nothing claimed and nothing running. */
  idleExitMs: number;
  /** How often to look for new pending requests while running. */
  claimEveryMs?: number;
  /** How often the metrics are ticked. */
  tickEveryMs?: number;
  maxOpenScopes?: number;
  /** Backfill scopes listing their drives' first queue at once (forward windows don't wait on it). */
  listingConcurrency?: number;
  /** On a stop, how long to wait for running tasks before handing scopes back. */
  stopGraceMs?: number;
  /** Stop: no new work, idle scopes handed back (main.ts aborts it on SIGTERM). */
  signal?: AbortSignal;
  /** How often a full scheduler retries the lock while a filtered trial holds it. */
  lockWaitEveryMs?: number;
  /** Passed to each ScopeSource (retry backoff, attempts). */
  source?: Pick<BackfillScopeSourceOptions, 'maxDayAttempts' | 'retryBaseMs' | 'deps'>;
  deps?: Partial<RunSchedulerDeps>;
}

export interface ScopeSummary {
  scope: string;
  requestId: string;
  end: string;
  daysMerged: number;
  daysFailed: number;
  daysPerHour: number;
  lastError: string | null;
}

/** The mode's outcome; `failed` and `requeuedAtExit` set the exit code (exit-code.ts). */
export interface SchedulerRunSummary {
  /** Another scheduler holds the lock: this one did nothing. */
  skipped: boolean;
  scopes: ScopeSummary[];
  daysMerged: number;
  daysFailed: number;
  /** Scopes out of retries: their request failed. */
  failed: number;
  /** Always 0: a scope handed back is not a failure (it keeps its place). */
  requeuedAtExit: number;
  /** Scopes handed back to pending (a stop, a trial limit, not on the queue). */
  released: number;
  /** Scopes stopped by a trial limit (counted in `released` too). */
  trialStopped: number;
  /** Scopes left running at a stop (a task outlived the grace): the stale reclaim hands them back. */
  leftRunning: number;
  /** The run stopped because its lock was lost (instance-lock.ts). */
  lockLost?: boolean;
  durationMs: number;
  peakRssMiB: number;
}

const DEFAULT_CLAIM_EVERY_MS = 5_000;
const DEFAULT_TICK_EVERY_MS = 5_000;
const DEFAULT_LISTING_CONCURRENCY = 2;
/** Cloud Run kills the container 10 s after SIGTERM. */
const DEFAULT_STOP_GRACE_MS = 8_000;
/** The stale-row reclaim also runs while the process lives (rows of a dead other execution). */
const RECLAIM_EVERY_MS = 5 * 60_000;
const DEFAULT_LOCK_WAIT_EVERY_MS = 30_000;

/**
 * Take the lock. When a filtered trial holds it, a full scheduler waits for
 * the trial to end: the trial never claims the other scopes. Any other
 * holder (or a filtered scheduler finding it held) means skip.
 */
async function acquireInstance(
  o: RunSchedulerOptions,
  d: RunSchedulerDeps,
): Promise<SchedulerLock | null> {
  const kind: SchedulerKind = o.scopeFilter?.length ? 'filtered' : 'all';
  let waiting = false;
  for (;;) {
    const instance = await d.lock(kind);
    if (instance) return instance;
    if (kind === 'filtered' || o.signal?.aborted) return null;
    const holder = await d.lockHolder();
    // Released between the two checks: try again straight away.
    if (holder === null) continue;
    if (holder === 'all') return null;
    if (!waiting) {
      log('[sched] a filtered trial scheduler holds the lock; waiting for it to finish');
      waiting = true;
    }
    await d.sleep(o.lockWaitEveryMs ?? DEFAULT_LOCK_WAIT_EVERY_MS);
  }
}

export async function runScheduler(o: RunSchedulerOptions): Promise<SchedulerRunSummary> {
  const d: RunSchedulerDeps = { ...DEFAULT_DEPS, ...o.deps };
  const startedAt = d.now();
  // One scheduler at a time (instance-lock.ts), held for the whole run.
  const instance = await acquireInstance(o, d);
  if (!instance) {
    log('[sched] another scheduler is running; its idle claim picks up new requests');
    return {
      skipped: true,
      scopes: [],
      daysMerged: 0,
      daysFailed: 0,
      failed: 0,
      requeuedAtExit: 0,
      released: 0,
      trialStopped: 0,
      leftRunning: 0,
      lockLost: false,
      durationMs: d.now() - startedAt,
      peakRssMiB: 0,
    };
  }
  // A lost lock stops the run like SIGTERM does: no new work, scopes handed back.
  const stop = new AbortController();
  const onStop = (): void => stop.abort();
  const onLost = (): void => {
    lockLost = true;
    log('[sched] the scheduler lock was lost; stopping and handing scopes back');
    stop.abort();
  };
  let lockLost = false;
  o.signal?.addEventListener('abort', onStop);
  if (o.signal?.aborted) stop.abort();
  instance.lost.addEventListener('abort', onLost);
  if (instance.lost.aborted) onLost();
  try {
    const summary = await runLocked({ ...o, signal: stop.signal }, d, startedAt);
    return { ...summary, lockLost };
  } finally {
    o.signal?.removeEventListener('abort', onStop);
    instance.lost.removeEventListener('abort', onLost);
    await instance.release().catch((err: unknown) =>
      console.error(
        JSON.stringify({
          msg: 'sched.lock_release_failed',
          error: err instanceof Error ? err.message : String(err),
        }),
      ),
    );
  }
}

async function runLocked(
  o: RunSchedulerOptions,
  d: RunSchedulerDeps,
  startedAt: number,
): Promise<SchedulerRunSummary> {
  const lim = d.limits();
  const drive = d.driveLimiter();

  const capacity = (r: ResourceName): number => {
    switch (r) {
      case 'fileSlot':
        return lim.fileSlots.capacity;
      case 'gemini':
        return lim.gemini.capacity;
      case 'cpuParse':
        return lim.cpuParse.capacity;
      case 'db':
        return lim.db.capacity;
      case 'drive':
        return drive.maxCallsInFlight;
      default:
        // Docs, Slides, Sheets are paced, not capped; the byte budget isn't reported.
        return Infinity;
    }
  };
  const metrics = new SchedMetrics({ now: d.now, capacity, emit: d.emit });
  setLimitsObserver(metrics);
  drive.setMaxInFlight(lim.driveAimd.value);
  const unsubAimd = lim.driveAimd.subscribe((n) => drive.setMaxInFlight(n));

  const probe = new ReservingProbe({
    pacers: {
      drive: {
        delayUntilNextMs: () => drive.delayUntilNextMs(),
        onStart: (fn) => drive.onCallStart(fn),
      },
      docs: d.pacers.docs,
      slides: d.pacers.slides,
      sheets: d.pacers.sheets,
    },
    drive,
    bytes: {
      capacityBytes: config.DOWNLOAD_INFLIGHT_BYTES,
      heavyBytes: config.DOWNLOAD_HEAVY_BYTES,
    },
    nativeReadsMax: config.NATIVE_READS_MAX,
  });
  const maxOpenScopes = o.maxOpenScopes ?? config.MAX_OPEN_SCOPES;
  const scheduler = new Scheduler({
    fileSlots: lim.fileSlots,
    probe,
    observer: metrics,
    maxOpenScopes,
    now: d.now,
    sleep: d.sleep,
  });
  const listings = new CapacityCounter(
    'fileSlot',
    o.listingConcurrency ?? DEFAULT_LISTING_CONCURRENCY,
  );

  /** Scopes claimed and not yet settled: listing, or in the scheduler. */
  const sources: ClaimedScope[] = [];
  /** What finished scopes leave behind: only their summary (memory stays flat). */
  const finished: ScopeSummary[] = [];
  /** Rows not to claim again in this process (ours, and those handed back). */
  const excluded = new Set<string>();
  let released = 0;
  let trialStopped = 0;
  let leftRunning = 0;
  let daysMerged = 0;
  let daysFailed = 0;
  /** Prepares in flight (listings, forward windows): the loop doesn't exit idle under them. */
  let listing = 0;
  /** The same, as promises: a stop gives them the grace too. */
  const preparing = new Set<Promise<void>>();

  const heartbeat = d.heartbeat(() => sources.flatMap((s) => s.liveRunIds));
  const ticker = setInterval(() => metrics.tick(), o.tickEveryMs ?? DEFAULT_TICK_EVERY_MS);
  ticker.unref();

  let stopping = false;
  let wake: (() => void) | null = null;
  const onAbort = (): void => {
    stopping = true;
    wake?.();
  };
  o.signal?.addEventListener('abort', onAbort);
  if (o.signal?.aborted) stopping = true;

  const summarize = (s: ClaimedScope, end: string): ScopeSummary => ({
    scope: s.scope,
    requestId: s.request.id,
    end,
    daysMerged: s.daysMerged,
    daysFailed: s.daysFailed,
    daysPerHour: round2(metrics.scopeRate(s.scope).daysPerHour),
    lastError: s.lastError,
  });

  /** Drop a settled scope, keeping only its summary. */
  const retire = (s: ClaimedScope, end: string): void => {
    const i = sources.indexOf(s);
    if (i >= 0) sources.splice(i, 1);
    finished.push(summarize(s, end));
  };

  /** Hand an idle scope back (one transaction; one pending row). */
  const handBack = async (s: ClaimedScope, why: string): Promise<boolean> => {
    try {
      if (await s.handBack(why)) released++;
      return true;
    } catch (err) {
      // Left running: the stale reclaim hands it back once the process is gone.
      console.error(
        JSON.stringify({
          msg: 'sched.hand_back_failed',
          scope: s.scope,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return false;
    }
  };

  /** Settle what each newly ended scope leaves behind. */
  const settleEnded = async (): Promise<void> => {
    for (const s of [...sources]) {
      if (s.end === 'running' || s.busy) continue;
      if (s.end === 'trial-stopped') {
        trialStopped++;
        await handBack(s, `trial stop after ${s.daysMerged} day(s) (scheduler); queue intact`);
      } else if (s.end === 'not-on-queue') {
        await handBack(s, 'not on the backfill queue: left for backfill-pending');
      } else {
        await s.flushUndone();
      }
      retire(s, s.end);
    }
  };

  let runP: Promise<RunResult> | null = null;
  const startRun = (): void => {
    runP = scheduler.run().then((r) => {
      daysMerged += r.daysMerged;
      daysFailed += r.daysFailed;
      runP = null;
      wake?.();
      return r;
    });
  };

  /**
   * Prepare a claimed scope (a backfill's new drives' listing, bounded; a
   * forward request's window), then hand it to the scheduler.
   */
  const admit = (s: ClaimedScope): void => {
    listing++;
    const slot: Promise<() => void> =
      s.request.mode === 'forward' ? Promise.resolve(() => undefined) : listings.acquire();
    const p: Promise<void> = slot
      .then(async (release) => {
        try {
          if (stopping) return;
          await s.prepare();
          // Stopping, or nothing to run (a forward scope with nothing to sync).
          if (stopping || s.end !== 'running') return;
          scheduler.addScope(s);
          if (!runP) startRun();
        } catch {
          // prepare() failed the request after its retries: settleEnded retires it.
        } finally {
          release();
        }
      })
      .finally(() => {
        listing--;
        preparing.delete(p);
        wake?.();
      });
    preparing.add(p);
  };

  let filter: ScopeFilter | null = null;
  try {
    await d.reclaim();
    let lastReclaim = d.now();
    if (o.scopeFilter && o.scopeFilter.length > 0) {
      filter = await d.resolveFilter(o.scopeFilter);
      log(`[sched.run] scope filter: ${JSON.stringify(filter)}`);
    }
    heartbeat.start();

    let idleSince = d.now();
    while (!stopping) {
      await settleEnded();
      const room = maxOpenScopes - sources.length;
      if (room > 0) {
        if (d.now() - lastReclaim >= RECLAIM_EVERY_MS) {
          await d.reclaim();
          lastReclaim = d.now();
        }
        // A failed claim (its transaction timing out, say) is retried at the
        // next look; it must not end the run and every scope open in it.
        const claimed = await d
          .claim({
            modes: SCHEDULED_MODES,
            limit: room,
            excludeIds: [...excluded],
            filter,
          })
          .catch((err: unknown) => {
            console.error(
              JSON.stringify({
                msg: 'sched.claim_failed',
                error: err instanceof Error ? err.message : String(err),
              }),
            );
            return [];
          });
        for (const req of claimed) {
          excluded.add(req.id);
          const s = d.makeSource(req, {
            maxDays: o.maxDays,
            stopAfterFullDays: o.stopAfterFullDays,
            fullDayMinFiles: o.fullDayMinFiles ?? 100,
            beginRead: (p) => probe.begin(p),
            ...o.source,
          });
          sources.push(s);
          log(
            `[sched.run] claimed ${req.mode} ${req.id} (${s.scope}, requested ${req.requestedAt.toISOString()})`,
          );
          admit(s);
        }
      }
      if (runP || listing > 0 || sources.length > 0) idleSince = d.now();
      else if (d.now() - idleSince >= o.idleExitMs) break;
      // Wait for the next look: the run ending, a listing ending, the claim interval, or a stop.
      await new Promise<void>((r) => {
        wake = r;
        void d.sleep(o.claimEveryMs ?? DEFAULT_CLAIM_EVERY_MS).then(r);
      });
      wake = null;
    }
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
    // No new work; the tasks running and the prepares in flight get the grace
    // to settle (a merge that completes in it hands back cleanly after it).
    if (runP || preparing.size > 0) {
      const settled = Promise.all([runP ? scheduler.stop().then(() => runP) : null, ...preparing]);
      await Promise.race([settled, d.sleep(o.stopGraceMs ?? DEFAULT_STOP_GRACE_MS)]);
    }
    await settleEnded();
    const why = 'released: the scheduler stopped before this scope finished; queue intact';
    for (const s of [...sources]) {
      if (s.busy) {
        // A task still writes for it: never hand it back under that task.
        leftRunning++;
        console.warn(
          JSON.stringify({
            msg: 'sched.left_running',
            scope: s.scope,
            requestId: s.request.id,
            hint: 'a task outlived the stop grace; the stale reclaim hands the request back',
          }),
        );
        retire(s, 'running');
        continue;
      }
      await handBack(s, why);
      retire(s, 'released');
    }
    heartbeat.stop();
    clearInterval(ticker);
    unsubAimd();
    probe.close();
    setLimitsObserver(undefined);
  }

  const peakRssMiB = Math.round((process.resourceUsage().maxRSS * 1024) / 1024 / 1024);
  const summary: SchedulerRunSummary = {
    skipped: false,
    scopes: finished,
    daysMerged,
    daysFailed,
    failed: finished.filter((s) => s.end === 'failed').length,
    requeuedAtExit: 0,
    released,
    trialStopped,
    leftRunning,
    durationMs: d.now() - startedAt,
    peakRssMiB,
  };
  d.emit(`[sched.run] ${JSON.stringify(summary)}`);
  return summary;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
