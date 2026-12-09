/**
 * limits/counter.ts — a process-wide count of units in use (D54, #115).
 *
 * Every shared limit that bounds "how many at once" (Gemini calls, parses,
 * DB connections, file slots) is one of these. A caller takes units and gets
 * back a release; when the units don't fit it waits in line.
 *
 *   - Priority: waiting merges are served before waiting file reads, so a
 *     day's merge is never stuck behind the next days' reads. Within one
 *     priority the line is FIFO.
 *   - Head of line: if the next waiter in that order doesn't fit, nobody
 *     behind it starts either, so a multi-unit waiter can't be starved.
 *   - The capacity can change while units are held (the AIMD sets it). A
 *     smaller capacity takes effect as holders release; nobody is revoked.
 *   - A request larger than the capacity runs once nothing else is held, so
 *     a shrunken capacity can't strand it.
 *
 * Pure (no config, no I/O); index.ts builds the process-wide instances.
 */
import type { LimitsObserver, Release, ResourceName, TaskPriority } from '../sched/types';

interface Waiter {
  units: number;
  priority: TaskPriority;
  queuedAt: number;
  start: (release: Release) => void;
}

export class CapacityCounter {
  readonly name: ResourceName;
  private cap: number;
  private inUse = 0;
  private readonly obs: LimitsObserver | undefined;
  /** One FIFO line per priority, served in this order. */
  private readonly lines: Record<TaskPriority, Waiter[]> = { merge: [], file: [] };

  constructor(name: ResourceName, capacity: number, obs?: LimitsObserver) {
    assertCount(name, 'capacity', capacity);
    this.name = name;
    this.cap = capacity;
    this.obs = obs;
  }

  /** Units held now. Can exceed `capacity` right after it is lowered. */
  get used(): number {
    return this.inUse;
  }

  get capacity(): number {
    return this.cap;
  }

  /** Callers waiting for units. */
  get waiting(): number {
    return this.lines.merge.length + this.lines.file.length;
  }

  /**
   * Take `units` now, or null if they don't fit or anyone is already waiting
   * (jumping the line would break its order).
   */
  tryAcquire(units = 1): Release | null {
    assertCount(this.name, 'units', units);
    if (this.waiting > 0 || !this.fits(units)) return null;
    return this.take(units, 0);
  }

  /** Wait for `units`, then hold them until the returned release is called. */
  acquire(units = 1, priority: TaskPriority = 'file'): Promise<Release> {
    assertCount(this.name, 'units', units);
    return new Promise<Release>((resolve) => {
      this.lines[priority].push({ units, priority, queuedAt: Date.now(), start: resolve });
      this.pump();
    });
  }

  /** Change the capacity; waiters that now fit start at once. */
  setCapacity(n: number): void {
    assertCount(this.name, 'capacity', n);
    this.cap = n;
    this.pump();
  }

  private fits(units: number): boolean {
    return this.inUse === 0 || this.inUse + units <= this.cap;
  }

  private pump(): void {
    for (;;) {
      const line = this.lines.merge.length > 0 ? this.lines.merge : this.lines.file;
      const head = line[0];
      if (!head || !this.fits(head.units)) return;
      line.shift();
      head.start(this.take(head.units, Date.now() - head.queuedAt, head.priority));
    }
  }

  private take(units: number, waitedMs: number, priority?: TaskPriority): Release {
    this.inUse += units;
    this.obs?.acquired(this.name, waitedMs, units, priority);
    let released = false;
    // Idempotent: a caller may release on an early path and again in `finally`.
    return () => {
      if (released) return;
      released = true;
      this.inUse -= units;
      this.obs?.released(this.name, units);
      this.pump();
    };
  }
}

function assertCount(name: string, what: string, n: number): void {
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new RangeError(`CapacityCounter(${name}): ${what} must be an integer >= 1 (got ${n})`);
  }
}
