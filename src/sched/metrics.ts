/**
 * The scheduler's measurement (D54 item G, ub-drive-sync#115).
 *
 * Listens to the scheduler and the limits and integrates use over time: every
 * quantity is piecewise constant between two events, so each event first
 * closes the segment since the previous one with the state that held during
 * it, then applies its change. This is what the trial reads to decide whether
 * reading days ahead (#114) is worth building: the headroom is the free file
 * slots while a scope's day merges.
 *
 * Pure: the clock and the output sink are injected. See
 * docs/scheduler-metrics.md for each field and how to read the trial.
 */
import { log } from '../scan/output';
import { currentTaskContext } from './context';
import type {
  DayHandle,
  DayMetrics,
  LimitsObserver,
  ResourceName,
  ScopeKey,
  SchedulerObserver,
  TaskPriority,
} from './types';

const RESOURCES: ResourceName[] = [
  'drive',
  'docs',
  'slides',
  'sheets',
  'gemini',
  'downloadBytes',
  'cpuParse',
  'db',
  'fileSlot',
];

const DEFAULT_UTIL_EVERY_MS = 60_000;

export interface SchedMetricsOptions {
  now?: () => number;
  /** A resource's capacity now. A non-finite capacity (unbounded) has no idle time. */
  capacity: (r: ResourceName) => number;
  /** Where `[sched.day]`, `[sched.gap]` and `[sched.util]` lines go. Defaults to the scan log. */
  emit?: (line: string) => void;
  utilEveryMs?: number;
}

interface DayState {
  scope: ScopeKey;
  date: string;
  files: number;
  openedAt: number;
  readsDoneAt: number | null;
  mergeStartedAt: number | null;
  mergeDoneAt: number | null;
  /** File slots this day holds now. */
  busy: number;
  busySlotMs: number;
  headroomSlotMs: number;
  /** Slot capacity × time during the merge: the denominator of the headroom share. */
  slotCapMsDuringMerge: number;
  waitMs: Partial<Record<ResourceName, number>>;
  idleMs: Partial<Record<ResourceName, number>>;
  /** Null until the scope's next day opens. */
  gapToNextDayMs: number | null;
}

interface ScopeState {
  firstOpenedAt: number;
  daysDone: number;
  /** The day open now, if any. */
  open: DayState | null;
  /** The last day merged, whose gap waits for the next day to open. */
  lastDone: DayState | null;
}

const dayKey = (scope: ScopeKey, date: string) => `${scope}|${date}`;

export class SchedMetrics implements SchedulerObserver, LimitsObserver {
  private readonly now: () => number;
  private readonly capacity: (r: ResourceName) => number;
  private readonly emit: (line: string) => void;
  private readonly utilEveryMs: number;

  /** The end of the last integrated segment. */
  private lastT: number;
  private lastUtilAt: number;
  /** File slots busy across every scope (fileStarted − fileDone). */
  private busySlots = 0;
  private readonly used = new Map<ResourceName, number>();
  private readonly caps = new Map<ResourceName, number>();
  private readonly scopes = new Map<ScopeKey, ScopeState>();
  /** Every day seen, open or merged, for dayReport. */
  private readonly days = new Map<string, DayState>();
  /** Waits that could not be tied to an open day (no task context, or its day isn't open). */
  private readonly unattributedWaitMs: Partial<Record<ResourceName, number>> = {};
  private readonly totalWaitMs: Partial<Record<ResourceName, number>> = {};

  constructor(o: SchedMetricsOptions) {
    this.now = o.now ?? Date.now;
    this.capacity = o.capacity;
    this.emit = o.emit ?? ((line) => log(line));
    this.utilEveryMs = o.utilEveryMs ?? DEFAULT_UTIL_EVERY_MS;
    this.lastT = this.now();
    this.lastUtilAt = this.lastT;
    this.refreshCaps();
  }

  // ── SchedulerObserver ──────────────────────────────────────────────────────

  dayOpened(day: DayHandle, t: number): void {
    this.advance(t);
    const scope = this.scopeState(day.scope, t);
    // A day that failed without merging is dropped: its retry opens afresh.
    if (scope.open) this.closeOpen(scope.open);
    const prev = scope.lastDone;
    if (prev && prev.gapToNextDayMs === null) {
      prev.gapToNextDayMs = Math.max(0, t - (prev.mergeDoneAt ?? t));
      this.emit(
        `[sched.gap] ${JSON.stringify({ scope: prev.scope, date: prev.date, gapToNextDayMs: prev.gapToNextDayMs })}`,
      );
    }
    const d: DayState = {
      scope: day.scope,
      date: day.date,
      files: day.files.length,
      openedAt: t,
      readsDoneAt: null,
      mergeStartedAt: null,
      mergeDoneAt: null,
      busy: 0,
      busySlotMs: 0,
      headroomSlotMs: 0,
      slotCapMsDuringMerge: 0,
      waitMs: {},
      idleMs: {},
      gapToNextDayMs: null,
    };
    scope.open = d;
    this.days.set(dayKey(day.scope, day.date), d);
    this.refreshCaps();
  }

  fileStarted(day: DayHandle, _i: number, t: number): void {
    this.advance(t);
    this.busySlots += 1;
    const d = this.openDay(day);
    if (d) d.busy += 1;
    this.refreshCaps();
  }

  fileDone(day: DayHandle, _i: number, t: number): void {
    this.advance(t);
    this.busySlots = Math.max(0, this.busySlots - 1);
    const d = this.openDay(day);
    if (d) d.busy = Math.max(0, d.busy - 1);
    this.refreshCaps();
  }

  readsDone(day: DayHandle, t: number): void {
    this.advance(t);
    const d = this.openDay(day);
    if (d && d.readsDoneAt === null) d.readsDoneAt = t;
    this.refreshCaps();
  }

  mergeStarted(day: DayHandle, t: number): void {
    this.advance(t);
    const d = this.openDay(day);
    if (d) {
      if (d.readsDoneAt === null) d.readsDoneAt = t;
      d.mergeStartedAt = t;
    }
    this.refreshCaps();
  }

  mergeDone(day: DayHandle, ok: boolean, t: number): void {
    this.advance(t);
    const d = this.openDay(day);
    if (!d) return;
    d.mergeDoneAt = t;
    if (d.readsDoneAt === null) d.readsDoneAt = t;
    if (d.mergeStartedAt === null) d.mergeStartedAt = t;
    const scope = this.scopes.get(day.scope)!;
    scope.open = null;
    scope.lastDone = d;
    if (ok) scope.daysDone += 1;
    const line = { ...this.report(d), slotCapMsDuringMerge: d.slotCapMsDuringMerge, ok };
    this.emit(`[sched.day] ${JSON.stringify(line)}`);
    this.refreshCaps();
  }

  // ── LimitsObserver ─────────────────────────────────────────────────────────

  acquired(resource: ResourceName, waitedMs: number, units: number, _p?: TaskPriority): void {
    this.advance(this.now());
    this.used.set(resource, (this.used.get(resource) ?? 0) + units);
    if (waitedMs > 0) {
      add(this.totalWaitMs, resource, waitedMs);
      const d = this.dayOfCurrentTask();
      add(d ? d.waitMs : this.unattributedWaitMs, resource, waitedMs);
    }
    this.refreshCaps();
  }

  released(resource: ResourceName, units: number): void {
    this.advance(this.now());
    this.used.set(resource, Math.max(0, (this.used.get(resource) ?? 0) - units));
    this.refreshCaps();
  }

  capacityChanged(resource: ResourceName, capacity: number): void {
    this.advance(this.now());
    this.refreshCaps();
    // The event's value wins over a capacity() that may not have caught up yet.
    this.caps.set(resource, capacity);
  }

  // ── Reads ──────────────────────────────────────────────────────────────────

  /** One day's metrics: final once merged, up to now while it is open. */
  dayReport(scope: ScopeKey, date: string): DayMetrics {
    const d = this.days.get(dayKey(scope, date));
    if (!d) throw new Error(`[sched.metrics] no day ${scope} ${date}`);
    this.advance(this.now());
    return this.report(d);
  }

  /** Current use against capacity per resource. File slots are counted from the scheduler's events. */
  sample(): Record<ResourceName, { used: number; cap: number }> {
    const out = {} as Record<ResourceName, { used: number; cap: number }>;
    for (const r of RESOURCES) out[r] = { used: this.usedOf(r), cap: this.caps.get(r) ?? 0 };
    return out;
  }

  /** Days merged (ok) per hour since the scope's first day opened. */
  scopeRate(scope: ScopeKey): { daysPerHour: number; days: number } {
    const s = this.scopes.get(scope);
    if (!s) return { daysPerHour: 0, days: 0 };
    const hours = (this.now() - s.firstOpenedAt) / 3_600_000;
    return { daysPerHour: hours > 0 ? s.daysDone / hours : 0, days: s.daysDone };
  }

  /** Emits `[sched.util]` once `utilEveryMs` has passed since the last one. The runner calls it. */
  tick(): void {
    const t = this.now();
    if (t - this.lastUtilAt < this.utilEveryMs) return;
    this.advance(t);
    this.lastUtilAt = t;
    let openDays = 0;
    for (const s of this.scopes.values()) if (s.open) openDays += 1;
    this.emit(
      `[sched.util] ${JSON.stringify({
        t,
        openDays,
        resources: this.sample(),
        waitMsTotal: this.totalWaitMs,
        waitMsUnattributed: this.unattributedWaitMs,
      })}`,
    );
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /** Close the segment [lastT, t) with the state that held during it. */
  private advance(t: number): void {
    const dt = t - this.lastT;
    if (dt <= 0) return;
    this.lastT = t;
    const slotCap = this.caps.get('fileSlot') ?? 0;
    for (const s of this.scopes.values()) {
      const d = s.open;
      if (!d) continue;
      d.busySlotMs += d.busy * dt;
      if (d.mergeStartedAt !== null && Number.isFinite(slotCap)) {
        d.headroomSlotMs += Math.max(0, slotCap - this.busySlots) * dt;
        d.slotCapMsDuringMerge += slotCap * dt;
      }
      for (const r of RESOURCES) {
        const cap = this.caps.get(r);
        if (cap === undefined || !Number.isFinite(cap)) continue;
        add(d.idleMs, r, Math.max(0, cap - this.usedOf(r)) * dt);
      }
    }
  }

  private refreshCaps(): void {
    for (const r of RESOURCES) this.caps.set(r, this.capacity(r));
  }

  /** File slots come from fileStarted/fileDone; the rest from acquired/released. */
  private usedOf(r: ResourceName): number {
    return r === 'fileSlot' ? this.busySlots : (this.used.get(r) ?? 0);
  }

  private scopeState(scope: ScopeKey, t: number): ScopeState {
    let s = this.scopes.get(scope);
    if (!s) {
      s = { firstOpenedAt: t, daysDone: 0, open: null, lastDone: null };
      this.scopes.set(scope, s);
    }
    return s;
  }

  private openDay(day: DayHandle): DayState | null {
    const d = this.scopes.get(day.scope)?.open;
    return d && d.date === day.date ? d : null;
  }

  /** The open day of the task that is acquiring, or null when none can be told. */
  private dayOfCurrentTask(): DayState | null {
    const ctx = currentTaskContext();
    if (!ctx) return null;
    const d = this.scopes.get(ctx.scope)?.open;
    return d && d.date === ctx.day ? d : null;
  }

  /** Forget a day that never merged. Its files' fileDone still frees the process-wide slots. */
  private closeOpen(d: DayState): void {
    this.days.delete(dayKey(d.scope, d.date));
  }

  private report(d: DayState): DayMetrics {
    const end = d.mergeDoneAt ?? this.lastT;
    const readEnd = d.readsDoneAt ?? end;
    const readMs = Math.max(0, readEnd - d.openedAt);
    const mergeMs = d.mergeStartedAt === null ? 0 : Math.max(0, end - d.mergeStartedAt);
    return {
      scope: d.scope,
      date: d.date,
      files: d.files,
      readMs,
      meanBusySlots: readMs > 0 ? d.busySlotMs / readMs : 0,
      mergeMs,
      gapToNextDayMs: d.gapToNextDayMs ?? -1,
      waitMsByResource: { ...d.waitMs },
      headroomSlotMsDuringMerge: d.headroomSlotMs,
      idleMsByResource: { ...d.idleMs },
    };
  }
}

function add(m: Partial<Record<ResourceName, number>>, r: ResourceName, v: number): void {
  m[r] = (m[r] ?? 0) + v;
}
