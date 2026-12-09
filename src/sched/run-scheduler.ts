/**
 * The `scheduler` mode (D54, ub-drive-sync#115): one long-lived execution
 * that claims every pending backfill request and runs each scope's queue
 * through the scheduler (core.ts), many scopes at once.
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
 * (claimPendingRequests), one ScopeSource each, and holds them with one
 * batched heartbeat. With nothing claimed and nothing running for
 * `idleExitMs` it exits. On stop (the abort signal: Cloud Run's SIGTERM) or
 * exit, a scope still open goes back to pending at its old place in line,
 * its queue intact; so does a scope stopped by a trial limit.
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
  releaseClaim,
  requeueScope,
  resolveScopeFilter,
  type ClaimedRequest,
  type ScopeFilter,
} from '../drive/backfill-queue';
import { BackfillScopeSource, type BackfillScopeSourceOptions } from '../backfill/scope-source';
import { Scheduler, type RunResult } from './core';
import { SchedMetrics } from './metrics';
import { ReservingProbe, type GatePacer } from './probe';
import type { ResourceName } from './types';

/** What the runner calls outside itself; the tests replace them. */
export interface RunSchedulerDeps {
  claim: typeof claimPendingRequests;
  resolveFilter: typeof resolveScopeFilter;
  release: typeof releaseClaim;
  requeue: typeof requeueScope;
  reclaim: typeof reclaimStaleClaims;
  heartbeat: (liveIds: () => string[]) => { start(): void; stop(): void };
  makeSource: (req: ClaimedRequest, o: BackfillScopeSourceOptions) => BackfillScopeSource;
  driveLimiter: () => DriveRateLimiter;
  pacers: Record<'docs' | 'slides' | 'sheets', GatePacer>;
  limits: () => Limits;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Where the metrics and the `[sched.run]` line go (the scan log). */
  emit: (line: string) => void;
}

const DEFAULT_DEPS: RunSchedulerDeps = {
  claim: claimPendingRequests,
  resolveFilter: resolveScopeFilter,
  release: releaseClaim,
  requeue: requeueScope,
  reclaim: reclaimStaleClaims,
  heartbeat: (liveIds) => new ClaimHeartbeat(liveIds),
  makeSource: (req, o) => new BackfillScopeSource(req, o),
  driveLimiter: driveLimiterInstance,
  pacers: workspacePacers,
  limits,
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  emit: (line) => log(line),
};

export interface RunSchedulerOptions {
  /** account_drive or account ids (SCHED_SCOPE_FILTER): only their scopes are claimed. */
  scopeFilter?: readonly string[] | undefined;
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
  /** Stop: no new work, claims released (main.ts aborts it on SIGTERM). */
  signal?: AbortSignal;
  /** Passed to each ScopeSource (retry backoff, attempts). */
  source?: Pick<BackfillScopeSourceOptions, 'maxDayAttempts' | 'retryBaseMs'>;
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
  scopes: ScopeSummary[];
  daysMerged: number;
  daysFailed: number;
  /** Scopes whose day ran out of retries: their rows failed. */
  failed: number;
  /** Always 0: a scope handed back is not a failure (it keeps its place). */
  requeuedAtExit: number;
  /** Scopes handed back to pending (stopped, or not on the queue). */
  released: number;
  /** Scopes stopped by a trial limit, their request back to pending. */
  trialStopped: number;
  durationMs: number;
  peakRssMiB: number;
}

const DEFAULT_CLAIM_EVERY_MS = 5_000;
const DEFAULT_TICK_EVERY_MS = 5_000;
/** The stale-row reclaim also runs while the process lives (rows of a dead other execution). */
const RECLAIM_EVERY_MS = 5 * 60_000;

export async function runScheduler(o: RunSchedulerOptions): Promise<SchedulerRunSummary> {
  const d: RunSchedulerDeps = { ...DEFAULT_DEPS, ...o.deps };
  const startedAt = d.now();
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

  const sources: BackfillScopeSource[] = [];
  /** Rows not to claim again in this process (ours, and those handed back). */
  const excluded = new Set<string>();
  const handled = new Set<BackfillScopeSource>();
  let released = 0;
  let trialStopped = 0;
  let daysMerged = 0;
  let daysFailed = 0;

  const heartbeat = d.heartbeat(() =>
    sources.map((s) => s.liveRunId).filter((id): id is string => id !== null),
  );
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

  /** The row each scope handed back, so a second pass doesn't hand it back twice. */
  const handedBack = new Map<BackfillScopeSource, string | null>();

  /**
   * Hand back a scope that ended without draining: its running row back to
   * pending, or, between two days (no row running), a new pending request;
   * either way at its old place in line.
   */
  const handBack = async (s: BackfillScopeSource, why: string): Promise<void> => {
    const live = s.liveRunId;
    if (handedBack.has(s) && handedBack.get(s) === live) return;
    handedBack.set(s, live);
    try {
      if (live) {
        if (await d.release(live, why)) released++;
      } else {
        excluded.add(await d.requeue(s.request, why));
        released++;
      }
    } catch (err) {
      // Left running: the stale reclaim hands it back after 15 minutes.
      console.error(
        JSON.stringify({
          msg: 'sched.release_failed',
          scope: s.scope,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  };

  /** Settle what each newly ended scope leaves behind. */
  const settleEnded = async (): Promise<void> => {
    for (const s of sources) {
      if (s.end === 'running' || handled.has(s)) continue;
      handled.add(s);
      if (s.end === 'trial-stopped') {
        trialStopped++;
        try {
          excluded.add(
            await d.requeue(s.request, `trial stop after ${s.daysMerged} day(s) (scheduler)`),
          );
        } catch (err) {
          console.error(
            JSON.stringify({
              msg: 'sched.requeue_failed',
              scope: s.scope,
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        }
      } else if (s.end === 'not-on-queue') {
        await handBack(s, 'not on the backfill queue: left for backfill-pending');
      }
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
      const open = sources.filter((s) => s.end === 'running').length;
      const room = maxOpenScopes - open;
      if (room > 0) {
        if (d.now() - lastReclaim >= RECLAIM_EVERY_MS) {
          await d.reclaim();
          lastReclaim = d.now();
        }
        const claimed = await d.claim({
          mode: 'bootstrap',
          limit: room,
          excludeIds: [...excluded],
          filter,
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
          scheduler.addScope(s);
          log(
            `[sched.run] claimed ${req.id} (${s.scope}, requested ${req.requestedAt.toISOString()})`,
          );
        }
      }
      if (!runP && sources.some((s) => s.end === 'running')) startRun();
      if (runP) idleSince = d.now();
      else if (d.now() - idleSince >= o.idleExitMs) break;
      // Wait for the next look: the run ending, the claim interval, or a stop.
      await new Promise<void>((r) => {
        wake = r;
        void d.sleep(o.claimEveryMs ?? DEFAULT_CLAIM_EVERY_MS).then(r);
      });
      wake = null;
    }
  } finally {
    o.signal?.removeEventListener('abort', onAbort);
    // A stop hands the claims back first: Cloud Run kills the container
    // seconds after SIGTERM, and a merge may run for minutes.
    const why = 'released: the scheduler stopped before this scope finished';
    const stopped = runP ? scheduler.stop() : Promise.resolve();
    await settleEnded();
    for (const s of sources) if (s.end === 'running') await handBack(s, why);
    await stopped;
    if (runP) await runP;
    // Tasks that were running have settled: a merge that finished since has
    // completed the row handed back (its scope then needs a new request), and
    // a day opened since holds a new row.
    await settleEnded();
    for (const s of sources) {
      if (s.end !== 'running') continue;
      const before = handedBack.get(s);
      if (before !== undefined && before !== s.liveRunId) handedBack.delete(s);
      await handBack(s, why);
    }
    heartbeat.stop();
    clearInterval(ticker);
    unsubAimd();
    probe.close();
    setLimitsObserver(undefined);
  }

  const peakRssMiB = Math.round((process.resourceUsage().maxRSS * 1024) / 1024 / 1024);
  const summary: SchedulerRunSummary = {
    scopes: sources.map((s) => ({
      scope: s.scope,
      requestId: s.request.id,
      end: s.end,
      daysMerged: s.daysMerged,
      daysFailed: s.daysFailed,
      daysPerHour: round2(metrics.scopeRate(s.scope).daysPerHour),
      lastError: s.lastError,
    })),
    daysMerged,
    daysFailed,
    failed: sources.filter((s) => s.end === 'failed').length,
    requeuedAtExit: 0,
    released,
    trialStopped,
    durationMs: d.now() - startedAt,
    peakRssMiB,
  };
  d.emit(`[sched.run] ${JSON.stringify(summary)}`);
  return summary;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
