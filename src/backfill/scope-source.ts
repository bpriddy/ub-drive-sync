/**
 * One claimed scope's backfill queue, as the scheduler sees it (D54,
 * ub-drive-sync#115): a ScopeSource whose days are the queue's days (D53),
 * oldest first, each opened only after the previous one merged.
 *
 * A day runs as tasks that share its dayCollector slots (one log capture,
 * one phase timer, one usage tally): the opening, every file read, and the
 * merge. The merge is DayBatch.merge then commitDay (the gates, the drain,
 * the run row), and prints the day's phase summary last, inside the merge
 * task, so it lands in the row's log_summary.
 *
 * Run rows: the request's own row records the scope's first day; each later
 * day gets its own `drive_sync_runs` row (createDayRun), so snapshots and
 * proposals keep a run id per day and `day` is written on each.
 *
 * A failed day (a read, the merge, or a gate) is retried after a backoff, a
 * bounded number of times, as the same day: it was never drained, so
 * nextQueuedDay returns it again, on the same run row. Out of retries, the
 * row fails and the scope stops; other scopes carry on.
 */
import type { Args } from './args';
import {
  commitDay,
  openQueuedDay,
  printScanOutcome,
  NotOnQueueError,
  type CompleteRun,
  type OpenedDay,
} from './run';
import { dayCollector, log } from '../scan/output';
import { printPhaseSummary, resetPhaseTimer } from '../scan/timing';
import { withTaskContext } from '../sched/context';
import { scopeKey, type DayHandle, type FileProfile, type ScopeSource } from '../sched/types';
import { summarizeError } from '../progress';
import {
  completeDayRun,
  createDayRun,
  failDayRun,
  noteDayRetry,
  type ClaimedRequest,
} from '../drive/backfill-queue';

/** What the source calls outside itself; the tests replace them. */
export interface ScopeSourceDeps {
  openQueuedDay: typeof openQueuedDay;
  commitDay: typeof commitDay;
  printScanOutcome: typeof printScanOutcome;
  createDayRun: typeof createDayRun;
  completeDayRun: typeof completeDayRun;
  noteDayRetry: typeof noteDayRetry;
  failDayRun: typeof failDayRun;
  now: () => number;
}

const DEFAULT_DEPS: ScopeSourceDeps = {
  openQueuedDay,
  commitDay,
  printScanOutcome,
  createDayRun,
  completeDayRun,
  noteDayRetry,
  failDayRun,
  now: Date.now,
};

/** Failed attempts at one day before the scope stops (the queue's MAX_ATTEMPTS). */
const DEFAULT_MAX_DAY_ATTEMPTS = 3;
/** Retry backoff: 60 s, 120 s, … (the queue's), capped at 30 min. */
const DEFAULT_RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;

export interface BackfillScopeSourceOptions {
  /** Stop the scope after this many merged days (SCHED_MAX_DAYS). */
  maxDays?: number | undefined;
  /** Stop after this many merged days of at least `fullDayMinFiles` files. */
  stopAfterFullDays?: number | undefined;
  fullDayMinFiles?: number;
  maxDayAttempts?: number;
  retryBaseMs?: number;
  /**
   * The probe's reservation for a file that starts reading (run-scheduler.ts).
   * Called synchronously as the read starts; absent: no reservation.
   */
  beginRead?: (p: FileProfile) => { run<T>(fn: () => Promise<T>): Promise<T> };
  deps?: Partial<ScopeSourceDeps>;
}

/** Where a scope ended: what the runner does with its request. */
export type ScopeEnd =
  | 'running'
  /** The queue is drained: nothing to hand back. */
  | 'done'
  /** A trial limit was reached: its request goes back to pending, queue intact. */
  | 'trial-stopped'
  /** A day ran out of retries: its row failed. */
  | 'failed'
  /** Not on the backfill queue: backfill-pending's. */
  | 'not-on-queue';

interface CurrentDay {
  date: string;
  runId: string;
  attempts: number;
}

export class BackfillScopeSource implements ScopeSource {
  readonly scope: string;
  readonly requestedAt: Date;
  /** How the scope ended; 'running' until it does. */
  end: ScopeEnd = 'running';
  daysMerged = 0;
  daysFailed = 0;
  fullDays = 0;
  /** The last failure, for the summary. */
  lastError: string | null = null;

  private readonly deps: ScopeSourceDeps;
  private readonly maxDayAttempts: number;
  private readonly retryBaseMs: number;
  /** The request's row has recorded a day (or the scope's end). */
  private requestRowUsed = false;
  /** The day being worked on; kept across its retries. */
  private current: CurrentDay | null = null;
  /** The day's log, for its run row. */
  private captureLog: string[] = [];

  constructor(
    readonly request: ClaimedRequest,
    private readonly o: BackfillScopeSourceOptions = {},
  ) {
    this.scope = scopeKey(request.accountId, request.officeId);
    this.requestedAt = request.requestedAt;
    this.deps = { ...DEFAULT_DEPS, ...o.deps };
    this.maxDayAttempts = o.maxDayAttempts ?? DEFAULT_MAX_DAY_ATTEMPTS;
    this.retryBaseMs = o.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  }

  /**
   * The row this scope holds as `running` now, or null: heartbeated while
   * held, and handed back to pending if the process stops.
   */
  get liveRunId(): string | null {
    if (this.end !== 'running') return null;
    if (this.current) return this.current.runId;
    return this.requestRowUsed ? null : this.request.id;
  }

  async openNextDay(): Promise<DayHandle | null> {
    if (this.end !== 'running') return null;
    if (!this.current && this.trialDone()) {
      this.end = 'trial-stopped';
      return null;
    }
    const args = this.args();
    const captureLog: string[] = [];
    const collector = dayCollector(captureLog);
    const openedAt = this.deps.now();
    let opened: OpenedDay | null;
    try {
      opened = await withTaskContext(
        {
          priority: 'merge',
          scope: this.scope,
          day: this.current?.date ?? '',
          slots: collector.slots,
        },
        async () => {
          resetPhaseTimer(); // once per day: the open, the reads and the merge share it
          return this.deps.openQueuedDay(args, (date) => this.runIdFor(date));
        },
      );
    } catch (err) {
      if (err instanceof NotOnQueueError) {
        log(`  ⚠ ${err.message}`);
        this.end = 'not-on-queue';
        return null;
      }
      // No day to retry (the scheduler stops a scope whose open rejects):
      // the row it holds fails, as a request out of retries does.
      const message = summarizeError(err);
      this.lastError = message;
      this.daysFailed++;
      captureLog.push('', `[opening the next day failed] ${message}`);
      const live = this.liveRunId;
      if (live) await this.deps.failDayRun(live, message, captureLog).catch(() => undefined);
      this.end = 'failed';
      throw err;
    }
    if (!opened) {
      // Caught up. The request's row records the end if no day did.
      if (!this.requestRowUsed) {
        this.requestRowUsed = true;
        await this.deps.completeDayRun(this.request.id, {
          day: null,
          filesProcessed: 0,
          captureLog,
        });
      }
      this.end = 'done';
      return null;
    }
    this.captureLog = captureLog;
    return this.handle(opened, collector.slots, openedAt);
  }

  async onDayFailed(day: DayHandle, err: unknown): Promise<{ retryAfterMs: number } | 'stop'> {
    this.daysFailed++;
    const message = summarizeError(err);
    this.lastError = message;
    const current = this.current;
    if (!current || current.date !== day.date) {
      // The day failed before its run row was named: nothing to retry on.
      this.end = 'failed';
      return 'stop';
    }
    current.attempts++;
    this.captureLog.push(
      '',
      `[day ${day.date} failed, attempt ${current.attempts}/${this.maxDayAttempts}] ${message}`,
    );
    if (current.attempts >= this.maxDayAttempts) {
      await this.deps.failDayRun(current.runId, message, this.captureLog).catch(() => undefined);
      this.end = 'failed';
      return 'stop';
    }
    await this.deps.noteDayRetry(current.runId, message, this.captureLog).catch(() => undefined);
    const retryAfterMs = Math.min(
      this.retryBaseMs * Math.pow(2, current.attempts - 1),
      RETRY_MAX_MS,
    );
    console.warn(
      JSON.stringify({
        msg: 'sched.day_retry',
        scope: this.scope,
        day: day.date,
        runId: current.runId,
        attempts: current.attempts,
        retryAfterMs,
        error: message,
      }),
    );
    return { retryAfterMs };
  }

  // ── internals ──

  private args(): Args {
    return {
      accountId: this.request.accountId,
      officeId: this.request.officeId,
      newestFirst: false,
      outputPath: null,
      structureOnly: false,
      dryrun: false,
    };
  }

  /** The trial's stop rules (SCHED_MAX_DAYS, SCHED_STOP_AFTER_FULL_DAYS). */
  private trialDone(): boolean {
    const { maxDays, stopAfterFullDays } = this.o;
    if (maxDays !== undefined && this.daysMerged >= maxDays) return true;
    return stopAfterFullDays !== undefined && this.fullDays >= stopAfterFullDays;
  }

  /** The run row a day is recorded under: the same one for a retried day. */
  private async runIdFor(date: string): Promise<string> {
    if (this.current?.date === date) return this.current.runId;
    let runId: string;
    if (!this.requestRowUsed) {
      runId = this.request.id;
      this.requestRowUsed = true;
    } else {
      runId = await this.deps.createDayRun(this.request, date);
    }
    this.current = { date, runId, attempts: 0 };
    return runId;
  }

  private handle(opened: OpenedDay, slots: Map<string, unknown>, openedAt: number): DayHandle {
    const runId = this.current!.runId;
    const scope = this.scope;
    const date = opened.date;
    const files = Array.from({ length: opened.batch.size }, (_, i) => opened.batch.profile(i));
    const beginRead = this.o.beginRead;
    const captureLog = this.captureLog;
    const deps = this.deps;
    const args = this.args();
    return {
      scope,
      date,
      runId,
      files,
      // The file tasks and the merge share the day's slots (its log, timer, tally).
      readFile: (i) => {
        const reservation = beginRead?.(files[i]!);
        return withTaskContext({ priority: 'file', scope, day: date, slots }, () =>
          reservation ? reservation.run(() => opened.batch.readFile(i)) : opened.batch.readFile(i),
        );
      },
      merge: () =>
        withTaskContext({ priority: 'merge', scope, day: date, slots }, async () => {
          const mergeStart = deps.now();
          const outcome = await opened.batch.merge();
          await deps.printScanOutcome(outcome, date, deps.now() - mergeStart);
          const completeRun: CompleteRun = async (r) => {
            log(`  ✓ Day ${r.day} committed (${r.filesProcessed} file(s))`);
            printPhaseSummary(deps.now() - openedAt);
            log('');
            // The day is drained: a failed bookkeeping write must not fail
            // it (a retry would open the next day). The row stays running
            // until the process ends and is then reclaimed or released.
            await deps
              .completeDayRun(runId, { day: r.day, filesProcessed: r.filesProcessed, captureLog })
              .catch((err: unknown) =>
                console.error(
                  JSON.stringify({
                    msg: 'sched.complete_run_failed',
                    runId,
                    error: err instanceof Error ? err.message : String(err),
                  }),
                ),
              );
          };
          await deps.commitDay(args, opened.sc, opened.plan, outcome, completeRun);
          this.daysMerged++;
          if (files.length >= (this.o.fullDayMinFiles ?? Infinity)) this.fullDays++;
          this.current = null;
        }),
    };
  }
}
