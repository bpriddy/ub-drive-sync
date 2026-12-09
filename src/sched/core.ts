/**
 * The scheduler core (D54, ub-drive-sync#115): pure, with no Drive, DB or
 * limits imports. It decides which file starts next and when a day merges;
 * the limits themselves sit behind `fileSlots` and `probe`.
 *
 * Fill order, whenever a file slot is free:
 *   1. a file of a day whose reads are under way (tier 1);
 *   2. a file of an opened day with no file started yet (tier 2);
 *   3. open the next waiting scope's day, oldest request first, but only when
 *      fewer than `maxOpenScopes` days are open, a slot is free and no open
 *      day has a file that can start.
 * Within a tier, the scope served least recently goes first (ties: oldest
 * request), one file per pick, so a big day can't starve another scope's day.
 * A file the probe says can't start now is skipped, not waited on: the next
 * file or scope is tried, and dispatch runs again on `probe.onChange` and
 * whenever a task settles.
 *
 * Each scope runs strictly in sequence: its day's reads, then its merge, then
 * (only after the merge resolves) its next day. A failed day stays inside its
 * scope: `onDayFailed` says retry after a delay or stop, and other scopes
 * carry on. Days are never read ahead (#114).
 */
import { withTaskContext } from './context';
import type {
  DayHandle,
  FileProfile,
  Release,
  ScopeKey,
  ScopeSource,
  SchedulerObserver,
} from './types';

/** Whether the shared limits have room for a file now, and when that may change. */
export interface ResourceProbe {
  canStart(p: FileProfile): boolean;
  /** Called when room may have freed up; returns an unsubscribe. */
  onChange(cb: () => void): () => void;
}

export interface SchedulerOptions {
  /** The file-slot pool: taken only when a file starts, released when its read settles. */
  fileSlots: { tryAcquire(): Release | null };
  probe: ResourceProbe;
  observer?: SchedulerObserver;
  /** Most scopes with a day open (opening, reading, merging) at once. */
  maxOpenScopes: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RunResult {
  daysMerged: number;
  daysFailed: number;
  /** Scopes stopped by `onDayFailed` (or by `openNextDay` rejecting). */
  scopesStopped: ScopeKey[];
}

type ScopeState =
  | 'waiting' // needs its day opened; takes an open-scope place when admitted
  | 'opening'
  | 'reading'
  | 'merging'
  | 'failing' // its day failed; onDayFailed is deciding
  | 'retrying' // sleeping before it waits again (holds no place)
  | 'done'
  | 'stopped';

interface ScopeRun {
  source: ScopeSource;
  /** Order added: the last tie-break. */
  seq: number;
  state: ScopeState;
  day: DayHandle | null;
  /** The day's file indexes not started yet, in order. */
  pending: number[];
  started: number;
  inFlight: number;
  failed: { err: unknown } | null;
  /** When this scope last got a file (a pick counter): least recent goes first. */
  lastServed: number;
}

const OPEN: ReadonlySet<ScopeState> = new Set(['opening', 'reading', 'merging', 'failing']);

export class Scheduler {
  private readonly scopes: ScopeRun[] = [];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private seq = 0;
  private picks = 0;
  /** Tasks in flight: file reads, merges, day opens and onDayFailed calls. */
  private tasks = 0;
  private running = false;
  private stopping = false;
  private dispatching = false;
  private redispatch = false;
  private daysMerged = 0;
  private daysFailed = 0;
  private scopesStopped: ScopeKey[] = [];
  private finish: (() => void) | null = null;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly o: SchedulerOptions) {
    if (!(o.maxOpenScopes >= 1)) throw new Error('maxOpenScopes must be at least 1');
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Scopes the scheduler still holds (finished ones are dropped). */
  get scopeCount(): number {
    return this.scopes.length;
  }

  /** Queue a scope; callable while running. */
  addScope(s: ScopeSource): void {
    this.scopes.push({
      source: s,
      seq: this.seq++,
      state: 'waiting',
      day: null,
      pending: [],
      started: 0,
      inFlight: 0,
      failed: null,
      lastServed: 0,
    });
    if (this.running) this.dispatch();
  }

  /**
   * Run every scope to the end of its queue. Resolves when each is done or
   * stopped (or, after `stop()`, when the running tasks have settled).
   */
  run(): Promise<RunResult> {
    if (this.running) throw new Error('Scheduler is already running');
    this.running = true;
    this.stopping = false;
    this.daysMerged = 0;
    this.daysFailed = 0;
    this.scopesStopped = [];
    const unsubscribe = this.o.probe.onChange(() => this.dispatch());
    const done = new Promise<void>((r) => (this.finish = r));
    this.dispatch();
    return done.then(() => {
      unsubscribe();
      return {
        daysMerged: this.daysMerged,
        daysFailed: this.daysFailed,
        scopesStopped: [...this.scopesStopped],
      };
    });
  }

  /**
   * Start no new work (no file, merge or day open) and wait for the running
   * tasks. Days left open stay unmerged; their scopes are not reported as stopped.
   */
  stop(): Promise<void> {
    this.stopping = true;
    if (this.tasks === 0) {
      this.settle();
      return Promise.resolve();
    }
    return new Promise((r) => {
      this.idleWaiters.push(r);
      this.settle();
    });
  }

  // ── dispatch ──

  /** Start whatever can start now. Re-entrant calls (from a probe callback) loop once more. */
  private dispatch(): void {
    if (!this.running) return;
    if (this.stopping) return this.settle();
    if (this.dispatching) {
      this.redispatch = true;
      return;
    }
    this.dispatching = true;
    try {
      do {
        this.redispatch = false;
        this.fill();
      } while (this.redispatch && !this.stopping);
    } finally {
      this.dispatching = false;
    }
    this.settle();
  }

  private fill(): void {
    for (;;) {
      const pick = this.pickFile();
      if (!pick) break;
      const release = this.o.fileSlots.tryAcquire();
      if (!release) return; // no slot: nothing more starts and no day opens
      const [i] = pick.s.pending.splice(pick.at, 1);
      this.startFile(pick.s, i!, release);
    }
    // No open day has a file that can start: open the next waiting scope's day if a slot is free.
    if (this.scopes.some((s) => s.state === 'opening')) return;
    if (this.scopes.filter((s) => OPEN.has(s.state)).length >= this.o.maxOpenScopes) return;
    const next = this.scopes.filter((s) => s.state === 'waiting').sort(byRequest)[0];
    if (!next) return;
    const probe = this.o.fileSlots.tryAcquire();
    if (!probe) return;
    probe();
    this.openDay(next);
  }

  /**
   * The next file to start (its place in `pending`): tier 1, then tier 2; least
   * recently served scope, then oldest request.
   */
  private pickFile(): { s: ScopeRun; at: number } | null {
    for (const tier of [1, 2] as const) {
      const scopes = this.scopes
        .filter(
          (s) =>
            s.state === 'reading' &&
            !s.failed &&
            s.pending.length > 0 &&
            (tier === 1 ? s.started > 0 : s.started === 0),
        )
        .sort((a, b) => a.lastServed - b.lastServed || byRequest(a, b));
      for (const s of scopes) {
        const files = s.day!.files;
        const at = s.pending.findIndex((i) => this.o.probe.canStart(files[i]!));
        if (at >= 0) return { s, at };
      }
    }
    return null;
  }

  // ── tasks ──

  private startFile(s: ScopeRun, i: number, release: Release): void {
    const day = s.day!;
    s.started++;
    s.inFlight++;
    s.lastServed = ++this.picks;
    this.tasks++;
    this.emit((ob) => ob.fileStarted(day, i, this.now()));
    void withTaskContext({ priority: 'file', scope: s.source.scope, day: day.date }, async () =>
      day.readFile(i),
    )
      .then(
        () => undefined,
        (err: unknown) => {
          if (!s.failed) {
            s.failed = { err };
            s.pending = [];
          }
        },
      )
      .finally(() => {
        release();
        s.inFlight--;
        this.tasks--;
        this.emit((ob) => ob.fileDone(day, i, this.now()));
        this.afterReads(s);
        this.dispatch();
      });
  }

  /** When a reading day has nothing left to start or settle: merge it, or fail it. */
  private afterReads(s: ScopeRun): void {
    if (s.state !== 'reading' || s.inFlight > 0) return;
    if (s.failed) return this.failDay(s, s.failed.err);
    if (s.pending.length > 0 || this.stopping) return;
    const day = s.day!;
    this.emit((ob) => ob.readsDone(day, this.now()));
    s.state = 'merging';
    this.tasks++;
    this.emit((ob) => ob.mergeStarted(day, this.now()));
    void withTaskContext({ priority: 'merge', scope: s.source.scope, day: day.date }, async () =>
      day.merge(),
    )
      .then(
        () => {
          this.daysMerged++;
          this.emit((ob) => ob.mergeDone(day, true, this.now()));
          // The scope keeps its place: its next day opens straight after the merge.
          if (this.stopping) s.state = 'waiting';
          else this.openDay(s);
        },
        (err: unknown) => {
          this.emit((ob) => ob.mergeDone(day, false, this.now()));
          this.failDay(s, err);
        },
      )
      .finally(() => {
        this.tasks--;
        this.dispatch();
      });
  }

  private openDay(s: ScopeRun): void {
    s.state = 'opening';
    s.day = null;
    s.pending = [];
    s.started = 0;
    s.failed = null;
    this.tasks++;
    void s.source
      .openNextDay()
      .then(
        (day) => {
          if (!day) {
            s.state = 'done';
            this.forget(s);
            return;
          }
          s.day = day;
          s.pending = day.files.map((_, i) => i);
          s.state = 'reading';
          this.emit((ob) => ob.dayOpened(day, this.now()));
          this.afterReads(s); // a day with no files goes straight to its merge
        },
        (err: unknown) => {
          // No day to hand to onDayFailed: the source may still retry the open.
          if (s.source.onOpenFailed) this.failOpen(s, err);
          else this.stopScope(s);
        },
      )
      .finally(() => {
        this.tasks--;
        this.dispatch();
      });
  }

  private failDay(s: ScopeRun, err: unknown): void {
    this.daysFailed++;
    this.decideRetry(s, () => s.source.onDayFailed(s.day!, err));
  }

  /** The open failed: the source decides, as for a failed day (not counted as one). */
  private failOpen(s: ScopeRun, err: unknown): void {
    this.decideRetry(s, () => s.source.onOpenFailed!(err));
  }

  private decideRetry(s: ScopeRun, decide: () => Promise<{ retryAfterMs: number } | 'stop'>): void {
    s.state = 'failing';
    this.tasks++;
    void Promise.resolve()
      .then(decide)
      .catch(() => 'stop' as const)
      .then((verdict) => {
        if (verdict === 'stop') return this.stopScope(s);
        s.state = 'retrying';
        void this.sleep(verdict.retryAfterMs).then(() => {
          if (s.state !== 'retrying') return;
          s.state = 'waiting';
          this.dispatch();
        });
      })
      .finally(() => {
        this.tasks--;
        this.dispatch();
      });
  }

  private stopScope(s: ScopeRun): void {
    s.state = 'stopped';
    this.scopesStopped.push(s.source.scope);
    this.forget(s);
  }

  /**
   * A finished scope (done or stopped) leaves the list with its last day, so
   * a long run's memory doesn't grow with every scope it has seen.
   */
  private forget(s: ScopeRun): void {
    s.day = null;
    s.pending = [];
    const i = this.scopes.indexOf(s);
    if (i >= 0) this.scopes.splice(i, 1);
  }

  /** Resolve `run()` and `stop()` once there is nothing left to do. */
  private settle(): void {
    if (this.tasks > 0) return;
    for (const r of this.idleWaiters.splice(0)) r();
    if (!this.running) return;
    const finished =
      this.stopping || this.scopes.every((s) => s.state === 'done' || s.state === 'stopped');
    if (!finished) return;
    this.running = false;
    const finish = this.finish;
    this.finish = null;
    finish?.();
  }

  /** An observer never breaks the scheduler. */
  private emit(fn: (ob: SchedulerObserver) => void): void {
    if (!this.o.observer) return;
    try {
      fn(this.o.observer);
    } catch {
      // ignored
    }
  }
}

function byRequest(a: ScopeRun, b: ScopeRun): number {
  return a.source.requestedAt.getTime() - b.source.requestedAt.getTime() || a.seq - b.seq;
}
