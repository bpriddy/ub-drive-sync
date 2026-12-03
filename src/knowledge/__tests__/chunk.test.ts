/** Passages keep paragraphs whole, split at sections and pages, and say where they start. */
import { describe, expect, it } from 'vitest';
import { MAX, TARGET, chunkText } from '../chunk';

describe('chunkText', () => {
  it('joins short paragraphs into one passage', () => {
    expect(chunkText('One.\n\nTwo.\n\n\nThree.')).toEqual([
      { ord: 0, locator: null, text: 'One.\n\nTwo.\n\nThree.' },
    ]);
  });

  it('starts a passage at each heading, located by it', () => {
    const out = chunkText('## Slide 1\n\nWelcome.\n\n## Slide 2\n\nBenefits start on day one.');
    expect(out.map((p) => [p.ord, p.locator])).toEqual([
      [0, 'Slide 1'],
      [1, 'Slide 2'],
    ]);
    expect(out[1]!.text).toContain('Benefits start on day one.');
  });

  it('locates PDF passages by page when the text has page breaks', () => {
    const out = chunkText('Page one text.\fPage two text.');
    expect(out.map((p) => p.locator)).toEqual(['p. 1', 'p. 2']);
  });

  it('keeps passages near the target and splits a long paragraph at sentence ends', () => {
    const sentence = 'Employees accrue paid time off each month. ';
    const long = sentence.repeat(Math.ceil((MAX * 2) / sentence.length));
    const out = chunkText(`${long}\n\n${'Short paragraph. '.repeat(10)}`);
    expect(out.length).toBeGreaterThan(2);
    for (const p of out) expect(p.text.length).toBeLessThanOrEqual(MAX + TARGET);
    for (const p of out.slice(0, -1)) expect(p.text.endsWith('.')).toBe(true);
    expect(out.map((p) => p.ord)).toEqual(out.map((_, i) => i));
  });

  it('gives nothing for empty text', () => {
    expect(chunkText('  \n\n \f ')).toEqual([]);
  });
});
