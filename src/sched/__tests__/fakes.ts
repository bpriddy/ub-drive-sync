/**
 * Fakes for the scheduler core tests: file slots, a resource probe, and scope
 * sources whose reads and merges the test settles by hand or by a function.
 */
import type { DayHandle, FileProfile, Release, ScopeSource, SchedulerObserver } from '../types';

export const pdf: FileProfile = { gates: ['drive'], bytes: 1000, llm: true };
export const sheet: FileProfile = { gates: ['sheets'], bytes: null, llm: true };

export interface Deferred {
  promise: Promise<void>;
  resolve(): void;
  reject(err: unknown): void;
}

export function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let every pending callback run (several macrotask turns). */
export async function flush(turns = 10): Promise<void> {
  for (let n = 0; n < turns; n++) await new Promise((r) => setImmediate(r));
}

export class FakeSlots {
  inUse = 0;
  maxInUse = 0;
  constructor(public size: number) {}
  tryAcquire(): Release | null {
    if (this.inUse >= this.size) return null;
    this.inUse++;
    this.maxInUse = Math.max(this.maxInUse, this.inUse);
    let released = false;
    return () => {
      if (released) throw new Error('slot released twice');
      released = true;
      this.inUse--;
    };
  }
}

export class FakeProbe {
  private listeners = new Set<() => void>();
  constructor(public canStart: (p: FileProfile) => boolean = () => true) {}
  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  get subscribers(): number {
    return this.listeners.size;
  }
  fire(): void {
    for (const cb of [...this.listeners]) cb();
  }
}

/** Every task start and end, in order, as `kind:scope:date[:i]`. */
export type Log = string[];

export interface FakeDaySpec {
  date: string;
  files: FileProfile[];
}

export interface FakeScopeOpts {
  /** How file `i` reads; default: a deferred the test settles via `reads`. */
  read?: (date: string, i: number, attempt: number) => Promise<void>;
  /** How the day merges; default: resolves at once. */
  merge?: (date: string, attempt: number) => Promise<void>;
  onDayFailed?: (date: string, err: unknown) => Promise<{ retryAfterMs: number } | 'stop'>;
  /** Called inside each task, to inspect the task context. */
  inTask?: (kind: 'read' | 'merge', date: string) => void;
}

/**
 * A scope's queue of days. A day stays current until it merges, so a retry
 * reopens the same day.
 */
export class FakeScope implements ScopeSource {
  cursor = 0;
  opens = 0;
  /** Reads the test settles by hand, keyed `date/i`. */
  readonly reads = new Map<string, Deferred>();
  private attempts = new Map<string, number>();
  /** Per-scope invariant breaches, checked by the tests. */
  readonly violations: string[] = [];
  private dayOpen = false;
  private readsInFlight = 0;
  private merging = false;

  constructor(
    readonly scope: string,
    readonly requestedAt: Date,
    readonly days: FakeDaySpec[],
    private readonly log: Log,
    private readonly opts: FakeScopeOpts = {},
  ) {}

  openNextDay(): Promise<DayHandle | null> {
    this.opens++;
    if (this.dayOpen) this.violations.push('opened a day while one was open');
    const spec = this.days[this.cursor];
    if (!spec) {
      this.log.push(`end:${this.scope}`);
      return Promise.resolve(null);
    }
    this.dayOpen = true;
    this.log.push(`open:${this.scope}:${spec.date}`);
    return Promise.resolve(this.handle(spec));
  }

  onDayFailed(day: DayHandle, err: unknown): Promise<{ retryAfterMs: number } | 'stop'> {
    if (this.readsInFlight > 0 || this.merging) this.violations.push('failed while busy');
    this.dayOpen = false;
    this.log.push(`failed:${this.scope}:${day.date}`);
    return this.opts.onDayFailed?.(day.date, err) ?? Promise.resolve('stop');
  }

  private handle(spec: FakeDaySpec): DayHandle {
    const key = (k: string) => {
      const n = (this.attempts.get(k) ?? 0) + 1;
      this.attempts.set(k, n);
      return n;
    };
    return {
      scope: this.scope,
      date: spec.date,
      runId: `${this.scope}/${spec.date}`,
      files: spec.files,
      readFile: async (i) => {
        if (this.merging) this.violations.push('read during merge');
        if (this.days[this.cursor]?.date !== spec.date) this.violations.push('read out of order');
        const attempt = key(`${spec.date}/${i}`);
        this.readsInFlight++;
        this.log.push(`read:${this.scope}:${spec.date}:${i}`);
        this.opts.inTask?.('read', spec.date);
        try {
          if (this.opts.read) await this.opts.read(spec.date, i, attempt);
          else {
            const d = deferred();
            this.reads.set(`${spec.date}/${i}`, d);
            await d.promise;
          }
        } finally {
          this.readsInFlight--;
          this.log.push(`read-end:${this.scope}:${spec.date}:${i}`);
        }
      },
      merge: async () => {
        if (this.readsInFlight > 0) this.violations.push('merge during reads');
        if (this.merging) this.violations.push('two merges');
        const attempt = key(`${spec.date}/merge`);
        this.merging = true;
        this.log.push(`merge:${this.scope}:${spec.date}`);
        this.opts.inTask?.('merge', spec.date);
        try {
          await (this.opts.merge?.(spec.date, attempt) ?? Promise.resolve());
          this.cursor++;
          this.dayOpen = false;
        } finally {
          this.merging = false;
          this.log.push(`merge-end:${this.scope}:${spec.date}`);
        }
      },
    };
  }
}

/** An observer that records every event with its timestamp. */
export function recordingObserver(events: string[]): SchedulerObserver {
  const at = (d: DayHandle) => `${d.scope}:${d.date}`;
  return {
    dayOpened: (d, t) => events.push(`dayOpened ${at(d)} @${t}`),
    fileStarted: (d, i, t) => events.push(`fileStarted ${at(d)}:${i} @${t}`),
    fileDone: (d, i, t) => events.push(`fileDone ${at(d)}:${i} @${t}`),
    readsDone: (d, t) => events.push(`readsDone ${at(d)} @${t}`),
    mergeStarted: (d, t) => events.push(`mergeStarted ${at(d)} @${t}`),
    mergeDone: (d, ok, t) => events.push(`mergeDone ${at(d)} ${ok} @${t}`),
  };
}
