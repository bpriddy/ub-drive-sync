/**
 * lifespan.ts — how long an account Context bullet stays in the write-up
 * (ub-drive-sync#149, experiment).
 *
 * The write-up is a briefing on the present; history is queried from the
 * campaign rows and the insight history. So every account Context bullet
 * carries a lifespan class, chosen by the model, and code works out when it
 * leaves:
 *
 *   [lasts: lasting]          never: people and roles, binding rules,
 *                             preferences, how the work is structured
 *   [lasts: 12m]              12 months after the last document that states
 *                             it as current (platforms, positioning, contract
 *                             scope, budgets)
 *   [lasts: 6m]               6 months after the same (briefs, priorities, KPIs)
 *   [lasts: history <date>]   finished work: until the later of Dec 31 of the
 *                             year it happened and 6 months after it
 *   [ends: YYYY-MM-DD]        optional cap from a period the bullet names
 *                             (a model year, a fiscal year, a contract term)
 *   [seen: YYYY-MM-DD]        code-stamped: the scan day of the newest
 *                             document behind a 12m / 6m bullet
 *
 * The class, not a date, is stored, so changing a window is one constant.
 * A partial date counts as the END of its period, so nothing leaves early.
 * Campaign and piece write-ups carry no classes: a campaign's whole story
 * belongs to its record.
 */

/** Months a renewed class lives after its last confirming document. */
export const RENEWED_MONTHS = { '12m': 12, '6m': 6 } as const;
/** Months finished work stays after it happened, when that runs past year-end. */
export const HISTORY_MONTHS = 6;

export type LifespanClass = 'lasting' | '12m' | '6m' | 'history';

export interface Lifespan {
  cls: LifespanClass | null;
  /** history only: the end of the period the work happened in. */
  happened: string | null;
  ends: string | null;
  seen: string | null;
}

const LASTS_RE = /\s*\[lasts:\s*([^\]]*)\]/;
const ENDS_RE = /\s*\[ends:\s*(\d{4}-\d{2}-\d{2})\s*\]/;
const SEEN_RE = /\s*\[seen:\s*(\d{4}-\d{2}-\d{2})\s*\]/;
const SRC_RE = /\s*\[src:[^\]]*\]/;

/** Every lifespan marker, for stripping a bullet down to its fact. */
export const LIFESPAN_MARKERS_RE = /\s*\[(?:lasts|ends|seen):[^\]]*\]/g;

export function parseLifespan(line: string): Lifespan {
  const lasts = line.match(LASTS_RE)?.[1]?.trim().toLowerCase() ?? '';
  const [word, date] = lasts.split(/\s+/, 2);
  const cls =
    word === 'lasting' || word === '12m' || word === '6m' || word === 'history' ? word : null;
  return {
    cls,
    happened: cls === 'history' && date ? endOfPeriod(date) : null,
    ends: line.match(ENDS_RE)?.[1] ?? null,
    seen: line.match(SEEN_RE)?.[1] ?? null,
  };
}

/**
 * The last day of the period a date names: "2024" → 2024-12-31,
 * "2024-Q1" → 2024-03-31, "2024-03" → 2024-03-31, a full date → itself.
 * Null for anything else.
 */
export function endOfPeriod(date: string): string | null {
  const d = date.trim().toUpperCase();
  let m = d.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return d;
  m = d.match(/^(\d{4})-Q([1-4])$/);
  if (m) return lastDayOfMonth(Number(m[1]), Number(m[2]) * 3);
  m = d.match(/^(\d{4})-(\d{2})$/);
  if (m) return lastDayOfMonth(Number(m[1]), Number(m[2]));
  m = d.match(/^(\d{4})$/);
  if (m) return `${m[1]}-12-31`;
  return null;
}

function lastDayOfMonth(year: number, month: number): string {
  const day = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** A YYYY-MM-DD date plus n months, clamped to the month's last day. */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const total = y * 12 + (m - 1) + months;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  const last = Number(lastDayOfMonth(year, month).slice(8));
  return `${year}-${String(month).padStart(2, '0')}-${String(Math.min(d, last)).padStart(2, '0')}`;
}

/**
 * The last day the bullet stays, or null when it never leaves (lasting, or no
 * class we can read: pruning is the wrong tool for a model slip).
 */
export function expiryOf(span: Lifespan): string | null {
  let until: string | null = null;
  if (span.cls === 'history' && span.happened) {
    const yearEnd = `${span.happened.slice(0, 4)}-12-31`;
    const window = addMonths(span.happened, HISTORY_MONTHS);
    until = yearEnd > window ? yearEnd : window;
  } else if ((span.cls === '12m' || span.cls === '6m') && span.seen) {
    until = addMonths(span.seen, RENEWED_MONTHS[span.cls]);
  }
  if (span.ends && (span.cls === '12m' || span.cls === '6m'))
    until = until && until < span.ends ? until : span.ends;
  return until;
}

export interface PruneResult {
  body: string | null;
  dropped: string[];
  unclassified: number;
}

/** Drop the Context bullets whose lifespan ended before the scan day. */
export function pruneExpiredContextBullets(body: string | null, scanDay: string): PruneResult {
  const result: PruneResult = { body: null, dropped: [], unclassified: 0 };
  if (!body) return result;
  const kept: string[] = [];
  for (const line of body.split('\n')) {
    if (line.trim().length === 0) continue;
    const span = parseLifespan(line);
    if (!span.cls && /^\s*-\s/.test(line)) result.unclassified++;
    const until = expiryOf(span);
    if (until && until < scanDay) result.dropped.push(line);
    else kept.push(line);
  }
  result.body = kept.length > 0 ? kept.join('\n') : null;
  return result;
}

/**
 * Stamp [seen:] on the renewed (12m / 6m) bullets of a merged Context body.
 * A bullet that cites one of today's documents was confirmed today; otherwise
 * it keeps the newest [seen:] of the prior bullets it shares a source with
 * (the model may have merged or rewritten them); a bullet with no such prior
 * is new today. Other classes carry no [seen:].
 */
export function stampSeen(args: {
  prior: string | null;
  output: string;
  todaysIds: ReadonlySet<string>;
  scanDay: string;
}): string {
  const seenById = new Map<string, string>();
  for (const line of (args.prior ?? '').split('\n')) {
    const seen = parseLifespan(line).seen;
    if (!seen) continue;
    for (const id of idsOf(line)) if ((seenById.get(id) ?? '') < seen) seenById.set(id, seen);
  }
  return args.output
    .split('\n')
    .map((line) => {
      const span = parseLifespan(line);
      const bare = line.replace(SEEN_RE, '');
      if (span.cls !== '12m' && span.cls !== '6m') return bare;
      const ids = idsOf(line);
      let seen: string | null = null;
      if (ids.some((id) => args.todaysIds.has(id))) seen = args.scanDay;
      else
        for (const id of ids) {
          const s = seenById.get(id);
          if (s && (!seen || s > seen)) seen = s;
        }
      return withMarker(bare, `[seen: ${seen ?? args.scanDay}]`);
    })
    .join('\n');
}

function idsOf(line: string): string[] {
  const m = line.match(/\[src:\s*([^\]]*)\]/);
  return (m?.[1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Put a marker just before the [src:] list, or at the end when there is none. */
function withMarker(line: string, marker: string): string {
  const src = line.match(SRC_RE);
  if (!src || src.index === undefined) return `${line.trimEnd()} ${marker}`;
  return `${line.slice(0, src.index).trimEnd()} ${marker}${line.slice(src.index)}`;
}
