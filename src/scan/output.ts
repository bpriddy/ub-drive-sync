// Part of the scan core (src/scan/) — mode-agnostic batch machinery shared
// by every driver (day-walk backfill today; the Activity forward driver next).
import { appendFileSync } from 'node:fs';
import { taskSlot } from '../sched/context';

// ── Output ───────────────────────────────────────────────────────────────────

let outputFile: string | null = null;
/**
 * When non-null, every log() line is also pushed here (in addition to
 * stdout / outputFile). Used by `runBackfill`'s programmatic callers
 * (the watch mode) to capture output for persistence as
 * drive_backfill_requests.log_summary.
 */
let logCapture: string[] | null = null;

/**
 * Inside a task (D54) the capture buffer lives in the task's slot, so days
 * running in one process each capture only their own lines. stdout and the
 * CLI tee file stay process-wide.
 */
const CAPTURE_SLOT = 'scan.output.capture';
interface CaptureSlot {
  capture: string[] | null;
}
function captureSlot(): CaptureSlot | null {
  return taskSlot<CaptureSlot>(CAPTURE_SLOT, () => ({ capture: null }));
}

export function log(line = ''): void {
  process.stdout.write(line + '\n');
  if (outputFile) appendFileSync(outputFile, line + '\n');
  const capture = getLogCapture();
  if (capture) capture.push(line);
}

export function rule(title: string): string {
  const head = `═══ ${title} `;
  const remaining = Math.max(3, 78 - head.length);
  return head + '═'.repeat(remaining);
}

export function fmtBytes(n: number | null | undefined): string {
  if (n === null || n === undefined) return '';
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

export function fmtMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.floor((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

/** Set the tee file for log() (CLI --output). Caller creates/truncates it. */
export function setOutputFile(path: string | null): void {
  outputFile = path;
}

/**
 * Read/replace the capture buffer (runBackfill's scope guard swaps it): the
 * current task's inside one, the process-wide one outside.
 */
export function getLogCapture(): string[] | null {
  const slot = captureSlot();
  return slot ? slot.capture : logCapture;
}
export function setLogCapture(buf: string[] | null): void {
  const slot = captureSlot();
  if (slot) slot.capture = buf;
  else logCapture = buf;
}

/**
 * One day's run summary across its tasks (D54). A day runs as several tasks
 * (its file tasks, then its merge), and its summary must hold all of their
 * lines, phase times and token totals and nobody else's. The runner starts
 * every task of the day with this collector's `slots` as withTaskContext's
 * `slots`, so they share one log capture, one phase timer and one usage
 * tally; each day gets its own collector, so days stay apart. The timer and
 * tally are created on first use within the shared map; call
 * printPhaseSummary from the day's last task (the merge).
 */
export interface DayCollector {
  readonly slots: Map<string, unknown>;
}
export function dayCollector(captureLog: string[] | null = null): DayCollector {
  const slots = new Map<string, unknown>();
  slots.set(CAPTURE_SLOT, { capture: captureLog } satisfies CaptureSlot);
  return { slots };
}
