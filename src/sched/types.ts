/**
 * The scheduler's contract (gcp-universal-backend D54, ub-drive-sync#115).
 *
 * One long-lived process runs two kinds of task:
 *   - a file task reads and extracts one file of a day (parallel, no shared
 *     state until the day's merge);
 *   - a merge task merges one scope's day (distill, synthesis, writes, drain).
 *     A scope's days merge one at a time, in date order.
 *
 * Free capacity is filled with the current days of scopes in progress, then
 * other scopes' current days (oldest request first, round robin), then work
 * waits at the shared limits. A task waits only on the resources it uses.
 * Merges are served ahead of file reads for Gemini. Days are never read ahead
 * (#114).
 *
 * Types only: the scheduler (core.ts), the limits (src/limits) and the
 * measurement (metrics.ts) are built against these.
 */

/** One scope: an account in one office, or its global drives. `${accountId}:${officeId ?? 'global'}` */
export type ScopeKey = string;

export function scopeKey(accountId: string, officeId: string | null): ScopeKey {
  return `${accountId}:${officeId ?? 'global'}`;
}

/** A shared, process-wide limit. */
export type ResourceName =
  | 'drive'
  | 'docs'
  | 'slides'
  | 'sheets'
  | 'gemini'
  | 'downloadBytes'
  | 'cpuParse'
  | 'db'
  | 'fileSlot';

/** Who is asking: a merge is served before a file read where both wait. */
export type TaskPriority = 'merge' | 'file';

/** The rate-paced APIs a file's read goes through. */
export type PacedApi = 'drive' | 'docs' | 'slides' | 'sheets';

/**
 * What reading one file needs, known before it starts (from its mime type and
 * size), so the scheduler can start it only when those resources have room.
 */
export interface FileProfile {
  /** The paced APIs its read calls. Empty for a file that is only recorded. */
  gates: PacedApi[];
  /** Bytes it downloads (reserved from the download budget), or null for none. */
  bytes: number | null;
  /** Whether its read calls Gemini. */
  llm: boolean;
}

/** One scope's open day: its files to read, then its merge. */
export interface DayHandle {
  readonly scope: ScopeKey;
  /** YYYY-MM-DD */
  readonly date: string;
  /** The `drive_sync_runs` row this day's work is recorded under. */
  readonly runId: string;
  readonly files: ReadonlyArray<FileProfile>;
  /** Read file `i` and accept its outcome (outcomes are applied in file order). */
  readFile(i: number): Promise<void>;
  /** After every file is read: the asset pass, stage 3, the gates, drain and the run row. */
  merge(): Promise<void>;
}

/** A scope's queue of days, as the scheduler sees it. */
export interface ScopeSource {
  readonly scope: ScopeKey;
  /** When its request was made: older scopes are filled first. */
  readonly requestedAt: Date;
  /** Open the scope's next day, or null when it has none left. Called only after the previous day merged. */
  openNextDay(): Promise<DayHandle | null>;
  /** A day failed: retry the scope after a delay, or stop it. Other scopes carry on. */
  onDayFailed(day: DayHandle, err: unknown): Promise<{ retryAfterMs: number } | 'stop'>;
  /**
   * openNextDay rejected: retry the open after a delay, or stop. Without it
   * the scope stops at once.
   */
  onOpenFailed?(err: unknown): Promise<{ retryAfterMs: number } | 'stop'>;
}

/** Called once per started task; releases what it holds. */
export type Release = () => void;

/** Scheduler events, in time order. `t` is milliseconds from the observer's clock. */
export interface SchedulerObserver {
  dayOpened(day: DayHandle, t: number): void;
  fileStarted(day: DayHandle, i: number, t: number): void;
  fileDone(day: DayHandle, i: number, t: number): void;
  readsDone(day: DayHandle, t: number): void;
  mergeStarted(day: DayHandle, t: number): void;
  mergeDone(day: DayHandle, ok: boolean, t: number): void;
}

/** Limit events: waits, use, and changes to an adaptive capacity. */
export interface LimitsObserver {
  acquired(resource: ResourceName, waitedMs: number, units: number, priority?: TaskPriority): void;
  released(resource: ResourceName, units: number): void;
  capacityChanged(
    resource: ResourceName,
    capacity: number,
    reason: 'success-run' | 'rate-limited',
  ): void;
}

/** One day's measurement, logged as `[sched.day]` and kept in the day's log summary. */
export interface DayMetrics {
  scope: ScopeKey;
  date: string;
  files: number;
  /** From the day opening to its last file read. */
  readMs: number;
  /** Mean file slots this day held while reading. */
  meanBusySlots: number;
  mergeMs: number;
  /** From this day's merge ending to the scope's next day opening. */
  gapToNextDayMs: number;
  /** Time this day's tasks waited on each resource. */
  waitMsByResource: Partial<Record<ResourceName, number>>;
  /**
   * Free file slots × time while this scope's day was merging: the room
   * reading the next day ahead could have used (#114).
   */
  headroomSlotMsDuringMerge: number;
  /** Process-wide unused capacity × time over this day's span, per resource. */
  idleMsByResource: Partial<Record<ResourceName, number>>;
}
