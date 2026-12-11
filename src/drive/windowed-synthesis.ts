/**
 * windowed-synthesis.ts — status synthesis that no single call can push past
 * Gemini's limits, however long the write-up or busy the day (ub-drive-sync#133).
 *
 * One status synthesis call rewrites the whole write-up, so its answer grows
 * with the write-up and its thinking grows with the day's new bullets. Big
 * clients hit the 65,536-token output limit (thinking and answer share it).
 *
 * The new bullets go in batches. For each batch:
 *
 *   - The write-up fits one window: one call with the status synthesis
 *     prompt, exactly as before (a small entity sees no change).
 *   - Otherwise the write-up is cut into windows of about WINDOW_CHARS, at
 *     bullet boundaries, in section order. The windows exist only for the
 *     calls; nothing is added to the document. Each window gets one call, in
 *     order, with the bullets still in play. A bullet that relates to a bullet
 *     in the window (dedupe, supersession or additive merge) is applied there
 *     and breaks out; the rest move on. A final call adds the leftovers.
 *
 * Each window's answer is checked: a prior bullet must come back word for
 * word unless an applied bullet changed it. A window that applied nothing
 * must come back unchanged, or it is kept as it was; a prior bullet that a
 * window lost is put back. status_markdown stays one unstructured blob.
 */

import { parseQuadContextOutput, renderStatusSynthesisV1Prompt } from './status-synthesis';
import type { StatusSynthesisV1Inputs } from './status-synthesis';
import type { NewBullet, PriorSections, QuadSections } from './synthesis-checks';
import { sourceIdsOf } from './synthesis-checks';

/** About 8k tokens of write-up per window. */
export const WINDOW_CHARS = 32_000;
/** New bullets per batch, by count and by size. */
export const BATCH_MAX_BULLETS = 100;
export const BATCH_MAX_CHARS = 30_000;

export type SectionKey = keyof QuadSections;
const SECTION_KEYS: readonly SectionKey[] = [
  'generalContext',
  'generalTransient',
  'sensitiveContext',
  'sensitiveTransient',
];

export interface WindowedSynthesisArgs {
  /** Everything the prompt needs except the prior sections and new bullets. */
  base: Omit<
    StatusSynthesisV1Inputs,
    | 'currentContextBullets'
    | 'currentSensitiveBullets'
    | 'currentGeneralTransientBullets'
    | 'currentSensitiveTransientBullets'
    | 'approvedAdditionalUpdatesJson'
  >;
  prior: PriorSections;
  newBullets: ReadonlyArray<NewBullet & { sensitive?: boolean | null }>;
  /** One LLM call; `kind` names the call for its tag. */
  complete: (prompt: string, kind: 'full' | 'window') => Promise<string>;
  log?: (line: string) => void;
  /** Window size override, for comparisons and tests; WINDOW_CHARS otherwise. */
  windowChars?: number;
  /**
   * Show each window call the whole write-up, read-only, so a bullet goes to
   * the window holding its best match rather than the first related one.
   * The limit is on the answer, not the input: each call still answers one
   * window. Default true.
   */
  showWholeDoc?: boolean;
}

export interface WindowedSynthesisReport {
  calls: number;
  batches: number;
  /** Most windows any batch was cut into (0 when nothing was windowed). */
  maxWindows: number;
  /** Windows whose answer was unusable and were kept as they were. */
  windowsKept: number;
  /** Prior bullets a window lost and that were put back. */
  restored: number;
}

export async function synthesizeWindowed(
  args: WindowedSynthesisArgs,
): Promise<{ output: QuadSections; report: WindowedSynthesisReport }> {
  const report: WindowedSynthesisReport = {
    calls: 0,
    batches: 0,
    maxWindows: 0,
    windowsKept: 0,
    restored: 0,
  };
  let doc: Record<SectionKey, string[]> = {
    generalContext: bulletLines(args.prior.generalContext),
    generalTransient: bulletLines(args.prior.generalTransient),
    sensitiveContext: bulletLines(args.prior.sensitiveContext),
    sensitiveTransient: bulletLines(args.prior.sensitiveTransient),
  };

  const batches = batchesOf(args.newBullets);
  // No new bullets still makes one call: the prompt re-shapes the prior doc
  // (supersession of lapsed facts) and callers expect a synthesized answer.
  if (batches.length === 0) batches.push([]);
  for (const batch of batches) {
    report.batches++;
    if (docChars(doc) <= (args.windowChars ?? WINDOW_CHARS)) {
      const text = await args.complete(fullPrompt(args.base, doc, batch), 'full');
      report.calls++;
      doc = toSections(parseQuadContextOutput(text));
      continue;
    }
    doc = await windowPass(args, doc, batch, report);
  }
  const output = {} as QuadSections;
  for (const key of SECTION_KEYS) output[key] = doc[key].join('\n');
  return { output, report };
}

// ── One batch over a long write-up ──────────────────────────────────────────

interface WindowBullet {
  section: SectionKey;
  line: string;
}

async function windowPass(
  args: WindowedSynthesisArgs,
  doc: Record<SectionKey, string[]>,
  batch: ReadonlyArray<NewBullet & { sensitive?: boolean | null }>,
  report: WindowedSynthesisReport,
): Promise<Record<SectionKey, string[]>> {
  // A new bullet that restates a bullet word for word is rule A, done in
  // code: its sources join that bullet's, wherever the bullet sits.
  const remaining = foldRestatements(doc, batch);
  const windows = cutWindows(doc, args.windowChars);
  report.maxWindows = Math.max(report.maxWindows, windows.length);
  const pending = new Map(remaining.map((b, i) => [`n${i + 1}`, b]));
  const next: Record<SectionKey, string[]> = {
    generalContext: [],
    generalTransient: [],
    sensitiveContext: [],
    sensitiveTransient: [],
  };

  for (const [i, window] of windows.entries()) {
    if (pending.size === 0) {
      for (const b of window) next[b.section].push(b.line);
      continue;
    }
    const prompt = renderWindowPrompt(
      args.base,
      window,
      pending,
      i + 1,
      windows.length,
      args.showWholeDoc === false ? null : windows,
    );
    const text = await args.complete(prompt, 'window');
    report.calls++;
    const checked = checkWindow(window, text, new Set(pending.keys()));
    if (!checked) {
      report.windowsKept++;
      args.log?.(`      ⚠ window ${i + 1}/${windows.length}: answer unusable — kept as it was`);
      for (const b of window) next[b.section].push(b.line);
      continue;
    }
    if (checked.restored.length > 0) {
      report.restored += checked.restored.length;
      args.log?.(
        `      ⚠ window ${i + 1}/${windows.length}: ${checked.restored.length} bullet(s) lost and put back`,
      );
    }
    for (const key of SECTION_KEYS) next[key].push(...checked.sections[key]);
    for (const id of checked.applied) pending.delete(id);
  }

  if (pending.size > 0) {
    // Leftovers relate to nothing in the write-up: the status synthesis
    // prompt with no prior bullets sorts them into the four sections.
    const empty: Record<SectionKey, string[]> = {
      generalContext: [],
      generalTransient: [],
      sensitiveContext: [],
      sensitiveTransient: [],
    };
    const text = await args.complete(fullPrompt(args.base, empty, [...pending.values()]), 'full');
    report.calls++;
    const added = toSections(parseQuadContextOutput(text));
    for (const key of SECTION_KEYS) next[key].push(...added[key]);
  }
  return next;
}

/** Consecutive bullets, section by section, up to WINDOW_CHARS each. */
export function cutWindows(
  doc: Record<SectionKey, string[]>,
  windowChars = WINDOW_CHARS,
): WindowBullet[][] {
  const windows: WindowBullet[][] = [];
  let cur: WindowBullet[] = [];
  let chars = 0;
  for (const section of SECTION_KEYS) {
    for (const line of doc[section]) {
      if (cur.length > 0 && chars + line.length + 1 > windowChars) {
        windows.push(cur);
        cur = [];
        chars = 0;
      }
      cur.push({ section, line });
      chars += line.length + 1;
    }
  }
  if (cur.length > 0) windows.push(cur);
  return windows;
}

/**
 * The window's answer, checked against its prior bullets; null when it is
 * unusable (no delimiters, or changes with nothing applied).
 */
export function checkWindow(
  window: ReadonlyArray<WindowBullet>,
  text: string,
  pendingIds: ReadonlySet<string>,
): { sections: Record<SectionKey, string[]>; applied: string[]; restored: string[] } | null {
  const [body, appliedPart] = splitApplied(text);
  if (!/^\s*===\s*GENERAL_CONTEXT\s*===\s*$/m.test(body)) return null;
  const sections = toSections(parseQuadContextOutput(body));
  const applied = [
    ...new Set((appliedPart.match(/\bn\d+\b/g) ?? []).filter((id) => pendingIds.has(id))),
  ];

  const out = SECTION_KEYS.flatMap((k) => sections[k]);
  const outNorm = new Set(out.map(norm));
  if (applied.length === 0) {
    // Nothing applied: the window must come back as it went in.
    const same = out.length === window.length && window.every((b) => outNorm.has(norm(b.line)));
    return same ? { sections: windowSections(window), applied, restored: [] } : null;
  }

  // Something applied: every prior bullet is kept verbatim, extended (D),
  // or still carries all its sources (A adds ids; B keeps the list as it was).
  const restored: string[] = [];
  for (const b of window) {
    if (outNorm.has(norm(b.line))) continue;
    const fact = norm(factOf(b.line));
    const ids = sourceIdsOf(b.line);
    const kept = out.some((l) => {
      if (fact.length > 0 && norm(factOf(l)).startsWith(fact)) return true;
      const lids = sourceIdsOf(l);
      return ids.length > 0 && ids.every((id) => lids.includes(id));
    });
    if (!kept) {
      sections[b.section].push(b.line);
      restored.push(b.line);
    }
  }
  return { sections, applied, restored };
}

// ── Prompts ─────────────────────────────────────────────────────────────────

function fullPrompt(
  base: WindowedSynthesisArgs['base'],
  doc: Record<SectionKey, string[]>,
  batch: ReadonlyArray<NewBullet & { sensitive?: boolean | null }>,
): string {
  const body = (k: SectionKey) => (doc[k].length > 0 ? doc[k].join('\n') : null);
  return renderStatusSynthesisV1Prompt({
    ...base,
    currentContextBullets: body('generalContext'),
    currentGeneralTransientBullets: body('generalTransient'),
    currentSensitiveBullets: body('sensitiveContext'),
    currentSensitiveTransientBullets: body('sensitiveTransient'),
    approvedAdditionalUpdatesJson: JSON.stringify(batch, null, 2),
  });
}

const RULES_START = '# Sensitivity model';
const RULES_END = '# Hard rules';

/**
 * The status synthesis prompt's rules (sensitivity, durability, merge
 * operations), cut from the rendered prompt so the two never drift.
 */
function synthesisRules(base: WindowedSynthesisArgs['base']): string {
  const full = renderStatusSynthesisV1Prompt({
    ...base,
    currentContextBullets: null,
    currentSensitiveBullets: null,
    currentGeneralTransientBullets: null,
    currentSensitiveTransientBullets: null,
    approvedAdditionalUpdatesJson: '[]',
  });
  const start = full.indexOf(RULES_START);
  const end = full.indexOf(RULES_END);
  if (start < 0 || end < start) throw new Error('status synthesis prompt: rules not found');
  return full.slice(start, end).trim();
}

export function renderWindowPrompt(
  base: WindowedSynthesisArgs['base'],
  window: ReadonlyArray<WindowBullet>,
  pending: ReadonlyMap<string, NewBullet & { sensitive?: boolean | null }>,
  index: number,
  total: number,
  allWindows: ReadonlyArray<ReadonlyArray<WindowBullet>> | null = null,
): string {
  const sections = windowSections(window);
  const whole = allWindows
    ? `
THE WHOLE SNAPSHOT (read-only, for matching — every window, with this one marked):
${allWindows
  .map(
    (w, i) =>
      `--- window ${i + 1}${i + 1 === index ? ' (THIS WINDOW)' : ''} ---\n${w.map((b) => b.line).join('\n')}`,
  )
  .join('\n')}
`
    : '';
  const placement = allWindows
    ? `Each NEW BULLET has an "id". The whole snapshot is shown read-only below so you can find each new bullet's BEST match: the prior bullet that states the same fact, or failing that the one it most directly updates or adds to. Apply a new bullet here only when its best match is a bullet IN THIS WINDOW:
  - Best match here (rule A, B or D applies to it): apply that rule here, and list its id under APPLIED. A sensitive bullet applied here also gets its general derivative here, if one is useful.
  - Best match in another window, or no match anywhere: do NOT emit it and do NOT list it. It is handled there, or added at the end.`
    : `Each NEW BULLET has an "id". For each one, decide whether it is about the same subject as a PRIOR bullet IN THIS WINDOW:
  - It is (rule A, B or D applies to a bullet here): apply that rule here, and list its id under APPLIED. A sensitive bullet applied here also gets its general derivative here, if one is useful.
  - It is not: do NOT emit it and do NOT list it. It is handled later.`;
  const body = (k: SectionKey) =>
    sections[k].length > 0 ? sections[k].join('\n') : '(none in this window)';
  const bullets = [...pending.entries()].map(([id, b]) => ({ id, ...b }));
  return `You are updating ONE WINDOW of a ${base.entityType} status snapshot with new bullets. The snapshot is too long for one pass, so its bullets are split into consecutive windows and each window gets its own call, in order. You see window ${index} of ${total} only. Bullets you do not apply here are passed to the next windows, and a final step adds the ones no window took.

The snapshot has four bullet sections across TWO axes: SENSITIVITY (general or sensitive — two separate stored columns) and DURABILITY (durable "Context" or time-bound "Transient", with [expires: YYYY-MM-DD]).

${synthesisRules(base)}

# This window

${placement}
Rule C (append) never applies in a window.

# Hard rules

1. Output the four sections of THIS WINDOW, then the applied ids, with these exact delimiter lines:
     === GENERAL_CONTEXT ===
     === GENERAL_TRANSIENT ===
     === SENSITIVE_CONTEXT ===
     === SENSITIVE_TRANSIENT ===
     === APPLIED ===
   All five delimiters MUST appear, even when a section is empty. Under APPLIED, list the applied ids separated by commas (for example "n2, n7"), or nothing.
2. Every prior bullet of this window comes back, in its section and its order. A bullet no applied new bullet touches comes back EXACTLY as written, character for character, with its [expires:] and [src:] markers. Never drop, move, shorten or reword it. A bullet a rule changed (A adds sources, B rewrites it to past tense and adds the new bullet right after it, D appends a detail) stays in its place.
3. Preserve source citations. Every bullet ends with ONE citation list, "[src: <fileId>, <fileId>, ...]". A new bullet's ids come from its source_file_ids. Copy each id exactly as it appears in the inputs. Transient bullets carry BOTH "[expires: ...]" AND "[src: ...]".
4. Do NOT invent facts not present in the inputs. Do NOT consolidate bullets into a summary. Do NOT add headers, titles, commentary or code fences.
5. Do NOT restate the at-a-glance bullets. APPROVED FIELD CHANGES are reasoning context only.

# Inputs

ENTITY TYPE: ${base.entityType}
ENTITY NAME: ${base.entityName}
PARENT CONTEXT: ${base.parentContext ?? '(none)'}
SCAN DAY: ${base.scanDay}

AT A GLANCE (reference only — do NOT re-emit):
\`\`\`json
${base.atAGlanceJson}
\`\`\`

APPROVED FIELD CHANGES (for reasoning, not output):
\`\`\`json
${base.approvedFieldChangesJson}
\`\`\`

NEW BULLETS (still to place; each with an id and an optional sensitive flag — see rubric):
\`\`\`json
${JSON.stringify(bullets, null, 2)}
\`\`\`

${whole}
THIS WINDOW — PRIOR GENERAL CONTEXT:
${body('generalContext')}

THIS WINDOW — PRIOR GENERAL TRANSIENT:
${body('generalTransient')}

THIS WINDOW — PRIOR SENSITIVE CONTEXT:
${body('sensitiveContext')}

THIS WINDOW — PRIOR SENSITIVE TRANSIENT:
${body('sensitiveTransient')}

# Now output this window's four sections and the APPLIED ids, using the delimiters. Each bullet line "- <bullet text> [src: <fileId>, ...]" (transient bullets also carry [expires: YYYY-MM-DD]). No preamble, no trailing commentary.
`;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Fold word-for-word restatements into the bullet they restate (adding their
 * sources) and return the bullets left. Only an exact match, so nothing is
 * judged here.
 */
export function foldRestatements<T extends NewBullet>(
  doc: Record<SectionKey, string[]>,
  batch: ReadonlyArray<T>,
): T[] {
  const where = new Map<string, [SectionKey, number]>();
  for (const key of SECTION_KEYS)
    doc[key].forEach((line, i) => {
      const f = norm(factOf(line));
      if (f && !where.has(f)) where.set(f, [key, i]);
    });
  const left: T[] = [];
  for (const b of batch) {
    const at = where.get(norm(b.text.replace(/[.;]+$/, '')));
    if (!at) {
      left.push(b);
      continue;
    }
    const [key, i] = at;
    const line = doc[key][i]!;
    const ids = sourceIdsOf(line);
    const added = b.source_file_ids.filter((id) => !ids.includes(id));
    if (added.length > 0) {
      const all = [...ids, ...added].join(', ');
      doc[key][i] = /\[src:[^\]]*\]/.test(line)
        ? line.replace(/\[src:[^\]]*\]/, `[src: ${all}]`)
        : `${line} [src: ${all}]`;
    }
  }
  return left;
}

/** New bullets in batches of at most BATCH_MAX_BULLETS and about BATCH_MAX_CHARS. */
export function batchesOf<T extends NewBullet>(bullets: ReadonlyArray<T>): T[][] {
  const out: T[][] = [];
  let cur: T[] = [];
  let chars = 0;
  for (const b of bullets) {
    const size = b.text.length + 80 * b.source_file_ids.length;
    if (cur.length > 0 && (cur.length >= BATCH_MAX_BULLETS || chars + size > BATCH_MAX_CHARS)) {
      out.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(b);
    chars += size;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

function splitApplied(text: string): [string, string] {
  const m = text.match(/^\s*===\s*APPLIED\s*===\s*$/m);
  if (!m || m.index === undefined) return [text, ''];
  return [text.slice(0, m.index), text.slice(m.index + m[0].length)];
}

function windowSections(window: ReadonlyArray<WindowBullet>): Record<SectionKey, string[]> {
  const s: Record<SectionKey, string[]> = {
    generalContext: [],
    generalTransient: [],
    sensitiveContext: [],
    sensitiveTransient: [],
  };
  for (const b of window) s[b.section].push(b.line);
  return s;
}

function toSections(q: QuadSections): Record<SectionKey, string[]> {
  return {
    generalContext: bulletLines(q.generalContext),
    generalTransient: bulletLines(q.generalTransient),
    sensitiveContext: bulletLines(q.sensitiveContext),
    sensitiveTransient: bulletLines(q.sensitiveTransient),
  };
}

function bulletLines(body: string | null): string[] {
  return (body ?? '')
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => /^\s*-\s+\S/.test(l));
}

function docChars(doc: Record<SectionKey, string[]>): number {
  return SECTION_KEYS.reduce((n, k) => n + doc[k].reduce((m, l) => m + l.length + 1, 0), 0);
}

function factOf(line: string): string {
  return line
    .replace(/\s*\[src:[^\]]*\]/g, '')
    .replace(/\s*\[expires:\s*\d{4}-\d{2}-\d{2}\s*\]/g, '')
    .replace(/^\s*-\s+/, '')
    .trim()
    .replace(/[.;]+$/, '');
}

function norm(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’‛`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}
