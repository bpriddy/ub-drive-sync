/**
 * One claimed scope's backfill queue, as the scheduler sees it (D54,
 * ub-drive-sync#115): a ScopeSource whose days are the queue's days (D53),
 * oldest first, each opened only after the previous one merged.
 *
 * A day runs as tasks that share its dayCollector slots (one log capture,
 * one phase timer, one usage tally): the opening, every file read, and the
 * merge. The merge is DayBatch.merge, the gates, the merged marker, then the
 * drain and the day's run row; it prints the day's phase summary last,
 * inside the merge task, so it lands in the row's log_summary.
 *
 * Rows: the request's row is the scope's claim and stays `running` for the
 * scope's whole life here, so nothing else can claim the scope between two
 * of its days. Each day gets its own `drive_sync_runs` row (createDayRun), so
 * snapshots and proposals keep a run id per day and `day` is written. When
 * the scope ends, the request completes (drained) or fails (out of
 * retries); a stop, a trial limit or a scope not on the queue hands it back
 * (handBack: one transaction, exactly one pending row left).
 *
 * Failures:
 *   - a day that fails before its merge wrote (a read, the merge, a gate) is
 *     retried after a backoff as the same day, on the same row: it was never
 *     drained, so nextQueuedDay returns it again;
 *   - once the merge has written, the row is marked merged before the drain;
 *     a failed drain is retried as the drain only, in this process from the
 *     plan it kept, after a crash from the marker (takeOverMergedDay). A
 *     crash in the middle of a merge still merges the day again on retry, as
 *     the one-day path does;
 *   - a failed open (the DB, the structure) is retried the same way;
 *   - out of retries, the rows fail and the scope stops; others carry on.
 */
import { cutOffFlag } from '../scan/failure-class';
import type { Args } from './args';
import {
  checkDayGates,
  drainCommittedDay,
  listScopeQueues,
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
  handBackScope,
  markDayMerged,
  noteDayRetry,
  takeOverMergedDay,
  type ClaimedRequest,
  type MergedDay,
} from '../drive/backfill-queue';
import { mergedMarker } from '../drive/day-runs';

/** What the source calls outside itself; the tests replace them. */
export interface ScopeSourceDeps {
  listScopeQueues: typeof listScopeQueues;
  openQueuedDay: typeof openQueuedDay;
  checkDayGates: typeof checkDayGates;
  drainCommittedDay: typeof drainCommittedDay;
  printScanOutcome: typeof printScanOutcome;
  createDayRun: typeof createDayRun;
  takeOverMergedDay: typeof takeOverMergedDay;
  markDayMerged: typeof markDayMerged;
  completeDayRun: typeof completeDayRun;
  noteDayRetry: typeof noteDayRetry;
  failDayRun: typeof failDayRun;
  handBackScope: typeof handBackScope;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const DEFAULT_DEPS: ScopeSourceDeps = {
  listScopeQueues,
  openQueuedDay,
  checkDayGates,
  drainCommittedDay,
  printScanOutcome,
  createDayRun,
  takeOverMergedDay,
  markDayMerged,
  completeDayRun,
  noteDayRetry,
  failDayRun,
  handBackScope,
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Failed attempts at one day (or one open) before the scope stops (the queue's MAX_ATTEMPTS). */
const DEFAULT_MAX_DAY_ATTEMPTS = 3;
/** Retry backoff: 60 s, 120 s, … (the queue's), capped at 30 min. */
const DEFAULT_RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/** Writing a drained day's row: tries, and the pause between them. */
const COMPLETE_TRIES = 3;
const COMPLETE_RETRY_MS = 2_000;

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

/** Where a scope ended. */
export type ScopeEnd =
  | 'running'
  /** The queue is drained: its request completed. */
  | 'done'
  /** A trial limit was reached: its request goes back to pending, queue intact. */
  | 'trial-stopped'
  /** Out of retries: its rows failed. */
  | 'failed'
  /** Not on the backfill queue: handed back, for backfill-pending. */
  | 'not-on-queue';

interface CurrentDay {
  date: string;
  runId: string;
  attempts: number;
}

/** A day whose merge wrote and whose drain is still owed. */
interface OwedDrain {
  opened: OpenedDay;
  openedAt: number;
  /** The marker on its row (day-runs.ts): kept first on its later log writes. */
  marker: string;
  /** Why the completed row still needs a re-run (cutOffFlag), or null. */
  flag: string | null;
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
  /** The day being worked on; kept across its retries. */
  private current: CurrentDay | null = null;
  /** The current day's merge has written: a retry only drains it. */
  private owed: OwedDrain | null = null;
  /** The day row found merged by an earlier process: this open only drains it. */
  private takenOver: MergedDay | null = null;
  private openAttempts = 0;
  /** Drained days whose row couldn't be completed: held (heartbeated) until the end. */
  private readonly undoneRows = new Set<string>();
  /** Tasks of this scope in flight (an open, reads, a merge). */
  private inFlight = 0;
  /** The request's row was finished or handed back. */
  private settled = false;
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

  /** The rows this scope holds `running` now: heartbeated while held. */
  get liveRunIds(): string[] {
    const ids = [...this.undoneRows];
    if (!this.settled) ids.unshift(this.request.id);
    if (this.current && !this.settled) ids.push(this.current.runId);
    return ids;
  }

  /** Whether a task of this scope is running: its rows must not be handed back yet. */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  /** Whether the request's row is finished or handed back. */
  get isSettled(): boolean {
    return this.settled;
  }

  /**
   * List the drives that have no queue yet (run before the scope joins the
   * scheduler, outside its one-at-a-time opening), retrying a failure with
   * the backoff. Out of tries, the request fails.
   */
  async prepare(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      this.inFlight++;
      try {
        await withTaskContext({ priority: 'file', scope: this.scope, day: '' }, () =>
          this.deps.listScopeQueues(this.args()),
        );
        return;
      } catch (err) {
        const message = summarizeError(err);
        this.lastError = message;
        if (attempt >= this.maxDayAttempts) {
          await this.finish('failed', `listing the scope's drives failed: ${message}`, []);
          throw err;
        }
        log(`  ⚠ listing ${this.scope} failed (attempt ${attempt}): ${message}`);
      } finally {
        this.inFlight--;
      }
      await this.deps.sleep(this.backoff(attempt));
    }
  }

  async openNextDay(): Promise<DayHandle | null> {
    if (this.end !== 'running') return null;
    if (!this.current && this.trialDone()) {
      this.end = 'trial-stopped';
      return null;
    }
    this.inFlight++;
    try {
      return await this.open();
    } finally {
      this.inFlight--;
    }
  }

  async onDayFailed(day: DayHandle, err: unknown): Promise<{ retryAfterMs: number } | 'stop'> {
    this.daysFailed++;
    const message = summarizeError(err);
    this.lastError = message;
    const current = this.current;
    if (!current || current.date !== day.date) {
      await this.finish('failed', message, this.captureLog);
      return 'stop';
    }
    current.attempts++;
    const mergedDay = this.owed ? this.owed.marker : null;
    this.captureLog.push(
      '',
      `[day ${day.date} failed${mergedDay ? ' after its merge wrote' : ''}, attempt ${current.attempts}/${this.maxDayAttempts}] ${message}`,
    );
    if (current.attempts >= this.maxDayAttempts) {
      await this.deps
        .failDayRun(current.runId, message, this.captureLog, mergedDay)
        .catch(() => undefined);
      this.current = null;
      await this.finish('failed', `day ${day.date}: ${message}`, this.captureLog);
      return 'stop';
    }
    await this.deps
      .noteDayRetry(current.runId, message, this.captureLog, mergedDay)
      .catch(() => undefined);
    const retryAfterMs = this.backoff(current.attempts);
    console.warn(
      JSON.stringify({
        msg: 'sched.day_retry',
        scope: this.scope,
        day: day.date,
        runId: current.runId,
        attempts: current.attempts,
        drainOnly: mergedDay !== null,
        retryAfterMs,
        error: message,
      }),
    );
    return { retryAfterMs };
  }

  async onOpenFailed(err: unknown): Promise<{ retryAfterMs: number } | 'stop'> {
    const message = summarizeError(err);
    this.lastError = message;
    this.openAttempts++;
    if (this.openAttempts >= this.maxDayAttempts) {
      if (this.current) {
        await this.deps
          .failDayRun(this.current.runId, message, this.captureLog, null)
          .catch(() => undefined);
        this.current = null;
      }
      await this.finish('failed', `opening the next day failed: ${message}`, this.captureLog);
      return 'stop';
    }
    const retryAfterMs = this.backoff(this.openAttempts);
    console.warn(
      JSON.stringify({
        msg: 'sched.open_retry',
        scope: this.scope,
        attempts: this.openAttempts,
        retryAfterMs,
        error: message,
      }),
    );
    return { retryAfterMs };
  }

  /**
   * Hand the scope back (a stop, a trial limit, a scope not on the queue): one
   * transaction leaves its request pending at its place in line, fails its
   * open day row (not drained), completes a drained day's row. Idempotent:
   * never two pending rows, never none. The caller makes sure no task of the
   * scope is running (`busy`).
   */
  async handBack(why: string): Promise<boolean> {
    if (this.settled) return false;
    const done = await this.deps.handBackScope(this.request, {
      why,
      openDayRunIds: this.current ? [this.current.runId] : [],
      drainedRunIds: [...this.undoneRows],
    });
    this.settled = true;
    this.current = null;
    this.undoneRows.clear();
    return done;
  }

  /** Try once more to complete the drained days' rows still held. */
  async flushUndone(): Promise<void> {
    for (const runId of [...this.undoneRows]) {
      const ok = await this.deps
        .completeDayRun(runId, { day: null, filesProcessed: 0, captureLog: [] })
        .then(
          () => true,
          () => false,
        );
      if (ok) this.undoneRows.delete(runId);
    }
  }

  // ── internals ──

  private async open(): Promise<DayHandle | null> {
    const openedAt = this.deps.now();
    // A day whose merge wrote: drain it again from the plan kept (no reload,
    // no second merge).
    if (this.owed) return this.drainOnlyHandle(this.owed);
    const args = this.args();
    const captureLog: string[] = [];
    const collector = dayCollector(captureLog);
    this.takenOver = null;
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
      this.captureLog = captureLog;
      throw err; // onOpenFailed decides
    }
    this.openAttempts = 0;
    if (!opened) {
      await this.finish('done', null, captureLog);
      return null;
    }
    this.captureLog = captureLog;
    // Set by runIdFor during the open (TypeScript can't see that).
    const takeover = this.takenOver as MergedDay | null;
    if (takeover) {
      // Drain only the queue rows that merge read: rows queued for the date
      // since (a drive linked later) open as a normal day after.
      opened.plan.queuedRowIds = takeover.rowIds;
      log(`  ↻ ${opened.date} was merged by an earlier run: draining it only`);
      // A taken-over day only drains: the merge that knew of any cut-off is gone.
      this.owed = { opened, openedAt, marker: takeover.marker, flag: null };
      return this.drainOnlyHandle(this.owed);
    }
    return this.handle(opened, collector.slots, openedAt);
  }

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

  private backoff(attempt: number): number {
    return Math.min(this.retryBaseMs * Math.pow(2, attempt - 1), RETRY_MAX_MS);
  }

  /** The trial's stop rules (SCHED_MAX_DAYS, SCHED_STOP_AFTER_FULL_DAYS). */
  private trialDone(): boolean {
    const { maxDays, stopAfterFullDays } = this.o;
    if (maxDays !== undefined && this.daysMerged >= maxDays) return true;
    return stopAfterFullDays !== undefined && this.fullDays >= stopAfterFullDays;
  }

  /**
   * The run row a day is recorded under: the same one for a retried day; an
   * earlier process's row when it had merged the day (drained only); else a
   * new row.
   */
  private async runIdFor(date: string): Promise<string> {
    if (this.current?.date === date) return this.current.runId;
    if (this.current) {
      // The day it was on is gone from the queue (drained elsewhere): close its row.
      await this.deps
        .failDayRun(this.current.runId, 'superseded: the day left the queue', [])
        .catch(() => undefined);
    }
    const merged = await this.deps.takeOverMergedDay(this.request, date);
    this.takenOver = merged;
    const runId = merged?.runId ?? (await this.deps.createDayRun(this.request, date));
    this.current = { date, runId, attempts: 0 };
    return runId;
  }

  /** Finish the request's row (done or failed) and end the scope. */
  private async finish(
    end: 'done' | 'failed',
    error: string | null,
    captureLog: string[],
  ): Promise<void> {
    this.end = end;
    await this.flushUndone();
    if (this.settled) return;
    this.settled = true;
    const summary = [
      ...captureLog.slice(-20),
      '',
      `[scheduler] ${this.daysMerged} day(s) merged, ${this.daysFailed} failed attempt(s)`,
    ];
    if (end === 'done') {
      await this.deps
        .completeDayRun(this.request.id, { day: null, filesProcessed: 0, captureLog: summary })
        .catch(() => undefined);
    } else {
      await this.deps
        .failDayRun(this.request.id, error ?? 'failed', summary)
        .catch(() => undefined);
    }
  }

  private handle(opened: OpenedDay, slots: Map<string, unknown>, openedAt: number): DayHandle {
    const runId = this.current!.runId;
    const scope = this.scope;
    const date = opened.date;
    const files = Array.from({ length: opened.batch.size }, (_, i) => opened.batch.profile(i));
    const beginRead = this.o.beginRead;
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
        this.inFlight++;
        return withTaskContext({ priority: 'file', scope, day: date, slots }, () =>
          reservation ? reservation.run(() => opened.batch.readFile(i)) : opened.batch.readFile(i),
        ).finally(() => this.inFlight--);
      },
      merge: () => {
        this.inFlight++;
        return withTaskContext({ priority: 'merge', scope, day: date, slots }, async () => {
          const mergeStart = deps.now();
          const outcome = await opened.batch.merge();
          await deps.printScanOutcome(outcome, date, deps.now() - mergeStart);
          // A gate failure (DayGateError) re-runs the whole day.
          deps.checkDayGates(args, opened.plan, outcome);
          // The merge's writes are in: from here a retry only drains.
          // Drain failures get their own retries: the merge's are spent.
          this.current!.attempts = 0;
          const rowIds = [...opened.plan.queuedRowIds];
          const flag = cutOffFlag(outcome.cutOffEntities);
          if (flag) log(`  ⚑ Day ${date} flagged: ${flag}`);
          this.owed = { opened, openedAt, marker: mergedMarker(date, rowIds), flag };
          await deps.markDayMerged(runId, date, rowIds);
          await this.drain(this.owed);
        }).finally(() => this.inFlight--);
      },
    };
  }

  /** A day whose merge already wrote: no files, and a merge that only drains. */
  private drainOnlyHandle(owed: OwedDrain): DayHandle {
    const { opened } = owed;
    const date = opened.date;
    const runId = this.current!.runId;
    return {
      scope: this.scope,
      date,
      runId,
      files: [],
      readFile: () => Promise.reject(new Error('a drain-only day has no files')),
      merge: () => {
        this.inFlight++;
        return withTaskContext({ priority: 'merge', scope: this.scope, day: date }, () =>
          this.drain(owed),
        ).finally(() => this.inFlight--);
      },
    };
  }

  /** Drain the merged day and complete its row; the day then counts as merged. */
  private async drain(owed: OwedDrain): Promise<void> {
    const { opened, openedAt, flag } = owed;
    const runId = this.current!.runId;
    const captureLog = this.captureLog;
    const deps = this.deps;
    const completeRun: CompleteRun = async (r) => {
      log(`  ✓ Day ${r.day} committed (${r.filesProcessed} file(s))`);
      printPhaseSummary(deps.now() - openedAt);
      log('');
      await this.completeRow(runId, {
        day: r.day,
        filesProcessed: r.filesProcessed,
        captureLog,
        flag,
      });
    };
    await deps.drainCommittedDay(this.args(), opened.sc, opened.plan, completeRun);
    this.owed = null;
    this.current = null;
    this.daysMerged++;
    if (opened.files.length >= (this.o.fullDayMinFiles ?? Infinity)) this.fullDays++;
  }

  /**
   * Complete a drained day's row, retrying. The day is drained either way, so
   * a row that still can't be written is held (heartbeated, never reclaimed)
   * and completed when the scope is handed back.
   */
  private async completeRow(
    runId: string,
    r: { day: string; filesProcessed: number; captureLog: string[]; flag: string | null },
  ): Promise<void> {
    for (let attempt = 1; attempt <= COMPLETE_TRIES; attempt++) {
      try {
        await this.deps.completeDayRun(runId, r);
        return;
      } catch (err) {
        console.error(
          JSON.stringify({
            msg: 'sched.complete_run_failed',
            runId,
            attempt,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        if (attempt < COMPLETE_TRIES) await this.deps.sleep(COMPLETE_RETRY_MS);
      }
    }
    this.undoneRows.add(runId);
  }
}
