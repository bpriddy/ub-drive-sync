/**
 * window-gate.ts — the quality gate for windowed status synthesis (#133).
 *
 * Runs status synthesis both ways — one call (the old path) and windowed —
 * on real write-ups, and reports what each kept, placed and duplicated.
 *
 * Input: a JSON array of { kind, name, office, md, smd } (stored
 * status_markdown / status_sensitive_markdown). For each case the last
 * HOLD_OUT general bullets become the day's new bullets, plus PROBES earlier
 * bullets restated word for word under a new source id (a correct merge
 * folds each into its existing bullet, rule A). Nothing is written anywhere.
 *
 *   tsx scripts/window-gate.ts <cases.json> <out-dir> [name=windowChars ...]
 *
 * windowChars forces windows on a case that would fit one (for a like-for-like
 * comparison); 0 keeps the default.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultLlm, DEFAULT_GEMINI_MODEL } from '../src/ai';
import {
  extractContextSection,
  extractTransientSection,
  parseQuadContextOutput,
  renderStatusSynthesisV1Prompt,
  STATUS_SYNTHESIS_V1_VERSION,
} from '../src/drive/status-synthesis';
import { sourceIdsOf, type QuadSections } from '../src/drive/synthesis-checks';
import { synthesizeWindowed } from '../src/drive/windowed-synthesis';

const HOLD_OUT = 15;
const PROBES = 8;

interface Case {
  kind: string;
  name: string;
  office: string | null;
  md: string | null;
  smd: string | null;
}

const bulletsOf = (body: string | null) =>
  (body ?? '').split('\n').filter((l) => /^\s*-\s+\S/.test(l));
const factOf = (l: string) =>
  l
    .replace(/\s*\[src:[^\]]*\]/g, '')
    .replace(/\s*\[expires:[^\]]*\]/g, '')
    .replace(/^\s*-\s+/, '')
    .trim();
const norm = (t: string) =>
  t
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;]+$/, '');

async function main(): Promise<void> {
  const [casesPath, outDir, ...overrides] = process.argv.slice(2);
  if (!casesPath || !outDir) throw new Error('usage: window-gate.ts <cases.json> <out-dir>');
  const windowFor = new Map(
    overrides.map((o) => {
      const i = o.lastIndexOf('=');
      return [o.slice(0, i), Number(o.slice(i + 1))] as const;
    }),
  );
  const cases = JSON.parse(readFileSync(casesPath, 'utf8')) as Case[];
  mkdirSync(outDir, { recursive: true });

  const results = await Promise.all(
    cases.map(async (c) => {
      const gc = bulletsOf(extractContextSection(c.md ?? ''));
      const prior = {
        generalContext: gc.slice(0, -HOLD_OUT).join('\n') || null,
        generalTransient: extractTransientSection(c.md ?? ''),
        sensitiveContext: extractContextSection(c.smd ?? ''),
        sensitiveTransient: extractTransientSection(c.smd ?? ''),
      };
      const heldOut = gc.slice(-HOLD_OUT).map((l) => ({
        text: factOf(l),
        source_file_ids: sourceIdsOf(l),
      }));
      const step = Math.max(1, Math.floor((gc.length - HOLD_OUT) / PROBES));
      const probes = Array.from({ length: PROBES }, (_, i) => gc[i * step]!)
        .filter(Boolean)
        .map((l, i) => ({
          text: `As restated in another document: ${factOf(l)}`,
          source_file_ids: [`gateDup${i}`],
        }));
      const newBullets = [...heldOut, ...probes];
      const base = {
        entityType: (c.kind === 'campaign' ? 'campaign' : 'account') as 'campaign' | 'account',
        entityName: c.name,
        parentContext: null,
        scanDay: '2026-12-11',
        atAGlanceJson: '{}',
        approvedFieldChangesJson: '[]',
      };
      const label = `${c.name}${c.office ? ` (${c.office})` : ''}`;
      const slug = label.replace(/[^A-Za-z0-9]+/g, '-').toLowerCase();
      const complete = async (prompt: string, kind: 'full' | 'window') =>
        (
          await defaultLlm.complete({
            model: DEFAULT_GEMINI_MODEL,
            temperature: 0.2,
            prompt,
            tag: `backfill.${STATUS_SYNTHESIS_V1_VERSION}${kind === 'window' ? '.window' : ''}`,
          })
        ).text;

      const runs: Record<string, unknown> = {};
      const single = async () => {
        const t0 = Date.now();
        const text = await complete(
          renderStatusSynthesisV1Prompt({
            ...base,
            currentContextBullets: prior.generalContext,
            currentGeneralTransientBullets: prior.generalTransient,
            currentSensitiveBullets: prior.sensitiveContext,
            currentSensitiveTransientBullets: prior.sensitiveTransient,
            approvedAdditionalUpdatesJson: JSON.stringify(newBullets, null, 2),
          }),
          'full',
        );
        return { output: parseQuadContextOutput(text), calls: 1, ms: Date.now() - t0 };
      };
      const windowed = async () => {
        const t0 = Date.now();
        const w = windowFor.get(c.name) || undefined;
        const { output, report } = await synthesizeWindowed({
          base,
          prior,
          newBullets,
          complete,
          ...(w ? { windowChars: w } : {}),
          showWholeDoc: process.env.SHOW_WHOLE !== '0',
          log: (l) => console.log(`[${label}] ${l.trim()}`),
        });
        return { output, calls: report.calls, ms: Date.now() - t0, report };
      };
      const modes = (process.env.GATE_MODES ?? 'single,windowed').split(',');
      for (const [mode, fn] of [
        ['single', single],
        ['windowed', windowed],
      ] as const) {
        if (!modes.includes(mode)) continue;
        try {
          const r = await fn();
          runs[mode] = score(prior, heldOut, r.output, { calls: r.calls, ms: r.ms });
          writeFileSync(join(outDir, `${slug}.${mode}.md`), render(r.output));
        } catch (err) {
          runs[mode] = { error: (err as Error).message.slice(0, 200) };
        }
      }
      writeFileSync(
        join(outDir, `${slug}.prior.md`),
        render({
          generalContext: prior.generalContext ?? '',
          generalTransient: prior.generalTransient ?? '',
          sensitiveContext: prior.sensitiveContext ?? '',
          sensitiveTransient: prior.sensitiveTransient ?? '',
        }),
      );
      return { case: label, priorChars: (c.md ?? '').length + (c.smd ?? '').length, runs };
    }),
  );
  writeFileSync(join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
}

function score(
  prior: Record<string, string | null>,
  heldOut: Array<{ text: string; source_file_ids: string[] }>,
  out: QuadSections,
  extra: { calls: number; ms: number },
) {
  const priorLines = Object.values(prior).flatMap(bulletsOf);
  const outLines = Object.values(out).flatMap(bulletsOf);
  const outNorm = new Set(outLines.map((l) => l.trim()));
  let verbatim = 0;
  let extended = 0;
  let lost = 0;
  for (const p of priorLines) {
    if (outNorm.has(p.trim())) verbatim++;
    else if (outLines.some((l) => norm(factOf(l)).startsWith(norm(factOf(p))))) extended++;
    else {
      const ids = sourceIdsOf(p);
      if (ids.length > 0 && outLines.some((l) => ids.every((id) => sourceIdsOf(l).includes(id))))
        extended++;
      else lost++;
    }
  }
  const placed = heldOut.filter((h) =>
    outLines.some((l) => h.source_file_ids.every((id) => sourceIdsOf(l).includes(id))),
  ).length;
  // A probe restates a prior bullet: folded in (its id added to that bullet)
  // is right; a bullet of its own is a duplicate.
  const probeLines = outLines.filter((l) => sourceIdsOf(l).some((id) => id.startsWith('gateDup')));
  const probesAsOwnBullet = probeLines.filter((l) =>
    sourceIdsOf(l).every((id) => id.startsWith('gateDup')),
  ).length;
  const facts = outLines.map((l) => norm(factOf(l)));
  const exactDuplicates = facts.length - new Set(facts).size;
  return {
    ...extra,
    priorBullets: priorLines.length,
    priorVerbatim: verbatim,
    priorExtendedOrRewritten: extended,
    priorLost: lost,
    heldOutPlaced: `${placed}/${heldOut.length}`,
    probesFolded: probeLines.length - probesAsOwnBullet,
    probesAsOwnBullet,
    exactDuplicates,
    outBullets: outLines.length,
    outChars: outLines.join('\n').length,
  };
}

function render(q: QuadSections): string {
  return `## Context\n${q.generalContext}\n\n## Transient\n${q.generalTransient}\n\n## Sensitive context\n${q.sensitiveContext}\n\n## Sensitive transient\n${q.sensitiveTransient}\n`;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
