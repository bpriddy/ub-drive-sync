# Drive Sync — Architecture Reference

`gub-drive-sync` reads Drive content for an account, runs LLM extraction +
synthesis, and writes the result to the account's and campaigns'
`status_markdown` columns plus an audit log.

This doc describes the system as it stands. For operations (running it,
troubleshooting), see [`drive-sync-operations.md`](./drive-sync-operations.md).

---

## Modes

Drive sync has two modes. Both share the same extraction → distillation →
synthesis pipeline; they differ in how files are discovered.

### Bootstrap

One-time per account. Walks **every file** currently in the account's
Drive root, processes each file once on the calendar day of its
**`modifiedTime`**, and stamps observations with that day.

- Triggered by clicking **Backfill** in gub-admin's Data Sources page
  (`backfill-pending`).
- Runs on the scheduler (D54, below): one long-lived execution takes each
  claimed scope's queued days one after another, oldest first, until its
  queue is drained.
- Sets `accounts.drive_bootstrap_completed_at` when complete. After that,
  forward sync takes over.

**Why `modifiedTime`?** A file that was edited multiple times shows up
once, on the date of its most recent edit. Synthesis sees observations in
temporal order — newer entries naturally supersede older ones in the
status_markdown.

**Why one day at a time?** Cursor advancement is unambiguous and a failed
persist doesn't lose multi-day work: each day merges, then drains, before
the scope's next day opens.

### Forward sync

Activity-driven (`src/forward/run.ts`, design in
[forward-sync-v2-design.md](forward-sync-v2-design.md)). Each run reads the
Drive Activity API for the account's Drive root in
`(drive_forward_cursor_at, now]`, scans each changed file once in one batch
dated by the run, tallies per-editor edit events into `drive_edit_stats`
([edit-stats-decision.md](edit-stats-decision.md)), and moves the cursor once
the window has committed. It proposes; review applies.

- Triggered by Cloud Scheduler `drive-poll-<env>` in mode `forward-all`, on
  the cadence set in gub-admin (daily on dev); **Run now** on the same
  gub-admin panel fires one immediately. `forward-all` queues a `forward`
  request per scope past its backfill, then runs the scheduler (D54, below),
  where each window is one day of its scope.
- A run drains its whole window: no chunking, no continuation chain.
- A drive with a backfill line and no forward cursor starts its first
  window from the line (D53).
- The cursor moves to the window's end only after the batch merged and the
  gates passed; a failed window is retried as the same window.
- How a run works, the cadence per environment, and what changes under a
  weekly cadence: [drive-sync-operations.md](drive-sync-operations.md#forward-sync-after-bootstrap).

---

## Data flow

For ONE chunk (one Cloud Run Job execution):

```
                          ┌──────────────────────────────┐
                          │ Queue: claim row             │
                          │ (SKIP-LOCKED in transaction) │
                          └──────────────┬───────────────┘
                                         │
                                         ▼
                          ┌──────────────────────────────┐
                          │ Engine: setup                │
                          │ - loadEntity                 │
                          │ - read structure cache       │  ← persisted from chunk #1
                          │ - read the backfill queue    │  ← written by chunk #1 (D53)
                          └──────────────┬───────────────┘
                                         │
                          ┌──────────────▼───────────────┐
                          │ Cache MISS path (chunk #1):  │
                          │ - gather folders (Drive API) │ ~33s
                          │ - LLM classify folders       │ ~1m 45s
                          │ - discover files (Drive)     │ ~3 min
                          │ - date files (metadata only) │
                          │ - write queue rows + line    │
                          └──────────────────────────────┘
                                         │
                          ┌──────────────▼───────────────┐
                          │ Pick this chunk's day        │
                          │ (oldest queued day)          │
                          └──────────────┬───────────────┘
                                         │
                          ┌──────────────▼───────────────────────────┐
                          │ Per-file loop (the day's bucket):        │
                          │   - extract content (Drive download +    │
                          │     parse, OR Workspace API for native)  │
                          │   - interpret (Gemini Pro per-file LLM)  │
                          │   - route observations into entity       │
                          │     buckets (account vs each campaign)   │
                          └──────────────┬───────────────────────────┘
                                         │
                          ┌──────────────▼───────────────────────────┐
                          │ Per-entity worker pool                   │
                          │ (concurrency = SYNTH_CONCURRENCY = 8)    │
                          │   for each touched entity:               │
                          │     - distill (Gemini, observations →    │
                          │       field_changes + notes)             │
                          │     - validate field_changes against     │
                          │       schema constraints                 │
                          │     - synthesize (Gemini Pro, merge w/   │
                          │       prior status_markdown)             │
                          │     - persist (DB writes)                │
                          └──────────────┬───────────────────────────┘
                                         │
                          ┌──────────────▼───────────────────────────┐
                          │ Drain the day: delete its queue rows,    │
                          │ move each drive's cursor to it           │
                          │ A drive with no rows left:               │
                          │   - set bootstrap_completed_at           │
                          └──────────────┬───────────────────────────┘
                                         │
                          ┌──────────────▼───────────────────────────┐
                          │ Scheduler: the scope's next day opens    │
                          │ (entity and structure re-loaded from the │
                          │ DB), until its queue is drained          │
                          └──────────────────────────────────────────┘
```

---

## Schema

Per the v2 migration (`20260610000000_drive_sync_v2`) and the cache
migration (`20260610100000_drive_bootstrap_cache`).

### `accounts` (drive-sync fields only)

| Column                           | Type        | Purpose                                                                                                                                                                            |
| -------------------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `drive_folder_id`                | TEXT        | Root folder of this account's Drive tree                                                                                                                                           |
| `drive_last_run_at`              | TIMESTAMPTZ | Wall-clock of the latest sync run (bootstrap or forward) touching this account                                                                                                     |
| `drive_bootstrap_cursor`         | DATE        | Latest completed modifiedTime day in the bootstrap walk. NULL = bootstrap hasn't started.                                                                                          |
| `drive_bootstrap_completed_at`   | TIMESTAMPTZ | Set ONCE when bootstrap catches the cursor up to today. After this, forward sync owns the account.                                                                                 |
| `drive_last_synced_at`           | TIMESTAMPTZ | Latest completed forward sync. NULL until first forward chunk.                                                                                                                     |
| `drive_activity_page_token`      | TEXT        | Legacy, unused by the Activity-driven forward driver: its cursor is `drive_forward_cursor_at` (TIMESTAMPTZ, the end of the last committed window).                                 |
| `drive_structure_classification` | JSONB       | Cached `{ fingerprint, entityMap, folders, ... }`. Built by bootstrap chunk #1; reused by chunks 2..N. SURVIVES bootstrap completion; forward sync re-uses with hash invalidation. |
| `drive_bootstrap_files`          | JSONB       | Deprecated (D53): the old single saved file list. No longer read; replaced by the backfill queue below.                                                                            |
| `status_markdown`                | TEXT        | Synthesized human-readable summary (general bullets)                                                                                                                               |
| `status_sensitive_markdown`      | TEXT        | Synthesized summary, sensitive tier (per D29)                                                                                                                                      |

### `campaigns` (drive-sync fields only)

| Column                      | Type        | Purpose                                                                        |
| --------------------------- | ----------- | ------------------------------------------------------------------------------ |
| `drive_folder_id`           | TEXT        | Optional: the campaign's specific subfolder, used for structure classification |
| `drive_folder_path`         | TEXT        | Human-readable breadcrumb from account root                                    |
| `drive_last_run_at`         | TIMESTAMPTZ | Wall-clock of the latest run that updated this campaign's status_markdown      |
| `status_markdown`           | TEXT        | Per-campaign synthesized summary                                               |
| `status_sensitive_markdown` | TEXT        | Per-campaign sensitive tier                                                    |

### `drive_sync_runs`

Queue of bootstrap + forward runs.

| Column                    | Type          | Purpose                                                                                                                                                                                             |
| ------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                      | UUID PK       |                                                                                                                                                                                                     |
| `account_id`              | UUID FK       |                                                                                                                                                                                                     |
| `mode`                    | TEXT          | `'bootstrap'` \| `'forward'` (CHECK constraint enforced)                                                                                                                                            |
| `status`                  | TEXT          | `'pending'` \| `'running'` \| `'completed'` \| `'failed'`                                                                                                                                           |
| `requested_by`            | UUID FK staff | Human staff for operator clicks; system-staff UUID for scheduler day rows                                                                                                                           |
| `requested_at`            | TIMESTAMPTZ   | When the row was written                                                                                                                                                                            |
| `started_at`              | TIMESTAMPTZ   | When claim happened (status → running)                                                                                                                                                              |
| `completed_at`            | TIMESTAMPTZ   | Terminal time                                                                                                                                                                                       |
| `last_heartbeat_at`       | TIMESTAMPTZ   | Liveness pulse; engine updates every 5 min while running                                                                                                                                            |
| `attempts`                | INT           | SKIP-LOCKED claim increments; terminal failure at MAX_ATTEMPTS=3                                                                                                                                    |
| `next_attempt_at`         | TIMESTAMPTZ   | Earliest re-claim after transient failure (exponential backoff)                                                                                                                                     |
| `all_remaining`           | BOOL          | True → after this chunk, queue another in the same mode if work remains                                                                                                                             |
| `files_processed`         | INT           | Files processed in this chunk                                                                                                                                                                       |
| `activity_page_token_in`  | TEXT          | Legacy, unused by the Activity-driven forward driver                                                                                                                                                |
| `activity_page_token_out` | TEXT          | Legacy, unused by the Activity-driven forward driver                                                                                                                                                |
| `error_message`           | TEXT          | Last failure detail — written on transient retries and stale reclaims as well as terminal failure, and not cleared on later success, so a completed row can still show an old failure (known quirk) |
| `log_summary`             | TEXT          | Last ~40 lines / 2KB of engine stdout                                                                                                                                                               |

Indexes:

- `drive_sync_runs_pickup_idx` on `(status, next_attempt_at, requested_at)` — claim
- `drive_sync_runs_history_idx` on `(account_id, requested_at DESC)` — UI
- `drive_sync_runs_heartbeat_idx` on `(status, last_heartbeat_at)` — partial — stale-recovery scan

### `*_changes`

Append-only audit log per entity property (the change-tracking pattern
shared with the rest of the org schema). Drive-sync writes are attributed
to the system-staff UUID `dcd5d8e3-0000-4000-a000-000000000001`.

---

## Offices and drives (D48)

Client details and status are kept per Anomaly office (gcp-universal-backend
D48, #317). An account can have several drives (`account_drives`), each with
an office, or none: a drive with no office is global.

- **A run is one scope:** an account and an office, or the account's global
  drives (`drive_sync_runs.office_id`; null is global). `src/drive/scope.ts`.
- **One timeline per scope.** The scope's drives are walked together, day by
  day: each run takes the oldest queued day across them (D53, below). Each
  drive keeps its own queue, cursor and structure cache, so a drive linked
  later still has its history read. A drive whose backfill is done is forward
  sync's.
- **Which record.** A scope reads and writes only its own record:
  `account_offices` / `campaign_offices` for an office, the account's and
  campaigns' own columns for global (`src/drive/record.ts`). Nothing from an
  office's drive is written to the global record. An office does not keep
  `industry`. A new campaign found in an office's drive is created as identity
  only (name, folder); its fields and markdown go on that office's record. A
  piece is created with its scope's office.
- **Sync never overrides a person's value:** a field whose latest change row
  on that record was written by a person, and not applied from a proposal, is
  left as it is.
- **Proposals, change rows and runs carry the office.** Forward sync proposes
  against the scope's record.
- **Not moved yet:** an account with no `account_drives` but a
  `drive_folder_id` is one global scope whose state is the account's own
  `drive_*` columns, exactly as before (#321 moves them).
- **forward-all** queues one run per scope whose drives have all finished
  their bootstrap.

## Bootstrap chain cache

The 5-minute prelude (gather folders, LLM classify, discover files) is
identical for every chunk in a bootstrap chain — the structure doesn't
change while the chain runs. The structure classification is cached and the
files are queued (D53), so chunks 2..N skip the prelude.

### `drive_structure_classification`

```jsonc
{
  "fingerprint": "sha256-hex-of-canonical-folder-list",
  "entityMap": {/* classifyFolders output */},
  "folders": [/* gatherFolders output */],
}
```

- Built by bootstrap chunk #1, written via `persistStructureCache`.
- Reused by chunks 2..N (currently trusted; for forward sync we'll
  re-gather + re-hash + compare).
- Survives bootstrap completion; forward sync inherits it.
- **A tree too large for one classify call is capped to fit**
  (`capToFit`, `src/drive/structure.ts`, ub-drive-sync#111). If the whole
  tree, or the tree at the configured `CLASSIFY_DEPTH_CAP_MODE` cap, would be
  past 80% of the model's input limit (estimated at 38 tokens a folder), the
  classifier is shown the folders down to the deepest depth that fits. Anchors
  and their ancestors always stay. Diageo's 62,245 folders came to 2.3M
  tokens whole, and every run failed before reading a file.

### The backfill queue (D53, ub-drive-sync#111)

A drive's files, dated and grouped by day, are rows of
`account_drive_backfill_file_lists`: one per drive, day and part (a day of
more than 2,000 files is cut into parts). `src/backfill/queue.ts`.

- **Written once, by the drive's first run.** It lists the drive, dates every
  file, and writes the days before the **line** in one transaction, in
  statements of at most 2,000 files. The line
  (`account_drives.backfill_line`) is the start of the listing's day.
- **Drained one day per run.** A run takes the oldest queued day across the
  scope's drives, with all of its parts, processes it, then deletes its rows
  and moves each drive's cursor to it. A drive with no rows left is
  complete. A failed day stays queued for the retry.
  `drive_sync_runs.day` records the day each run processed, and
  `drive_file_snapshots` records each file read.
- **Forward sync starts at the line**, so files created or edited while a
  long backfill runs are read by its first window.
- **A file's date is Drive's metadata, never inferred** (`src/backfill/days.ts`).
  It's the first real date of `modifiedTime`, the photo's capture time,
  `createdTime`, and the drive's creation date. A real date is on or after
  2004-09-01 and no later than the listing. `modifiedTime` counts even when
  it's earlier than `createdTime`: uploads keep the file's original edit date.
- **Memory doesn't grow with the queue.** Nothing is held as one database
  value. What remains is the listing, held once by the first run: 98k files
  peak at about 520 MB, and 400k at about 1 GB
  (`src/backfill/__tests__/queue.pg.test.ts`).
- **Not queued:** a dryrun, `--flat`, a campaign scan and a legacy drive (no
  `account_drives` row) list and walk their files in memory every run.
- **`bootstrap_files`, the old single saved list, is deprecated.** It's no
  longer read. A drive part-way through on it is listed again; days up to its
  cursor are not queued again. Its value is cleared when the drive's queue is
  written or its backfill completes.

### Fingerprint

`structureFingerprint(folders)` returns `sha256(canonical(folders))`:

1. Map each folder to `{ id, name, parentId }`.
2. Sort by id (deterministic ordering).
3. JSON-stringify.
4. SHA-256.

Same folder set → same fingerprint regardless of Drive API return order.
Any add/rename/move/delete of a folder → different fingerprint → cache
miss → re-classify.

---

## LLM pipeline

Three LLM steps per chunk. All use Gemini (configurable per-preset in
`prompt_presets` table).

### Per-file (extract → interpret)

For every file in the day's bucket:

1. **Extract** (`src/drive/extract.ts`): pull content from Drive.
   - Google-native (Docs/Slides/Sheets): per-type Workspace API. Returns
     structured-but-flat text. No byte cap (nothing is downloaded); the
     walked text is capped by `NATIVE_MAX_CHARS` and a longer one is
     skipped with `too_many_chars` (the API response itself is not bounded).
   - Binary (PDF/DOCX/PPTX/text/*): `downloadFileBuffer` + per-type
     parser. Size cap (`DRIVE_MAX_FILE_SIZE_BYTES`, default 300MB).
     Downloads and their parse run under a byte-weighted budget
     (`src/drive/download.ts`): the metadata sizes in flight sum to at
     most `DOWNLOAD_INFLIGHT_BYTES`, and a file at or above
     `DOWNLOAD_HEAVY_BYTES` (or of unknown size) runs alone.
   - `predictExtractionSkip` is the metadata-only skip check
     `extractText` runs first — unsupported mimes and oversize files
     short-circuit without any I/O.

2. **Interpret** (`src/drive/interpret.ts`): per-file LLM call via the
   preset `drive.file_extraction.v1`. Inputs: extracted text + account/
   campaign context + known-campaign vocabulary. Outputs:
   - `account` observations (about the brand at large)
   - `campaign` observations (each tagged with `entity_campaign_name`
     for routing)

### Routing

`routeCampaignObs` (in `src/backfill/routing.ts`) places each campaign
observation into:

- **`existing:<campaignId>`** — name matched a known campaign, or the
  file's folder is owned by an existing campaign
- **`new:<folderId>`** — folder is structure-discovered new candidate
- **`phantom:<normalizedName>`** — LLM emitted a name with no match
  (rare, often noise)

### Per-entity (distill → synthesize)

After all files in the chunk are interpreted, the engine processes each
touched entity (account + each campaign with observations) through:

1. **Distill** (preset `drive.distillation.v1`): observation bucket →
   structured `{ field_changes, notes }`. Field changes get validated
   against the schema (writable fields, allowed enum values, no-op
   detection) before being layered onto the entity's rendering state.

2. **Synthesize** (`status_synthesis_v1` prompt in
   `src/drive/status-synthesis.ts`): merges new observations with the
   entity's prior `status_markdown` (and prior sensitive-tier markdown).
   Outputs quad-output:
   - general context bullets
   - general transient bullets (with `[expires:]` markers)
   - sensitive context bullets
   - sensitive transient bullets

The per-entity loop runs in parallel via `runWithConcurrency`
(`SYNTH_CONCURRENCY=8`). Each entity is fully independent — different
`status_markdown` rows, no shared state.

---

## The queue

Every request, `bootstrap` and `forward` alike, runs on the scheduler (D54,
below). The one-row-at-a-time drain (`processBackfillQueue`) is gone.

### Crash recovery

`reclaimStaleRunning` runs at the top of every execution (and every few
minutes in the scheduler). A row whose `last_heartbeat_at` is older than
`STALE_RUNNING_MS = 15min` (3× the 5-min heartbeat interval) is reclaimed: a
request goes back to `pending`, a scheduler day row (its `day` set) fails.
Legacy rows without a heartbeat fall back to `started_at`.

Cancelling a stuck row from the gub-admin UI (the **✕** button)
short-circuits this — operator forces the row to `failed` immediately so
a new Backfill click can queue without waiting for stale-recovery.

## Scheduler mode (D54, ub-drive-sync#115)

ONE long-lived execution claims every pending request, `bootstrap` and
`forward` alike, and runs them in this process, many scopes at once, through
the scheduler (`src/sched/core.ts`): a backfill request runs its scope's
queue (D53) to its end, a forward request runs its Activity window as one
day. Three modes run it, all the same scheduler under the same lock:

| Mode               | Who calls it                                            | What it does first                                                   |
| ------------------ | ------------------------------------------------------- | -------------------------------------------------------------------- |
| `forward-all`      | Cloud Scheduler `drive-poll-<env>`; gub-admin's Run now | Queues one `forward` request per scope past its backfill (see below) |
| `backfill-pending` | gub-admin's per-account Backfill / Sync button          | Nothing: the button already queued a `bootstrap` or `forward` row    |
| `scheduler`        | Operators (the trial)                                   | Nothing                                                              |

The one-day-per-row continuation chain and the one-row-at-a-time forward
drain are gone.

- **One at a time.** A scheduler holds a Postgres session advisory lock
  (`hashtext('ub-drive-sync.scheduler')`) on its own single-connection
  PrismaClient for its whole run (`src/sched/instance-lock.ts`). Another
  execution that can't take it skips the scheduler and logs that another
  scheduler is running (its idle claim picks up new requests, forward-all's
  included).
- **Preparing.** A claimed backfill scope first lists the drives that have
  no queue yet (H's page-by-page listing; at most 2 scopes list at once),
  before it joins the scheduler, so a big first listing doesn't hold up
  other scopes. A claimed forward request first reads its Activity window
  and the changed files' metadata (fetched `DRIVE_INFLIGHT_MAX` at a time,
  each through the Drive limiter), outside that bound.
- **Days.** A scope's days merge one at a time, oldest first; its next day
  opens only after the previous one drained. Every day loads the entity and
  the structure fresh (`openQueuedDay` in `src/backfill/run.ts`), reads its
  files as separate tasks, then merges (`DayBatch.merge`, the gates, the
  merged marker, the drain, the day's run row).
- **Forward windows.** A forward request is one day of its scope, labelled
  by the window's end date (`[sched.day]` uses it): its changed files are
  read as file tasks (`openDayBatch`, propose mode, FILE_SLOTS shared with
  the backfill), then its merge runs the batch merge and commits the window
  (the gates, the edit stats, the cursor, the notify;
  `src/forward/scope-source.ts`). The request's row is its run row: the
  scan stamps it on its snapshots and proposals, and it completes with the
  window's `files_processed` and log tail. No day row is written. A failed
  read, merge or gate (or a failed window read) is retried after 60 s, then
  120 s, as the same window (same end, same files: the cursor was held);
  after 3 attempts the request fails.
- **Run rows.** A backfill request's row is the scope's claim: it stays `running`
  for the scope's whole life in the execution, so nothing else (this
  process, another execution, `backfill-pending`) can claim the scope
  between two of its days. Every day gets its own `drive_sync_runs` row
  (requested by the system staff, at the request's `requested_at`, `day` set
  from creation), with `files_processed` and the day's log tail. The request
  completes when the queue is drained (its log ends with the days merged).
- **Claims.** Rows of both modes are claimed in batches
  (`claimPendingRequests`: SKIP LOCKED, oldest first, one per scope, never a
  scope that already has a running row of either mode, never a day row)
  while fewer than `MAX_OPEN_SCOPES` scopes are open. So a scope's forward
  window and its backfill never run at once: whichever was requested first
  runs, and the other waits for it. One `updateMany` heartbeats every held
  row every 5 min. Stale rows are still
  reclaimed after 15 min: a stale day row fails, a stale request goes back
  to pending. With nothing claimed and nothing running for
  `SCHED_IDLE_EXIT_MS` the execution exits.
- **One pending request per scope.** A unique index
  (`drive_sync_runs_one_pending_per_scope`, gcp-universal-backend#368)
  allows one pending request per scope and mode. Every path that queues a
  row treats a violation as "already queued": a hand-back cancels its own
  request and gives the queued one its place in line, the stale reclaim
  fails its row with a note, and the forward-all enqueue skips (as it does
  for a scope whose forward request is running), so running it twice queues
  nothing new.
- **Failures.** A day that fails before its merge wrote (a read, the merge
  or a gate) is retried after 60 s, then 120 s, as the same day on the same
  row (it was never drained). Once the merge has written, the row is marked
  merged before the drain: the first line of its `log_summary` is
  `[merged] <day> rows=<queue row ids>` (no schema change;
  `src/drive/day-runs.ts`). A failed drain is retried as the drain only,
  with its own retries, in the process from the plan it kept, or after a
  crash from the marker (`takeOverMergedDay`, also honoured by the CLI
  `runBackfill`). Only the scope's latest row for the date counts, and only
  its named queue rows still queued are drained: rows queued for that date
  later (a drive linked since) open as a normal day. A crash in the middle of a merge still
  merges the day again, as the one-day path does. A failed open (the DB,
  the structure) is retried the same way. After 3 attempts the rows fail
  and the scope stops; others carry on. The exit code is 1 when any scope
  failed (`exit-code.ts`).
- **Stopping.** On SIGTERM, or at exit, nothing new starts and the running
  tasks get up to 8 s. Each scope with nothing running is then handed back
  in one transaction: its request pending at its old place in line, its
  open day row failed, its queue intact. A scope whose task outlives that is
  never handed back under it: its request stays `running` and the stale
  reclaim hands it back once the process is gone. Either way a scope ends
  with exactly one pending request.
- **Limits.** File reads start only when their resources have room: the
  file slots (`FILE_SLOTS`), the paced APIs (a Sheets file doesn't start
  while another one is still waiting to get its call through a busy pacer),
  Drive's in-flight cap (`DRIVE_INFLIGHT_INITIAL`, adapted up to
  `DRIVE_INFLIGHT_MAX`, halved on a 429 at most once per 5 s), the download
  budget (`DOWNLOAD_INFLIGHT_BYTES`), and Google-native reads in flight
  (`NATIVE_READS_MAX`, default 16). Gemini (`GEMINI_CONCURRENCY_*`) serves
  merges first. DB writes hold one of `DB_CONNECTION_LIMIT` connections;
  the persist and drain transactions wait up to `PERSIST_TX_MAX_WAIT_MS`.
  `DRIVE_CALLS_PER_SEC` and `DRIVE_INFLIGHT_INITIAL` set the process's Drive
  limiter for every mode, so they also apply to other modes run with the
  same environment; only the scheduler adapts the in-flight cap.
- **Ideas.** An account's idea merges run under a per-account lock, the
  Gemini match included (match-then-create must be atomic across its
  offices), so one account's merges queue behind one another.

### Trial controls

Cloud Run passes only the mode, so the trial is set by env vars:

| Variable                     | Meaning                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `SCHED_SCOPE_FILTER`         | Comma-separated account_drive or account ids: only those scopes are claimed.     |
| `SCHED_MAX_DAYS`             | Stop a backfill scope after this many merged days (forward runs its window).     |
| `SCHED_STOP_AFTER_FULL_DAYS` | Stop a scope after this many merged days of at least `SCHED_FULL_DAY_MIN_FILES`. |
| `SCHED_FULL_DAY_MIN_FILES`   | What counts as a full day (default 100 files).                                   |
| `SCHED_IDLE_EXIT_MS`         | Exit after this long with nothing to do (default 60000).                         |

A scope stopped by a trial limit goes back to `pending` with its queue
intact; the next execution carries on from its next day. Its sparse days
before the full ones run along the way: the queue is oldest first.

**The Starbucks trial** (10 days of 100+ files, after the sparse days before
them):

```sh
SCHED_SCOPE_FILTER=<GLBL-Starbucks account_drive id> \
SCHED_STOP_AFTER_FULL_DAYS=10 SCHED_FULL_DAY_MIN_FILES=100 \
SCHED_IDLE_EXIT_MS=60000 \
node dist/src/main.js scheduler
```

The scope needs a pending `bootstrap` request (the Backfill button). For the
sparse phase alone, `SCHED_MAX_DAYS=10` instead. Tune `FILE_SLOTS`,
`GEMINI_CONCURRENCY_INITIAL`, `DRIVE_CALLS_PER_SEC`, `DRIVE_INFLIGHT_*`,
`DOWNLOAD_INFLIGHT_BYTES` and `DB_CONNECTION_LIMIT` between the phases.

### Reading the output

- `[sched.day] {json}`: one line per merged day (a forward window's day is
  its end date): files, `readMs`,
  `mergeMs`, `meanBusySlots`, waits and idle time per resource, and the
  read-ahead headroom while it merged. `[sched.gap]` follows when the
  scope's next day opens; `[sched.util]` samples use against capacity every
  minute. Fields, and a `jq` summary by size band:
  [scheduler-metrics.md](scheduler-metrics.md).
- `[limits.adapt]`: an adaptive limit (Gemini, Drive) moved.
- `[sched.run] {json}`: once, at exit: per scope its end (`done`,
  `trial-stopped`, `failed`, `not-on-queue`, `released` when handed back at
  the stop, or `running` when a task outlived the stop grace),
  days merged and failed, and days per hour; the totals; and the process's
  peak RSS (`peakRssMiB`).
- Each day's run row carries that day's own log tail and phase summary.

---

## File map

### `gub-drive-sync` (engine)

```
scripts/                        Dev probes, seeds, and operator utilities
                                only — the engine lives in src/backfill/.
  clear.ts                      Operator utility: complete per-account
                                nuke (delegates to clearAccountComplete),
                                single-campaign clear, or all-campaigns
                                wipe.
  nuke-before-v2.sql            One-time pre-migration data wipe.
  probe-*.ts                    Diagnostic probes (Activity API,
                                revisions, file history, permission
                                gating). Useful for investigation; not
                                wired into runtime.
  seed-status-proposal.ts       Seed one additional_update proposal +
                                reviewer magic link (prompt iteration).
  seed-new-entity-proposal.ts   Seed one new_entity proposal group +
                                reviewer magic link.
  setup-gcp.sh                  One-time GCP provisioning for the Cloud
                                Run Job. Idempotent.

src/backfill/                   The engine (split from the former
                                scripts/backfill.ts monolith). One scan =
                                one day of file CRUD.
  index.ts                      CLI entry + engine header docs.
                                Re-exports runBackfill.
  args.ts                       Args interface + parseArgs.
  run.ts                        runBackfill / runBackfillInner — per-scan
                                driver: structure resolve, file discovery,
                                day pick, cursor advance.
  days.ts                       Cursor + day-bucketing helpers.
  discovery.ts                  gatherFilesAuto / gatherFilesRecursive —
                                Drive file gathering.
  entity.ts                     loadEntity → EntityCtx (the account or
                                campaign under scan).
  structure-mode.ts             runStructureOnly (--structure-only mode).
  process-batch.ts              processBatch — per-file extract/interpret
                                workers, per-entity distill + synthesis +
                                persist.
  routing.ts                    Observation → bucket routing rules.
  persist.ts                    Distillation + persistTarget DB writes.
  batch-types.ts                Bucket/outcome shared types.
  output.ts                     log(), output-file + log-capture plumbing.
  timing.ts                     Phase-timing map + end-of-run summary.
  util.ts                       runWithConcurrency worker pool.

src/drive/
  client.ts                     Drive v3 API client. Includes:
                                - driveLimiter (4 req/s, promise-chained)
                                - downloadFileBuffer
                                - retry-on-403-rate-limit
                                Bot OAuth via buildBotOAuthClient.
  extract.ts                    extractText() — mime-dispatched content
                                extraction. predictExtractionSkip() —
                                metadata-only skip check extractText
                                runs first.
  interpret.ts                  Per-file LLM call. Uses preset
                                drive.file_extraction.v1.
  structure.ts                  gatherFolders, classifyFolders,
                                buildAttributor. FolderNode + EntityMap
                                types.
  status-synthesis.ts           Per-entity synthesis prompt assembly
                                (status_synthesis_v1), quad-output
                                parsing, at-a-glance rendering.
  backfill-queue.ts             Queue logic: the scheduler's claims (both
                                modes), hand-back and day rows, the stale
                                reclaim, forward-all's enqueue.
  day-runs.ts                   The merged marker on a day's run row.
  orchestrator.ts               Older sync orchestrator (Drive Sync v1
                                pre-Pattern-A days). Updates drive_last_run_at.
  traversal.ts                  gatherFilesAuto, traverseFolder. Used by
                                the bootstrap engine for file discovery.

src/ai/                         LLM client + preset service.
src/workspace/                  Bot OAuth credential management.
src/prisma.ts                   Prisma client singleton w/ connection_limit
                                =10 override.
src/config.ts                   Env-driven config. Includes
                                SYNTH_CONCURRENCY, GEMINI_MAX_INPUT_CHARS,
                                DRIVE_MAX_FILE_SIZE_BYTES.
src/main.ts                     Job entry point. Modes:
                                'poll' | 'run-full-sync' | 'continue' |
                                'cron' | 'notify' | 'sweep-expired' |
                                'backfill-pending' | 'scheduler' |
                                'merge-campaign-dupes' | 'clear-account' |
                                'extract-ideas' | 'derive-pieces'.
                                Dispatch in main().
src/heal/                       Drive-aware staff/account healing (older).

prisma/schema.prisma            Mirrored schema (drive_sync_runs +
                                accounts/campaigns fields).

.github/workflows/deploy.yml    Deploys the dev Cloud Run Job. Its FLAGS
                                are the runtime config: --memory=8Gi
                                --cpu=4. Heartbeat watcher in engine
                                relies on this headroom.

docs/
  drive-sync.md                 This file.
  drive-sync-operations.md      Runbook.
  status-markdown-plan.md       status_markdown content design (D-decisions).
```

### `gub-admin` (UI + operator API)

```
src/app/data-sources/google_drive/
  page.tsx                      Two tables:
                                  - Accounts (per-account row, Backfill button)
                                  - Recent sync runs (with mode badge)
  account-backfill-row.tsx      Per-account interactive row (inline edit
                                of drive_folder_id, Backfill click).
  request-row.tsx               Per-run row in the runs table (mode +
                                file count + cancel ✕).

src/app/api/data-sources/google_drive/
  backfill/route.ts             POST: write drive_sync_run with mode=bootstrap,
                                fire Cloud Run Job via Admin API.
  backfill/[id]/route.ts        DELETE: force-cancel a pending or
                                running run.

prisma/schema.prisma            Mirror (DriveSyncRun + account columns).
```

### `gcp-universal-backend` (GUB)

```
prisma/
  schema.prisma                 Source-of-truth schema.
  migrations/
    20260610000000_drive_sync_v2/         v2 architecture (DriveSyncRun)
    20260610100000_drive_bootstrap_cache/ Bootstrap cache columns
    [earlier drive-sync migrations]
```

GUB itself has no drive-sync runtime code; it's the schema owner.

---

## Configuration knobs

Environment variables consumed at runtime by gub-drive-sync. Defined in
`src/config.ts` with Zod validation.

| Var                                                     | Default            | Purpose                                                                                                                                                             |
| ------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                          | —                  | Postgres connection. `connection_limit=10` appended in prisma.ts.                                                                                                   |
| `GUB_BOT_OAUTH_CLIENT_ID` / `_SECRET`                   | —                  | Bot user OAuth client (web) for Drive API.                                                                                                                          |
| `GEMINI_API_KEY`                                        | —                  | Gemini API key.                                                                                                                                                     |
| `GEMINI_MAX_INPUT_CHARS`                                | 40000              | Per-file LLM input truncation cap.                                                                                                                                  |
| `DRIVE_MAX_FILE_SIZE_BYTES`                             | 314572800 (300MB)  | Binary download cap. Google-native bypasses.                                                                                                                        |
| `DOWNLOAD_INFLIGHT_BYTES`                               | 629145600 (600MiB) | Most bytes of binary downloads (fetch + parse) in flight at once; sized from file metadata.                                                                         |
| `DOWNLOAD_HEAVY_BYTES`                                  | 52428800 (50MiB)   | A file at or above this size, or of unknown size, runs alone. Must not exceed `DOWNLOAD_INFLIGHT_BYTES` (boot fails otherwise).                                     |
| `NATIVE_MAX_CHARS`                                      | 2000000            | Google-native Docs/Sheets/Slides have no byte size to check, so their walked text is capped instead: over it the file is skipped (`too_many_chars`), not truncated. |
| `SYNTH_CONCURRENCY`                                     | 8                  | Per-entity worker pool size for distill+synth.                                                                                                                      |
| `GCP_PROJECT_ID` / `GCP_REGION` / `DRIVE_SYNC_JOB_NAME` | —                  | Required for the v1 runner's `scheduleContinuation` (runner.ts).                                                                                                    |

Cloud Run Job resource limits (terraform / cloudbuild yaml):

| Setting          | Value        | Why                                                                                                                |
| ---------------- | ------------ | ------------------------------------------------------------------------------------------------------------------ |
| `--memory`       | 8Gi          | One scheduler process holds many open days at once (D54). The `[mem]` heap watcher logs every 30s for diagnostics. |
| `--cpu`          | 4            | Parsing (PDF, DOCX) runs in parallel across days; `CPU_PARSE_SLOTS` defaults to the CPU count.                     |
| `--task-timeout` | 86400s (24h) | Conservative cap; individual chunks aim for ~5-45 min.                                                             |
| `--parallelism`  | 1            | One execution per Job at a time. The scheduler runs many scopes in it; only one scheduler runs at a time.          |
| `--max-retries`  | 0            | Engine + queue handle retries via the `attempts` column. Job-level retry would double up.                          |

---

## Prompts

Three editable presets in the `prompt_presets` table:

| key                               | Used by                        | What it does                                                     |
| --------------------------------- | ------------------------------ | ---------------------------------------------------------------- |
| `drive.file_extraction.v1`        | Per-file LLM (`interpretFile`) | Extracts account + campaign observations from one file's content |
| `drive.distillation.v1`           | Per-entity distill             | Observation bucket → field_changes + notes                       |
| (inline in `status-synthesis.ts`) | Per-entity synth               | Quad-output: general + sensitive × context + transient           |

Editing prompts:

- File-extraction + distillation: managed via the `prompt_presets` table.
  gub-admin's Prompts page renders + edits these.
- Synthesis: hardcoded in `status-synthesis.ts`. Code change required.

Schema constants used by prompts:

- `ACCOUNT_WRITABLE_FIELDS`, `CAMPAIGN_WRITABLE_FIELDS` from
  `src/drive/schema.ts` — what fields a `field_change` is allowed to
  target.
- `validateProposedValue` — enum/format validation per field.
- `EMPTY_CAMPAIGN_STATE` — placeholder for new-candidate synthesis.

---

## What we don't do (and why)

### Historical content reconstruction

We do NOT attempt to fetch what a file looked like on some past date.
Google's Drive API doesn't expose historical revision content for
Workspace files (Docs/Sheets/Slides) at any scope or role we've tested.
For binary files, Drive auto-purges revisions after 30 days unless
`keep_forever` is set (which isn't supported for Workspace files at
all, and we don't enable for binaries).

The bootstrap model accepts current content stamped with the file's
`modifiedTime` and lets synthesis order observations chronologically.
Supersession works naturally; we never claim "X was true at T."

### Per-revision processing of edited files

Even when revisions exist, we don't iterate them. Synthesis sees each
file ONCE per chunk, with its current content. The cost of historical
fidelity isn't worth the LLM volume increase.

### Drive Activity API for bootstrap

Activity API is the right primitive for forward sync (efficient delta
detection). It's not right for bootstrap because:

- Files moved INTO the current drive from elsewhere don't have CREATE
  events visible in the current drive's activity log.
- The activity-only model would require reconstructing the file list
  from event history, which `files.list` returns directly with metadata.

So bootstrap uses `files.list`; forward sync uses Activity API.

### Pinning Workspace revisions for future fidelity

`keep_forever = true` is not supported on Workspace file revisions per
Google's API. Even if it were, Google's auto-merge consolidates micro-
edits over time. So we can't build a "preserve every edit going forward"
mechanism even if we wanted one.

---

## Related docs

- [`drive-sync-operations.md`](./drive-sync-operations.md) — runbook
- [`status-markdown-plan.md`](./status-markdown-plan.md) — status_markdown
  content design (D-decisions, transient rules, sensitive tier)
