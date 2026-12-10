/* eslint-disable */
// ╔════════════════════════════════════════════════════════════════════════════╗
// ║   ⚠⚠⚠   MIRRORED FILE — KEEP IN LOCKSTEP   ⚠⚠⚠                            ║
// ║                                                                            ║
// ║   This file is a DUPLICATE of                                              ║
// ║     gcp-universal-backend/src/modules/integrations/google-drive/           ║
// ║       drive.synthesis-checks.ts                                            ║
// ║                                                                            ║
// ║   Same rule as status-synthesis.ts: edit BOTH copies in the same change.  ║
// ╚════════════════════════════════════════════════════════════════════════════╝
/* eslint-enable */

/**
 * synthesis-checks.ts — code checks on a status synthesis answer, run after
 * parseQuadContextOutput and before the four sections are assembled
 * (ub-drive-sync#143).
 *
 *   1. Citations. The model retypes every Drive id it carries forward, and
 *      over hundreds of rewrites a few drift by a character or two ("1Og…"
 *      became "10g…"); once wrong, the id is copied forward. Every [src:] id
 *      is checked against the ids in the input. A near miss with exactly one
 *      input id within 2 edits is repaired to it; any other unknown id is
 *      dropped. Each bullet ends with one "[src: a, b]" list.
 *
 *   2. Additive merges (D25 rule D). A merge keeps the prior bullet's text
 *      exactly and appends a detail. A prior bullet that is gone from the
 *      answer, while a bullet citing its sources plus more does not contain
 *      its text, was rewritten, not merged: the prior bullet is put back as it
 *      was, and when the rewritten bullet kept no prior text at all, it is
 *      replaced by the new facts it drew on, as their own bullets.
 *
 * Supersession (rule B) keeps a prior bullet's sources unchanged while it
 * rewrites the text to past tense, so it never looks like a merge here.
 */

export interface QuadSections {
  generalContext: string;
  generalTransient: string;
  sensitiveContext: string;
  sensitiveTransient: string;
}

/** The prior bodies the prompt was given (null when a section was empty). */
export interface PriorSections {
  generalContext: string | null;
  generalTransient: string | null;
  sensitiveContext: string | null;
  sensitiveTransient: string | null;
}

export interface NewBullet {
  text: string;
  source_file_ids: string[];
}

export interface SynthesisCheckReport {
  /** Ids repaired to the one input id within 2 edits. */
  repaired: Array<{ from: string; to: string }>;
  /** Ids matching no input id, dropped from their bullet. */
  dropped: string[];
  /** Bullets left with no source after the citation check. */
  unsourced: string[];
  /** Prior bullets put back because a merge rewrote them. */
  mergesRestored: number;
}

const SRC_RE = /\s*\[src:\s*([^\]]*)\]/g;
const EXPIRES_RE = /\[expires:\s*\d{4}-\d{2}-\d{2}\s*\]/;
const MAX_REPAIR_DISTANCE = 2;

const SECTION_KEYS = [
  'generalContext',
  'generalTransient',
  'sensitiveContext',
  'sensitiveTransient',
] as const;
type SectionKey = (typeof SECTION_KEYS)[number];

const TIERS: ReadonlyArray<ReadonlyArray<SectionKey>> = [
  ['generalContext', 'generalTransient'],
  ['sensitiveContext', 'sensitiveTransient'],
];

export function checkSynthesisOutput(args: {
  prior: PriorSections;
  newBullets: ReadonlyArray<NewBullet>;
  output: QuadSections;
}): { output: QuadSections; report: SynthesisCheckReport } {
  const report: SynthesisCheckReport = {
    repaired: [],
    dropped: [],
    unsourced: [],
    mergesRestored: 0,
  };

  const knownIds = new Set<string>();
  for (const key of SECTION_KEYS) {
    for (const line of bulletLines(args.prior[key])) {
      for (const id of sourceIdsOf(line)) knownIds.add(id);
    }
  }
  for (const b of args.newBullets) for (const id of b.source_file_ids) knownIds.add(id);

  const sections = {} as Record<SectionKey, string[]>;
  for (const key of SECTION_KEYS) {
    sections[key] = splitLines(args.output[key]).map((line) =>
      isBullet(line) ? fixCitations(line, knownIds, report) : line,
    );
  }

  for (const tier of TIERS) {
    const priorLines = tier.flatMap((key) => bulletLines(args.prior[key]));
    for (const key of tier) {
      sections[key] = restoreRewrittenMerges(
        sections,
        tier,
        key,
        priorLines,
        args.newBullets,
        report,
      );
    }
  }

  const output = {} as QuadSections;
  for (const key of SECTION_KEYS) output[key] = sections[key].join('\n');
  return { output, report };
}

// ── Citations ───────────────────────────────────────────────────────────────

function fixCitations(
  line: string,
  knownIds: ReadonlySet<string>,
  report: SynthesisCheckReport,
): string {
  const markers = [...line.matchAll(SRC_RE)];
  if (markers.length === 0) {
    report.unsourced.push(line);
    return line;
  }
  const raw = markers.flatMap((m) => splitIds(m[1] ?? ''));
  const ids: string[] = [];
  for (const id of raw) {
    let fixed: string | null = id;
    if (!knownIds.has(id)) {
      fixed = nearestKnownId(id, knownIds);
      if (fixed) report.repaired.push({ from: id, to: fixed });
      else report.dropped.push(id);
    }
    if (fixed && !ids.includes(fixed)) ids.push(fixed);
  }
  const unchanged =
    markers.length === 1 && ids.length === raw.length && ids.every((id, i) => id === raw[i]);
  if (unchanged) return line;
  const body = line.replace(SRC_RE, '').trimEnd();
  if (ids.length === 0) {
    report.unsourced.push(body);
    return body;
  }
  return `${body} [src: ${ids.join(', ')}]`;
}

/** The single input id within MAX_REPAIR_DISTANCE edits, or null (none, or several). */
function nearestKnownId(id: string, knownIds: ReadonlySet<string>): string | null {
  let match: string | null = null;
  for (const known of knownIds) {
    if (Math.abs(known.length - id.length) > MAX_REPAIR_DISTANCE) continue;
    if (editDistanceWithin(id, known, MAX_REPAIR_DISTANCE)) {
      if (match !== null) return null;
      match = known;
    }
  }
  return match;
}

/** Levenshtein distance(a, b) <= max, banded so a miss exits early. */
export function editDistanceWithin(a: string, b: string, max: number): boolean {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
      cur.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return false;
    prev = cur;
  }
  return prev[b.length]! <= max;
}

// ── Additive merges ─────────────────────────────────────────────────────────

function restoreRewrittenMerges(
  sections: Record<SectionKey, string[]>,
  tier: ReadonlyArray<SectionKey>,
  key: SectionKey,
  priorLines: ReadonlyArray<string>,
  newBullets: ReadonlyArray<NewBullet>,
  report: SynthesisCheckReport,
): string[] {
  const tierLines = new Set(tier.flatMap((k) => sections[k]).map((l) => l.trim()));
  const missing = priorLines.filter((p) => !tierLines.has(p.trim()) && sourceIdsOf(p).length > 0);
  if (missing.length === 0) return sections[key];

  const out: string[] = [];
  const restored = new Set<string>();
  for (const line of sections[key]) {
    if (!isBullet(line)) {
      out.push(line);
      continue;
    }
    const ids = sourceIdsOf(line);
    const merged = missing.filter((p) => !restored.has(p) && isStrictSubset(sourceIdsOf(p), ids));
    if (merged.length === 0) {
      out.push(line);
      continue;
    }
    const body = factOf(line);
    const kept = merged.filter((p) => keepsText(body, factOf(p)));
    const rewritten = merged.filter((p) => !kept.includes(p));
    if (rewritten.length === 0) {
      out.push(line);
      continue;
    }
    for (const p of rewritten) {
      out.push(p.trim());
      restored.add(p);
      report.mergesRestored++;
    }
    if (kept.length > 0) {
      out.push(line);
      continue;
    }
    // Nothing of a prior bullet survived in it: replace it with the new
    // facts it drew on, as their own bullets.
    const expires = line.match(EXPIRES_RE)?.[0];
    for (const b of newBullets) {
      if (!b.source_file_ids.some((id) => ids.includes(id))) continue;
      const fact = b.text.trim();
      if (out.some((l) => factOf(l).includes(fact))) continue;
      out.push(`- ${fact}${expires ? ` ${expires}` : ''} [src: ${b.source_file_ids.join(', ')}]`);
    }
  }
  return out;
}

/**
 * Whether a merged bullet's text keeps a prior bullet's text. Whitespace runs
 * count as one space, and the prior's closing period may give way to the
 * appended detail ("… is X." → "… is X, and Y.").
 */
function keepsText(merged: string, prior: string): boolean {
  const squash = (s: string): string => s.replace(/\s+/g, ' ').trim();
  return squash(merged).includes(squash(prior).replace(/[.;]+$/, ''));
}

function isStrictSubset(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
  return a.length > 0 && a.length < b.length && a.every((id) => b.includes(id));
}

// ── Bullet parsing ──────────────────────────────────────────────────────────

function splitLines(body: string | null): string[] {
  return body ? body.split(/\r?\n/) : [];
}

function isBullet(line: string): boolean {
  return /^\s*-\s+\S/.test(line);
}

function bulletLines(body: string | null): string[] {
  return splitLines(body).filter(isBullet);
}

function splitIds(list: string): string[] {
  return list
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function sourceIdsOf(line: string): string[] {
  return [...line.matchAll(SRC_RE)].flatMap((m) => splitIds(m[1] ?? ''));
}

/** The bullet's text without its "- ", [src:] and [expires:] markers. */
function factOf(line: string): string {
  return line
    .replace(SRC_RE, '')
    .replace(EXPIRES_RE, '')
    .replace(/^\s*-\s+/, '')
    .trim();
}
