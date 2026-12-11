import { describe, expect, it } from 'vitest';
import {
  BATCH_MAX_BULLETS,
  batchesOf,
  checkWindow,
  cutWindows,
  foldRestatements,
  synthesizeWindowed,
  WINDOW_CHARS,
} from '../windowed-synthesis';
import { distillBatches, DISTILL_BATCH_MAX_OBS } from '../../scan/distill-batches';

const BASE = {
  entityType: 'account' as const,
  entityName: 'Acme',
  parentContext: null,
  scanDay: '2025-01-10',
  atAGlanceJson: '{}',
  approvedFieldChangesJson: '[]',
};

const NONE = {
  generalContext: null,
  generalTransient: null,
  sensitiveContext: null,
  sensitiveTransient: null,
};

/** n bullets of about 200 characters, each citing its own file. */
function bullets(n: number, prefix = 'Fact'): string[] {
  return Array.from(
    { length: n },
    (_, i) => `- ${prefix} ${i} about Acme ${'x'.repeat(160)}. [src: f${prefix}${i}]`,
  );
}

const quad = (gc: string[], extra = '') =>
  `=== GENERAL_CONTEXT ===\n${gc.join('\n')}\n=== GENERAL_TRANSIENT ===\n=== SENSITIVE_CONTEXT ===\n=== SENSITIVE_TRANSIENT ===\n${extra}`;

/** The prior bullets a window prompt shows under PRIOR GENERAL CONTEXT. */
function windowLines(prompt: string): string[] {
  const m = prompt.match(/THIS WINDOW — PRIOR GENERAL CONTEXT:\n([\s\S]*?)\n\nTHIS WINDOW/);
  return (m?.[1] ?? '').split('\n').filter((l) => l.startsWith('- '));
}

describe('synthesizeWindowed', () => {
  it('a short write-up and a small day make one call with the full prompt', async () => {
    const calls: string[] = [];
    const { output, report } = await synthesizeWindowed({
      base: BASE,
      prior: { ...NONE, generalContext: '- Old fact. [src: a]' },
      newBullets: [{ text: 'New fact.', source_file_ids: ['b'] }],
      complete: async (prompt, kind) => {
        calls.push(kind);
        expect(prompt).toContain('PRIOR GENERAL CONTEXT');
        return quad(['- Old fact. [src: a]', '- New fact. [src: b]']);
      },
    });
    expect(calls).toEqual(['full']);
    expect(report.calls).toBe(1);
    expect(output.generalContext).toBe('- Old fact. [src: a]\n- New fact. [src: b]');
  });

  it('a long write-up goes window by window; a match breaks out, leftovers are appended', async () => {
    const prior = bullets(300);
    expect(prior.join('\n').length).toBeGreaterThan(WINDOW_CHARS);
    const kinds: string[] = [];
    const seenPending: string[][] = [];
    const { output, report } = await synthesizeWindowed({
      base: BASE,
      prior: { ...NONE, generalContext: prior.join('\n') },
      newBullets: [
        { text: 'Fact 0 also ran in Canada.', source_file_ids: ['g1'] },
        { text: 'Something unrelated.', source_file_ids: ['g2'] },
      ],
      complete: async (prompt, kind) => {
        kinds.push(kind);
        if (kind === 'full') {
          expect(prompt).toContain('(null — first creation');
          return quad(['- Something unrelated. [src: g2]']);
        }
        seenPending.push([...prompt.matchAll(/"id": "(n\d+)"/g)].map((m) => m[1]!));
        const lines = windowLines(prompt);
        if (lines[0]?.startsWith('- Fact 0 ')) {
          // Rule D on the first bullet: prior text kept, detail appended.
          const merged = lines[0].replace(
            ' [src: fFact0]',
            ' It also ran in Canada. [src: fFact0, g1]',
          );
          return quad([merged, ...lines.slice(1)], '=== APPLIED ===\nn1');
        }
        return quad(lines, '=== APPLIED ===\n');
      },
    });
    expect(report.maxWindows).toBeGreaterThan(1);
    expect(kinds[0]).toBe('window');
    expect(kinds.at(-1)).toBe('full');
    // n1 broke out in window 1; later windows only saw n2.
    expect(seenPending[0]).toEqual(['n1', 'n2']);
    expect(seenPending.slice(1).every((p) => p.join() === 'n2')).toBe(true);
    const lines = output.generalContext.split('\n');
    expect(lines).toHaveLength(301);
    expect(lines[0]).toContain('It also ran in Canada. [src: fFact0, g1]');
    expect(lines.slice(1, 300)).toEqual(prior.slice(1));
    expect(lines[300]).toBe('- Something unrelated. [src: g2]');
  });

  it('new bullets go in batches; each batch sees the write-up the last one left', async () => {
    const many = Array.from({ length: BATCH_MAX_BULLETS + 5 }, (_, i) => ({
      text: `Note ${i}.`,
      source_file_ids: [`s${i}`],
    }));
    let doc: string[] = [];
    const { output, report } = await synthesizeWindowed({
      base: BASE,
      prior: NONE,
      newBullets: many,
      complete: async (prompt) => {
        const batch = JSON.parse(
          prompt.match(/NEW APPROVED BULLETS[^\n]*\n```json\n([\s\S]*?)\n```/)![1]!,
        ) as Array<{ text: string; source_file_ids: string[] }>;
        for (const line of doc) expect(prompt).toContain(line);
        doc = [...doc, ...batch.map((b) => `- ${b.text} [src: ${b.source_file_ids[0]}]`)];
        return quad(doc);
      },
    });
    expect(report.batches).toBe(2);
    expect(output.generalContext.split('\n')).toHaveLength(BATCH_MAX_BULLETS + 5);
  });
});

describe('checkWindow', () => {
  const window = [
    { section: 'generalContext' as const, line: '- A is true. [src: a]' },
    { section: 'generalContext' as const, line: '- B is true. [src: b]' },
  ];
  const pending = new Set(['n1']);

  it('keeps a window that comes back unchanged with nothing applied', () => {
    const r = checkWindow(
      window,
      quad(
        window.map((w) => w.line),
        '=== APPLIED ===\n',
      ),
      pending,
    );
    expect(r?.applied).toEqual([]);
    expect(r?.sections.generalContext).toEqual(window.map((w) => w.line));
  });

  it('rejects a window that changed bullets without applying anything', () => {
    expect(
      checkWindow(
        window,
        quad(['- A is true. [src: a]', '- B is sort of true. [src: c]'], '=== APPLIED ==='),
        pending,
      ),
    ).toBeNull();
  });

  it('rejects an answer with no delimiters', () => {
    expect(checkWindow(window, 'Sorry, I cannot.', pending)).toBeNull();
  });

  it('accepts supersession (sources kept) and puts back a lost bullet', () => {
    const r = checkWindow(
      window,
      quad(
        ['- A was true until March. [src: a]', '- A is no longer true. [src: n]'],
        '=== APPLIED ===\nn1, n9',
      ),
      pending,
    );
    expect(r?.applied).toEqual(['n1']);
    expect(r?.restored).toEqual(['- B is true. [src: b]']);
    expect(r?.sections.generalContext.at(-1)).toBe('- B is true. [src: b]');
  });
});

describe('foldRestatements', () => {
  it('folds a word-for-word restatement into its bullet and leaves the rest', () => {
    const doc = {
      generalContext: ['- Acme runs on Tuesdays. [src: a]'],
      generalTransient: [],
      sensitiveContext: [],
      sensitiveTransient: [],
    };
    const left = foldRestatements(doc, [
      { text: 'acme runs on  Tuesdays', source_file_ids: ['b'] },
      { text: 'Acme also runs on Fridays.', source_file_ids: ['c'] },
    ]);
    expect(doc.generalContext).toEqual(['- Acme runs on Tuesdays. [src: a, b]']);
    expect(left.map((b) => b.text)).toEqual(['Acme also runs on Fridays.']);
  });
});

describe('the window prompt', () => {
  it('shows the whole write-up read-only, marks this window, and asks for the best match', async () => {
    const prompts: string[] = [];
    await synthesizeWindowed({
      base: BASE,
      prior: { ...NONE, generalContext: bullets(300).join('\n') },
      newBullets: [{ text: 'Unrelated.', source_file_ids: ['z'] }],
      complete: async (prompt, kind) => {
        prompts.push(prompt);
        return kind === 'full'
          ? quad(['- Unrelated. [src: z]'])
          : quad(windowLines(prompt), '=== APPLIED ===');
      },
    });
    const first = prompts[0]!;
    expect(first).toContain('THE WHOLE SNAPSHOT (read-only');
    expect(first).toContain('--- window 1 (THIS WINDOW) ---');
    expect(first).toContain('--- window 2 ---');
    expect(first).toContain('BEST match');
    expect(first).toContain('# Sensitivity model');
    expect(first).not.toContain('# Hard rules\n\n1. Output ALL FOUR');
  });
});

describe('cutting and batching', () => {
  it('cuts windows at bullet boundaries, in section order', () => {
    const doc = {
      generalContext: bullets(200, 'G'),
      generalTransient: [],
      sensitiveContext: bullets(10, 'S'),
      sensitiveTransient: [],
    };
    const windows = cutWindows(doc);
    expect(windows.length).toBeGreaterThan(1);
    const flat = windows.flat();
    expect(flat.map((b) => b.line)).toEqual([...doc.generalContext, ...doc.sensitiveContext]);
    for (const w of windows)
      expect(w.reduce((n, b) => n + b.line.length + 1, 0)).toBeLessThanOrEqual(WINDOW_CHARS);
  });

  it('batches new bullets by count', () => {
    const b = Array.from({ length: 250 }, (_, i) => ({ text: `t${i}`, source_file_ids: ['x'] }));
    expect(batchesOf(b).map((x) => x.length)).toEqual([100, 100, 50]);
  });

  it('batches distill observations, and an empty bucket is still one call', () => {
    expect(distillBatches([])).toEqual([[]]);
    const obs = Array.from({ length: DISTILL_BATCH_MAX_OBS + 1 }, (_, i) => ({ i }));
    expect(distillBatches(obs).map((x) => x.length)).toEqual([DISTILL_BATCH_MAX_OBS, 1]);
  });
});
