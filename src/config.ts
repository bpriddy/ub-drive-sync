/**
 * config.ts — env validation. Fail-fast at boot.
 *
 * Subset of GUB's env schema: only the variables this Job actually reads
 * (Drive tuning, Gemini, mail, bot-OAuth, self-trigger plumbing). Other
 * GUB variables — JWT keys, GOOGLE_CLIENT_ID, CORS, etc. — are not
 * needed: this Job has no HTTP surface, no auth issuance, no CORS.
 */
import { z } from 'zod';
import { parseThinkingMap } from './ai/thinking';

/** A per-request timeout in ms; `0` disables it (the pre-timeout behaviour). */
const timeoutMs = (fallback: string) =>
  z.string().default(fallback).transform(Number).pipe(z.number().int().min(0));

/** A positive integer setting. */
const count = (fallback: string) =>
  z.string().default(fallback).transform(Number).pipe(z.number().int().safe().min(1));

/** A positive integer setting with no default (undefined when unset). */
const optionalCount = () =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : Number(v)))
    .pipe(z.number().int().safe().min(1).optional());

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']).default('info'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),

  // ── Bot-OAuth (Drive API) ────────────────────────────────────────────────
  // Required at runtime — without these, buildBotOAuthClient throws a clear
  // BotCredentialsConfigError. Optional in the schema so `npm run dev` can
  // still boot for non-Drive-touching tasks.
  GUB_BOT_OAUTH_CLIENT_ID: z.string().optional(),
  GUB_BOT_OAUTH_CLIENT_SECRET: z.string().optional(),

  // ── Drive scan tuning ────────────────────────────────────────────────────
  DRIVE_ROOT_FOLDER_ID: z.string().optional(),
  DRIVE_DELAY_BETWEEN_ACCOUNTS_MS: z.string().default('5000').transform(Number),
  DRIVE_DELAY_BETWEEN_CAMPAIGNS_MS: z.string().default('2000').transform(Number),
  // 300 MB default. Only enforced for BINARY downloads (PDF, DOCX, PPTX,
  // text/*) where we pull bytes into memory. Google-native files
  // (Docs/Sheets/Slides) are API-traversed and skip this cap entirely.
  // Note: a 300 MB binary requires meaningful runtime memory — the
  // Cloud Run Job's --memory should be >=1Gi (currently 1Gi; bump to
  // 2Gi if you start seeing OOM on the largest PDFs).
  DRIVE_MAX_FILE_SIZE_BYTES: z.string().default('314572800').transform(Number),
  // In-flight budget for BINARY downloads. A download is buffered whole and its
  // parser then builds structures next to the buffer, so N workers x up to
  // DRIVE_MAX_FILE_SIZE_BYTES can exceed the job's memory. The metadata sizes
  // of the downloads in flight (fetch + parse) sum to at most
  // DOWNLOAD_INFLIGHT_BYTES; a file at or above DOWNLOAD_HEAVY_BYTES, or of
  // unknown size, runs alone. 600 MiB / 50 MiB: a transfer briefly holds ~2x its
  // size (the chunks plus the concatenated Buffer), which still fits the 2Gi
  // job. No flag: the default is the bound, and it only limits concurrency.
  // HEAVY must not exceed INFLIGHT (checked in loadConfig).
  DOWNLOAD_INFLIGHT_BYTES: z
    .string()
    .default('629145600')
    .transform(Number)
    .pipe(z.number().int().safe().min(1)),
  DOWNLOAD_HEAVY_BYTES: z
    .string()
    .default('52428800')
    .transform(Number)
    .pipe(z.number().int().safe().min(1)),
  // Google-native files (Docs/Sheets/Slides) have no byte size to check before
  // the read, so their cap is on the extracted TEXT: a file whose walked text is
  // longer than this is skipped (skip_reason 'too_many_chars'), not truncated.
  // 2M characters is far above real documents (an 825k-character sheet has been
  // seen). It bounds what goes on to hashing, the LLM stage and the DB; the API
  // response itself is already in memory by the time the walker returns.
  NATIVE_MAX_CHARS: z
    .string()
    .default('2000000')
    .transform(Number)
    .pipe(z.number().int().safe().min(1)),
  DRIVE_PROPOSAL_TTL_DAYS: z.string().default('14').transform(Number),
  /**
   * drive_file_snapshots rows (the Drive name index) allowed to fail per
   * batch before the run itself fails. 0 = any failed row fails the run, so
   * the queue retries it and a DB/schema problem cannot quietly empty the
   * index again. Raising it is a stop-gap while that problem is fixed: the
   * files over the limit stay stale in the index until they change again.
   */
  SNAPSHOT_WRITE_FAILURE_LIMIT: z
    .string()
    .default('0')
    .transform(Number)
    .pipe(z.number().int().min(0)),
  /**
   * Folder classify prompt size (#69). `off` (the default) sends the whole
   * folder tree. `auto` sends folders down to one level below the deepest
   * campaign root of the previous classification or campaign anchor, plus
   * every anchor and its ancestors; deeper folders appear as a count on their
   * shown ancestor.
   *
   * Owner: the Drive scan hardening track (#71). Cutover: measure the prompt
   * size offline first (`npm run classify-prompt-size`, $0), then set `auto` on
   * dev in deploy.yml. After two weeks of forward runs whose classification
   * matches the weekly uncapped pass, `auto` becomes the only behaviour and the
   * flag is deleted. A mismatch means back to `off`.
   */
  CLASSIFY_DEPTH_CAP_MODE: z.enum(['off', 'auto']).default('off'),
  /** The `auto` cap for an account with no previous campaign root. */
  CLASSIFY_DEFAULT_DEPTH_CAP: z
    .string()
    .default('5')
    .transform(Number)
    .pipe(z.number().int().min(1)),

  // ── AI / Gemini ──────────────────────────────────────────────────────────
  GEMINI_API_KEY: z.string().optional(),
  /**
   * Route Gemini calls through the Gemini Enterprise Agent Platform (the
   * GCP-project surface: SA/ADC auth, project quotas + billing, enterprise
   * data terms) instead of the consumer Developer API. Requires
   * GCP_PROJECT_ID; auth is ADC (job SA in Cloud Run, gcloud ADC locally).
   * 'false' falls back to the consumer API key path.
   */
  GEMINI_USE_ENTERPRISE: z
    .string()
    .default('true')
    .transform((v) => v === 'true'),
  /**
   * Model location for the enterprise surface. gemini-3.5-flash is served
   * from the GLOBAL endpoint only — not a region. Distinct from GCP_REGION
   * (where our infra lives).
   */
  GEMINI_LOCATION: z.string().default('global'),
  GEMINI_MAX_INPUT_CHARS: z.string().default('40000').transform(Number),
  /**
   * Content-aware skips in the scan core. `off` (the default) is the behaviour
   * before them. `on`:
   *   - Drive is asked for the files' content markers (drive/client.ts fileFields);
   *   - a trashed file is skipped (skip_reason 'trashed');
   *   - snapshot rows carry the versioned content hash (src/scan/content-gate.ts);
   *   - the forward run skips interpret and idea extraction for a file whose
   *     content hash matches its newest committed extracted row
   *     (skip_reason 'content_unchanged'; docs/drive-file-index.md).
   */
  SKIP_UNCHANGED_CONTENT: z.enum(['off', 'on']).default('off'),
  /**
   * Worker-pool concurrency for the per-entity distill+synth+write loop
   * inside processBatch. Each entity owns a discrete status_markdown blob
   * on its own row (one per account, one per campaign) — workers never
   * touch the same row, so parallel writes don't race. Default 8 is
   * "max safe" under the bumped Prisma pool (10) and Gemini 2.5 Pro's
   * paid-tier RPM cap (~1000). On a 16-entity day, ~40min sequential
   * synth → ~5min parallel.
   */
  SYNTH_CONCURRENCY: z.string().default('8').transform(Number),
  /**
   * D3 (#39) / D4 (#40): reconcile the scan's candidate insights against the
   * insight store. 'off' (default) skips reconciliation entirely; 'dryrun'
   * embeds, retrieves top-K neighbors, and prints zod-validated ops after the
   * D2 candidate print — zero DB writes. 'propose' (forward driver only)
   * additionally emits each non-NOOP op as a kind='insight_op'
   * drive_change_proposal — review-gated per the B1 ruling (2026-08-19);
   * GUB's applyDecisions writes the insights store on approval.
   */
  INSIGHT_RECONCILE: z.enum(['off', 'dryrun', 'propose']).default('off'),

  // ── Request timeouts (ms, per attempt; 0 = none) ────────────────────────
  // A stalled call used to hang until undici's 300 s fetch default (Gemini)
  // or forever (googleapis). Each Gemini attempt aborts at its call type's
  // deadline and is retried like a 408. Distill calls of ~185 s are
  // legitimate; folder classify can run past 300 s.
  GEMINI_TIMEOUT_INTERPRET_MS: timeoutMs('120000'),
  GEMINI_TIMEOUT_DISTILL_MS: timeoutMs('240000'),
  GEMINI_TIMEOUT_CLASSIFY_MS: timeoutMs('420000'),
  /** Every other Gemini call (synthesis, ideas, asset folders, merges…). */
  GEMINI_TIMEOUT_DEFAULT_MS: timeoutMs('300000'),

  /**
   * Thinking level per Gemini call (#69): a JSON object from a call tag, or
   * a short call-type name such as "interpret" or "distill" (src/ai/
   * thinking.ts), to MINIMAL | LOW | MEDIUM | HIGH. Empty, the default,
   * sends no thinking parameter: every call runs at the model's default
   * level, as before. That is the rollback.
   *
   * Owner: the Drive scan hardening track (#71). It is a tuning setting, not a
   * rollout flag: the October A/B kept the default for interpret, so nothing
   * sets it today. If it is still empty six months after this lands, delete it
   * and the per-tag plumbing; set a tag only with an A/B that shows the same
   * answers at the lower level.
   */
  GEMINI_THINKING_BY_TAG: z
    .string()
    .default('{}')
    .transform((raw, ctx) => {
      try {
        return parseThinkingMap(raw);
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: (err as Error).message });
        return z.NEVER;
      }
    }),
  /**
   * LOCAL A/B runs only (scripts/ab-thinking.ts, #69): when set, every
   * preset call appends its rendered prompt and answer to
   * `<dir>/<preset key>.jsonl` (src/ai/capture.ts). Records hold customer
   * content, so a directory inside this repository is refused. Never set it
   * in a deployed environment. Unset, the default, captures nothing.
   */
  GEMINI_CAPTURE_DIR: z.string().optional(),
  /** Drive / Docs / Slides / Sheets / Activity / People reads. */
  DRIVE_READ_TIMEOUT_MS: timeoutMs('60000'),
  /** Binary downloads (files.get alt=media), headers + body. */
  DRIVE_MEDIA_TIMEOUT_MS: timeoutMs('300000'),

  // ── Shared limits (D54, ub-drive-sync#115; src/limits) ──────────────────
  // One process runs many days at once, so every limit below is process-wide.
  // The defaults keep today's one-day path from ever waiting on them; the
  // scheduler trial raises the Drive ones.
  /** Drive calls started per second (today's limiter: 4/s). */
  DRIVE_CALLS_PER_SEC: count('4'),
  /** Drive calls in flight at start, adapted up to the max on success. */
  DRIVE_INFLIGHT_INITIAL: count('4'),
  DRIVE_INFLIGHT_MAX: count('4'),
  /**
   * Gemini calls in flight: starts at INITIAL, +1 after ADAPT_SUCCESS_STEP
   * successes in a row (up to MAX), halved on a 429 (down to MIN). 32 is well
   * above today's 8 synth workers + 4 file workers, so they never wait.
   */
  GEMINI_CONCURRENCY_INITIAL: count('32'),
  GEMINI_CONCURRENCY_MIN: count('4'),
  GEMINI_CONCURRENCY_MAX: count('128'),
  /** Consecutive successes before an adaptive limit grows by one. */
  ADAPT_SUCCESS_STEP: count('20'),
  /** File reads in flight across every open day. */
  FILE_SLOTS: count('32'),
  /** Downloaded files parsed at once. Unset: os.availableParallelism(). */
  CPU_PARSE_SLOTS: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? undefined : Number(v)))
    .pipe(z.number().int().min(1).optional()),
  /**
   * Prisma pool size (prisma.ts reads the same variable) and the matching
   * limits().db counter. Cloud SQL allows 50; drive-sync's share is ~20.
   */
  DB_CONNECTION_LIMIT: count('20'),
  /** Longest a persist transaction waits for a pooled connection (Prisma maxWait). */
  PERSIST_TX_MAX_WAIT_MS: count('30000'),
  /** Scopes with a day open at once. */
  MAX_OPEN_SCOPES: count('16'),
  /**
   * Google-native reads (Docs, Slides, Sheets) in flight in the scheduler.
   * Their API responses are held whole in memory and the download byte
   * budget doesn't see them, so they get their own count.
   */
  NATIVE_READS_MAX: count('16'),

  // ── Scheduler mode (D54; main.ts `scheduler`) ───────────────────────────
  // Cloud Run passes only the mode, so the trial's controls are env vars.
  /** Comma-separated account_drive or account ids: only their scopes are claimed. Unset: all. */
  SCHED_SCOPE_FILTER: z
    .string()
    .optional()
    .transform((v) =>
      v === undefined
        ? undefined
        : v
            .split(',')
            .map((x) => x.trim())
            .filter((x) => x.length > 0),
    ),
  /** Stop a scope (its request back to pending) after this many merged days. */
  SCHED_MAX_DAYS: optionalCount(),
  /** Stop a scope after this many merged days of at least SCHED_FULL_DAY_MIN_FILES files. */
  SCHED_STOP_AFTER_FULL_DAYS: optionalCount(),
  SCHED_FULL_DAY_MIN_FILES: count('100'),
  /** Exit after this long with nothing claimed and nothing running. */
  SCHED_IDLE_EXIT_MS: timeoutMs('60000'),

  // ── Notify URLs ──────────────────────────────────────────────────────────
  GUB_ADMIN_BASE_URL: z.string().url().default('http://localhost:5173'),
  GUB_REVIEW_BASE_URL: z.string().url().optional(),

  // ── Mail ─────────────────────────────────────────────────────────────────
  MAIL_DRIVER: z.enum(['console', 'mailgun']).default('console'),
  MAILGUN_API_KEY: z.string().optional(),
  MAILGUN_DOMAIN: z.string().optional(),
  MAILGUN_REGION: z.enum(['us', 'eu']).default('us'),
  MAIL_FROM_ADDRESS: z.string().email().optional(),
  MAIL_FROM_NAME: z.string().default('GUB'),

  // ── Self-trigger (chunked-sync continuation) ─────────────────────────────
  // Required for the `continue` mode to be reachable from the runner. If
  // these are unset, scheduleContinuation() logs and gives up — the
  // paused sync_run will be reaped by the next entry's reaper after
  // PAUSED_THRESHOLD_MINUTES, surfacing the misconfiguration.
  GCP_PROJECT_ID: z.string().optional(),
  GCP_REGION: z.string().optional(),
  DRIVE_SYNC_JOB_NAME: z.string().optional(),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(): Config {
  // Treat empty strings as "not set" so the same schema works whether a
  // var is omitted or left blank in .env. (Same trick as GUB.)
  const cleaned: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string' && v !== '') cleaned[k] = v;
  }
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    const errors = parsed.error.errors.map((e) => `  ${e.path.join('.')}: ${e.message}`).join('\n');
    throw new Error(`Environment configuration invalid:\n${errors}`);
  }
  // Cross-field: a file below the heavy threshold has to fit in the in-flight
  // budget, or it could never be admitted. Fail at boot rather than hang on
  // the first download.
  const { DOWNLOAD_HEAVY_BYTES: heavy, DOWNLOAD_INFLIGHT_BYTES: inflight } = parsed.data;
  if (heavy > inflight) {
    throw new Error(
      `Environment configuration invalid:\n  DOWNLOAD_HEAVY_BYTES: must not exceed DOWNLOAD_INFLIGHT_BYTES (${heavy} > ${inflight})`,
    );
  }
  // An adaptive limit has to start inside its own range.
  const d = parsed.data;
  const ranges: Array<[string, number, number, number]> = [
    [
      'GEMINI_CONCURRENCY_INITIAL',
      d.GEMINI_CONCURRENCY_MIN,
      d.GEMINI_CONCURRENCY_INITIAL,
      d.GEMINI_CONCURRENCY_MAX,
    ],
    ['DRIVE_INFLIGHT_INITIAL', 1, d.DRIVE_INFLIGHT_INITIAL, d.DRIVE_INFLIGHT_MAX],
  ];
  for (const [key, min, initial, max] of ranges) {
    if (initial < min || initial > max) {
      throw new Error(
        `Environment configuration invalid:\n  ${key}: must be between ${min} and ${max} (got ${initial})`,
      );
    }
  }
  return parsed.data;
}

export const config = loadConfig();
