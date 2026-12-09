/**
 * exit-code.ts — the process exit code for a mode that finished without
 * throwing (a throw is always 1, in main.ts).
 *
 * Cloud Run marks an execution FAILED on a non-zero exit (the job runs with
 * --max-retries=0, so nothing re-runs it). The queue-draining modes used to
 * exit 0 whatever the drain did, so a run that failed rows read SUCCEEDED.
 * Now they exit 1 when the drain ended with a row it could not land:
 * terminally failed, or re-queued and still pending at exit. A row that was
 * re-queued and then completed within the same execution is a recovery and
 * exits 0 — its retries stay visible as WARN lines and in `recovered`.
 *
 * backfill-pending (D54) reports two: the scheduler's and the forward
 * drain's, summed. The scheduler mode (D54) reports the same counts: `failed` is the scopes
 * whose day ran out of retries; a scope handed back to pending on a stop or
 * a trial limit keeps its place and is not a failure (requeuedAtExit 0).
 *
 * Config-free so the unit suite can import it (main.ts runs on import).
 */
export interface DrainCounts {
  failed: number;
  requeuedAtExit: number;
}

/** The drains a mode's outcome reports: one, two (backfill-pending), or none. */
function drainsOf(mode: string, outcome: Record<string, unknown>): Array<Partial<DrainCounts>> {
  const parts =
    mode === 'scheduler'
      ? [outcome]
      : mode === 'backfill-pending'
        ? [outcome['scheduler'], outcome['drain']]
        : mode === 'forward-all'
          ? [outcome['drain']]
          : [];
  return parts.filter((p): p is Partial<DrainCounts> => !!p && typeof p === 'object');
}

function drainOf(mode: string, outcome: Record<string, unknown>): DrainCounts | null {
  const drains = drainsOf(mode, outcome);
  if (drains.length === 0) return null;
  return {
    failed: drains.reduce((n, d) => n + (d.failed ?? 0), 0),
    requeuedAtExit: drains.reduce((n, d) => n + (d.requeuedAtExit ?? 0), 0),
  };
}

export function exitCodeFor(mode: string, outcome: Record<string, unknown>): 0 | 1 {
  const drain = drainOf(mode, outcome);
  if (!drain) return 0;
  return drain.failed > 0 || drain.requeuedAtExit > 0 ? 1 : 0;
}

/** The drain counts behind a non-zero exit, for the failure log line. */
export function drainCountsFor(mode: string, outcome: Record<string, unknown>): DrainCounts {
  const drain = drainOf(mode, outcome);
  return drain ?? { failed: 0, requeuedAtExit: 0 };
}
