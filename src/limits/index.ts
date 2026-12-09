/**
 * limits — the process-wide shared limits (D54, ub-drive-sync#115).
 *
 * One process runs many days at once, and they all share these. A task waits
 * only at the limits it uses, and a merge is served before a file read.
 *
 *   gemini      Gemini calls in flight; capacity follows geminiAimd
 *   geminiAimd  grows on successes, halves on a 429 (GeminiLlmDriver feeds it)
 *   driveAimd   Drive calls in flight; the scheduler wires it to the Drive limiter
 *   cpuParse    downloaded files parsed at once (withDownloadedFile)
 *   db          Prisma connections; the same size as the pool (prisma.ts)
 *   fileSlots   file reads in flight across every open day
 *
 * Built lazily from config on first use, so importing this has no config
 * dependence of its own. The defaults are high enough that today's one-day
 * path never waits on them.
 */
import { availableParallelism } from 'node:os';
import { config, type Config } from '../config';
import type { LimitsObserver } from '../sched/types';
import { Aimd } from './aimd';
import { CapacityCounter } from './counter';

export { Aimd, type AimdOptions } from './aimd';
export { CapacityCounter } from './counter';

export interface Limits {
  gemini: CapacityCounter;
  geminiAimd: Aimd;
  driveAimd: Aimd;
  cpuParse: CapacityCounter;
  db: CapacityCounter;
  fileSlots: CapacityCounter;
}

export interface LimitsConfig {
  geminiInitial: number;
  geminiMin: number;
  geminiMax: number;
  driveInflightInitial: number;
  driveInflightMax: number;
  successesPerStep: number;
  cpuParseSlots: number;
  dbConnections: number;
  fileSlots: number;
  observer?: LimitsObserver;
}

/**
 * The settings from config. Each falls back to its schema default, because a
 * unit suite's mocked config carries only the keys that suite cares about.
 */
export function limitsConfigFromEnv(): LimitsConfig {
  const c: Partial<Config> = config;
  return {
    geminiInitial: c.GEMINI_CONCURRENCY_INITIAL ?? 32,
    geminiMin: c.GEMINI_CONCURRENCY_MIN ?? 4,
    geminiMax: c.GEMINI_CONCURRENCY_MAX ?? 128,
    driveInflightInitial: c.DRIVE_INFLIGHT_INITIAL ?? 4,
    driveInflightMax: c.DRIVE_INFLIGHT_MAX ?? 4,
    successesPerStep: c.ADAPT_SUCCESS_STEP ?? 20,
    cpuParseSlots: c.CPU_PARSE_SLOTS ?? availableParallelism(),
    dbConnections: c.DB_CONNECTION_LIMIT ?? 20,
    fileSlots: c.FILE_SLOTS ?? 32,
  };
}

function buildLimits(o: LimitsConfig): Limits {
  const obs = o.observer;
  const geminiAimd = new Aimd({
    name: 'gemini',
    initial: o.geminiInitial,
    min: o.geminiMin,
    max: o.geminiMax,
    successesPerStep: o.successesPerStep,
    obs,
  });
  const gemini = new CapacityCounter('gemini', geminiAimd.value, obs);
  geminiAimd.subscribe((n) => gemini.setCapacity(n));
  return {
    gemini,
    geminiAimd,
    driveAimd: new Aimd({
      name: 'drive',
      initial: o.driveInflightInitial,
      min: 1,
      max: o.driveInflightMax,
      successesPerStep: o.successesPerStep,
      obs,
    }),
    cpuParse: new CapacityCounter('cpuParse', o.cpuParseSlots, obs),
    db: new CapacityCounter('db', o.dbConnections, obs),
    fileSlots: new CapacityCounter('fileSlot', o.fileSlots, obs),
  };
}

let processLimits: Limits | undefined;

/** The process-wide limits, built from config on first use. */
export function limits(): Limits {
  processLimits ??= buildLimits(limitsConfigFromEnv());
  return processLimits;
}

/**
 * Tests: replace the singleton with a fresh one, from config plus `o`. Holders
 * of the old instance keep it; call this between tests, not during one.
 */
export function __resetLimitsForTests(o: Partial<LimitsConfig> = {}): void {
  processLimits = buildLimits({ ...limitsConfigFromEnv(), ...o });
}
