/**
 * One claimed forward request, as the scheduler sees it (D54 item E,
 * ub-drive-sync#115): a ScopeSource with one day, the scope's Activity
 * window, labelled by the window's end date.
 *
 * The window runs as tasks that share one dayCollector (one log capture, one
 * phase timer, one usage tally), as a backfill day does:
 *   - prepare (before the scope joins the scheduler): the Activity window
 *     and the changed files' metadata (prepareForwardWindow);
 *   - the open: the files as a DayBatch in propose mode (openForwardBatch);
 *   - a file task per changed file (DayBatch.readFile);
 *   - the merge: DayBatch.merge, then commitForwardWindow (the gates, the
 *     edit stats, the cursor, the notify). The cursor moves only once the
 *     merge and the gates have passed.
 *
 * Rows: the request's row is both the scope's claim and the window's run row
 * (the scan stamps it on its snapshots and proposals; the edit stats key on
 * it), so a forward request writes no day row. It completes once the window
 * committed, with its files and its log tail, and fails out of retries.
 *
 * Failures: a failed prepare, open, read, merge or gate is retried after a
 * backoff (60 s, 120 s), up to 3 attempts in all. A retry scans the same
 * window again (the same end, the same files): the cursor was held. Out of
 * attempts, the request fails and the scope stops; others carry on. A stop
 * hands the request back to pending (handBackScope), window unread.
 */
import { dayCollector, log } from '../scan/output';
import { printPhaseSummary, resetPhaseTimer } from '../scan/timing';
import { withTaskContext } from '../sched/context';
import {
  scopeKey,
  type DayHandle,
  type FileProfile,
  type ScopeSource,
  type TaskPriority,
} from '../sched/types';
import { summarizeError } from '../progress';
import {
  completeDayRun,
  failDayRun,
  handBackScope,
  noteDayRetry,
  type ClaimedRequest,
} from '../drive/backfill-queue';
import type { DayBatch } from '../scan/process-batch';
import {
  commitForwardWindow,
  openForwardBatch,
  prepareForwardWindow,
  type ForwardWindow,
} from './run';

/** What the source calls outside itself; the tests replace them. */
export interface ForwardSourceDeps {
  prepareForwardWindow: typeof prepareForwardWindow;
  openForwardBatch: typeof openForwardBatch;
  commitForwardWindow: typeof commitForwardWindow;
  completeDayRun: typeof completeDayRun;
  noteDayRetry: typeof noteDayRetry;
  failDayRun: typeof failDayRun;
  handBackScope: typeof handBackScope;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

const DEFAULT_DEPS: ForwardSourceDeps = {
  prepareForwardWindow,
  openForwardBatch,
  commitForwardWindow,
  completeDayRun,
  noteDayRetry,
  failDayRun,
  handBackScope,
  now: Date.now,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};

/** Failed attempts at the window before the request fails (the queue's MAX_ATTEMPTS). */
const DEFAULT_MAX_ATTEMPTS = 3;
/** Retry backoff: 60 s, 120 s, … capped at 30 min. */
const DEFAULT_RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;
/** Completing the committed window's row: tries, and the pause between them. */
const COMPLETE_TRIES = 3;
const COMPLETE_RETRY_MS = 2_000;

export interface ForwardScopeSourceOptions {
  maxDayAttempts?: number | undefined;
  retryBaseMs?: number | undefined;
  /** The probe's reservation for a file that starts reading (run-scheduler.ts). */
  beginRead?: ((p: FileProfile) => { run<T>(fn: () => Promise<T>): Promise<T> }) | undefined;
  deps?: Partial<ForwardSourceDeps>;
}

/** Where a forward scope ended. */
export type ForwardScopeEnd =
  | 'running'
  /** The window committed (or there was nothing to sync): its request completed. */
  | 'done'
  /** Out of retries: its request failed. */
  | 'failed';

export class ForwardScopeSource implements ScopeSource {
  readonly scope: string;
  readonly requestedAt: Date;
  end: ForwardScopeEnd = 'running';
  daysMerged = 0;
  daysFailed = 0;
  lastError: string | null = null;

  private readonly deps: ForwardSourceDeps;
  private readonly maxAttempts: number;
  private readonly retryBaseMs: number;
  /** The prepared window; kept across retries (its end and files hold). */
  private window: ForwardWindow | null = null;
  /** Failed attempts at the window so far (prepare, open, reads, merge). */
  private attempts = 0;
  private inFlight = 0;
  /** The request's row was finished or handed back. */
  private settled = false;
  /** The window committed but its row couldn't be completed yet. */
  private undone: { filesProcessed: number } | null = null;
  private readonly captureLog: string[] = [];
  private readonly slots = dayCollector(this.captureLog).slots;

  constructor(
    readonly request: ClaimedRequest,
    private readonly o: ForwardScopeSourceOptions = {},
  ) {
    this.scope = scopeKey(request.accountId, request.officeId);
    this.requestedAt = request.requestedAt;
    this.deps = { ...DEFAULT_DEPS, ...o.deps };
    this.maxAttempts = o.maxDayAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.retryBaseMs = o.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
  }

  /** The rows this scope holds `running` now: heartbeated while held. */
  get liveRunIds(): string[] {
    return this.settled ? [] : [this.request.id];
  }

  /** Whether a task of this scope is running: its row must not be handed back yet. */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  /**
   * Read the Activity window and the changed files' metadata, before the
   * scope joins the scheduler, retrying a failure with the backoff. Nothing
   * to sync (no drive, a drive still backfilling) completes the request. Out
   * of tries, the request fails.
   */
  async prepare(): Promise<void> {
    for (;;) {
      this.inFlight++;
      try {
        this.window = await this.task('file', '', () => {
          resetPhaseTimer(); // once per window: the open, the reads and the merge share it
          return this.deps.prepareForwardWindow({
            accountId: this.request.accountId,
            officeId: this.request.officeId,
            syncRunId: this.request.id,
          });
        });
        if (!this.window) await this.finish('done', null, 0);
        return;
      } catch (err) {
        const message = summarizeError(err);
        this.lastError = message;
        this.attempts++;
        this.captureLog.push(
          '',
          `[window failed, attempt ${this.attempts}/${this.maxAttempts}] ${message}`,
        );
        if (this.attempts >= this.maxAttempts) {
          await this.finish('failed', `reading the Activity window failed: ${message}`, 0);
          throw err;
        }
        log(`  ⚠ forward window for ${this.scope} failed (attempt ${this.attempts}): ${message}`);
      } finally {
        this.inFlight--;
      }
      await this.deps.sleep(this.backoff(this.attempts));
    }
  }

  async openNextDay(): Promise<DayHandle | null> {
    const w = this.window;
    if (this.end !== 'running' || !w) return null;
    this.inFlight++;
    try {
      const batch = await this.task('merge', w.scanDate, () => this.deps.openForwardBatch(w));
      return this.handle(w, batch);
    } finally {
      this.inFlight--;
    }
  }

  onDayFailed(_day: DayHandle, err: unknown): Promise<{ retryAfterMs: number } | 'stop'> {
    this.daysFailed++;
    return this.failed(err);
  }

  onOpenFailed(err: unknown): Promise<{ retryAfterMs: number } | 'stop'> {
    return this.failed(err);
  }

  /** Hand the request back to pending at its place in line (a stop). Idempotent. */
  async handBack(why: string): Promise<boolean> {
    if (this.settled) return false;
    const done = await this.deps.handBackScope(this.request, { why });
    this.settled = true;
    return done;
  }

  /** Try once more to complete a committed window's row. */
  async flushUndone(): Promise<void> {
    if (!this.undone || this.settled) return;
    const ok = await this.deps
      .completeDayRun(this.request.id, {
        day: null,
        filesProcessed: this.undone.filesProcessed,
        captureLog: this.captureLog,
      })
      .then(
        () => true,
        () => false,
      );
    if (ok) {
      this.undone = null;
      this.settled = true;
    }
  }

  // ── internals ──

  private task<T>(priority: TaskPriority, day: string, fn: () => Promise<T>): Promise<T> {
    return withTaskContext({ priority, scope: this.scope, day, slots: this.slots }, fn);
  }

  private handle(w: ForwardWindow, batch: DayBatch | null): DayHandle {
    const files = batch ? Array.from({ length: batch.size }, (_, i) => batch.profile(i)) : [];
    const beginRead = this.o.beginRead;
    const date = w.scanDate;
    return {
      scope: this.scope,
      date,
      runId: this.request.id,
      files,
      readFile: (i) => {
        const reservation = beginRead?.(files[i]!);
        this.inFlight++;
        return this.task('file', date, () =>
          reservation ? reservation.run(() => batch!.readFile(i)) : batch!.readFile(i),
        ).finally(() => this.inFlight--);
      },
      merge: () => {
        this.inFlight++;
        return this.task('merge', date, async () => {
          try {
            const outcome = batch ? await batch.merge() : null;
            const result = await this.deps.commitForwardWindow(w, outcome);
            printPhaseSummary(this.deps.now() - w.startedAt);
            this.daysMerged++;
            if (this.attempts > 0 && this.lastError) {
              this.captureLog.push(
                '',
                `[recovered on attempt ${this.attempts + 1}/${this.maxAttempts}; previous error: ${this.lastError}]`,
              );
            }
            await this.finish('done', null, result.filesProcessed);
          } catch (err) {
            // A failed window repeats (the cursor is held): its token totals matter most.
            printPhaseSummary(this.deps.now() - w.startedAt);
            throw err;
          }
        }).finally(() => this.inFlight--);
      },
    };
  }

  /** A failed attempt: retry the window after the backoff, or fail the request. */
  private async failed(err: unknown): Promise<{ retryAfterMs: number } | 'stop'> {
    const message = summarizeError(err);
    this.lastError = message;
    this.attempts++;
    this.captureLog.push(
      '',
      `[window failed, attempt ${this.attempts}/${this.maxAttempts}] ${message}`,
    );
    if (this.attempts >= this.maxAttempts) {
      await this.finish('failed', message, 0);
      return 'stop';
    }
    await this.deps.noteDayRetry(this.request.id, message, this.captureLog).catch(() => undefined);
    const retryAfterMs = this.backoff(this.attempts);
    console.warn(
      JSON.stringify({
        msg: 'sched.forward_retry',
        scope: this.scope,
        runId: this.request.id,
        attempts: this.attempts,
        retryAfterMs,
        error: message,
      }),
    );
    return { retryAfterMs };
  }

  private backoff(attempt: number): number {
    return Math.min(this.retryBaseMs * Math.pow(2, attempt - 1), RETRY_MAX_MS);
  }

  /**
   * Finish the request's row and end the scope. A committed window's row is
   * completed with retries; one that still can't be written stays held
   * (heartbeated) for flushUndone. Never throws.
   */
  private async finish(
    end: 'done' | 'failed',
    error: string | null,
    filesProcessed: number,
  ): Promise<void> {
    this.end = end;
    if (this.settled) return;
    if (end === 'failed') {
      await this.deps
        .failDayRun(this.request.id, error ?? 'failed', this.captureLog)
        .catch(() => undefined);
      this.settled = true;
      return;
    }
    for (let attempt = 1; attempt <= COMPLETE_TRIES; attempt++) {
      try {
        await this.deps.completeDayRun(this.request.id, {
          day: null,
          filesProcessed,
          captureLog: this.captureLog,
        });
        this.settled = true;
        return;
      } catch (err) {
        console.error(
          JSON.stringify({
            msg: 'sched.complete_run_failed',
            runId: this.request.id,
            attempt,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
        if (attempt < COMPLETE_TRIES) await this.deps.sleep(COMPLETE_RETRY_MS);
      }
    }
    this.undone = { filesProcessed };
  }
}
