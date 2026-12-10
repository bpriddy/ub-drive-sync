import { describe, expect, it } from 'vitest';
import { checkSynthesisOutput, editDistanceWithin, type QuadSections } from '../synthesis-checks';

const A = '1Og-B2qgdpvd08smFHf7T9wfeTJPinNlP';
const B = '1-PorSMOp4HKM5r8o56u7YjN1AeVjbXHI';
const C = '1Paowm6LVi2AXKmvGBmpqfbudH_dTGNY1';

const NONE = {
  generalContext: null,
  generalTransient: null,
  sensitiveContext: null,
  sensitiveTransient: null,
};

function out(generalContext: string, rest: Partial<QuadSections> = {}): QuadSections {
  return {
    generalContext,
    generalTransient: '',
    sensitiveContext: '',
    sensitiveTransient: '',
    ...rest,
  };
}

describe('editDistanceWithin', () => {
  it('counts substitutions, insertions and deletions', () => {
    expect(editDistanceWithin('abc', 'abc', 0)).toBe(true);
    expect(editDistanceWithin('abc', 'abd', 1)).toBe(true);
    expect(editDistanceWithin('abc', 'xbd', 1)).toBe(false);
    expect(editDistanceWithin('abc', 'ab', 1)).toBe(true);
    expect(editDistanceWithin('abc', 'abcde', 1)).toBe(false);
  });
});

describe('checkSynthesisOutput — citations', () => {
  it('leaves a bullet whose ids are all in the input as it is', () => {
    const line = `- Chevy's tagline is Together Let's Drive. [src: ${A}]`;
    const r = checkSynthesisOutput({
      prior: { ...NONE, generalContext: line },
      newBullets: [],
      output: out(line),
    });
    expect(r.output.generalContext).toBe(line);
    expect(r.report).toEqual({ repaired: [], dropped: [], unsourced: [], rewordedMerges: [] });
  });

  it('repairs an id one character off the one input id near it', () => {
    const garbled = A.replace('1Og', '10g');
    const r = checkSynthesisOutput({
      prior: NONE,
      newBullets: [{ text: 'Anomaly proposed Second Car Swap.', source_file_ids: [A] }],
      output: out(`- Anomaly proposed Second Car Swap. [src: ${garbled}]`),
    });
    expect(r.output.generalContext).toBe(`- Anomaly proposed Second Car Swap. [src: ${A}]`);
    expect(r.report.repaired).toEqual([{ from: garbled, to: A }]);
  });

  it('repairs a dropped leading character', () => {
    const r = checkSynthesisOutput({
      prior: NONE,
      newBullets: [{ text: 'x', source_file_ids: [C] }],
      output: out(`- GM Mastercard is issued by Goldman Sachs. [src: ${C.slice(1)}]`),
    });
    expect(r.output.generalContext).toBe(`- GM Mastercard is issued by Goldman Sachs. [src: ${C}]`);
  });

  it('drops an id that is near no input id, or near two', () => {
    const near1 = 'abcdefghijklmnopqrstuvwxyz0123456';
    const near2 = 'abcdefghijklmnopqrstuvwxyz0123457';
    const r = checkSynthesisOutput({
      prior: NONE,
      newBullets: [{ text: 'a', source_file_ids: [near1, near2, B] }],
      output: out(`- A fact. [src: abcdefghijklmnopqrstuvwxyz012345X, zzz, ${B}]`),
    });
    expect(r.output.generalContext).toBe(`- A fact. [src: ${B}]`);
    expect(r.report.dropped).toEqual(['abcdefghijklmnopqrstuvwxyz012345X', 'zzz']);
  });

  it('reports a bullet left with no source', () => {
    const r = checkSynthesisOutput({
      prior: NONE,
      newBullets: [],
      output: out('- A fact. [src: nothing-like-it]\n- Another fact.'),
    });
    expect(r.output.generalContext).toBe('- A fact.\n- Another fact.');
    expect(r.report.unsourced).toEqual(['- A fact.', '- Another fact.']);
  });

  it('joins several [src:] markers into one list, keeping [expires:] before it', () => {
    const r = checkSynthesisOutput({
      prior: NONE,
      newBullets: [{ text: 'a', source_file_ids: [A, B] }],
      output: out('', {
        generalTransient: `- Plan. [expires: 2025-03-31] [src: ${A}] [src: ${B}, ${A}]`,
      }),
    });
    expect(r.output.generalTransient).toBe(`- Plan. [expires: 2025-03-31] [src: ${A}, ${B}]`);
  });
});

describe('checkSynthesisOutput — additive merges (reported, never repaired)', () => {
  const prior = `- Chevy's tagline is Together Let's Drive. [src: ${A}]`;
  const newFact = {
    text: "The Silverado HD :30 script ends on Together Let's Drive.",
    source_file_ids: [B],
  };

  it('accepts a merge that keeps the prior text, ignoring case, quotes and the closing period', () => {
    const merged = `- chevy\u2019s tagline is Together Let's Drive, and it closes the Silverado HD :30 script. [src: ${A}, ${B}]`;
    const r = checkSynthesisOutput({
      prior: { ...NONE, generalContext: prior },
      newBullets: [newFact],
      output: out(merged),
    });
    expect(r.output.generalContext).toBe(merged);
    expect(r.report.rewordedMerges).toEqual([]);
  });

  it('reports a merge that reworded the prior bullet, and leaves the answer as it is', () => {
    const answer = `- Another bullet. [src: ${C}]\n- Chevy uses Together Let's Drive across its truck scripts. [src: ${A}, ${B}]`;
    const r = checkSynthesisOutput({
      prior: { ...NONE, generalContext: `- Another bullet. [src: ${C}]\n${prior}` },
      newBullets: [newFact],
      output: out(answer),
    });
    expect(r.output.generalContext).toBe(answer);
    expect(r.report.rewordedMerges).toEqual([
      {
        prior,
        merged: `- Chevy uses Together Let's Drive across its truck scripts. [src: ${A}, ${B}]`,
      },
    ]);
  });

  it('does not report supersession that keeps the prior sources', () => {
    const answer = `- Headlines were set in Chevy Sans Bold until 2025. [src: ${A}]\n- Headlines are set in Chevy Sans Black. [src: ${B}]`;
    const r = checkSynthesisOutput({
      prior: { ...NONE, generalContext: `- Headlines are set in Chevy Sans Bold. [src: ${A}]` },
      newBullets: [{ text: 'Headlines are set in Chevy Sans Black.', source_file_ids: [B] }],
      output: out(answer),
    });
    expect(r.output.generalContext).toBe(answer);
    expect(r.report.rewordedMerges).toEqual([]);
  });

  it('ignores a prior bullet that is still in the answer, even when another bullet cites its sources', () => {
    const fresh = `- A new fact from both files. [src: ${A}, ${B}]`;
    const r = checkSynthesisOutput({
      prior: { ...NONE, generalContext: prior },
      newBullets: [{ text: 'A new fact from both files.', source_file_ids: [A, B] }],
      output: out(`${prior}\n${fresh}`),
    });
    expect(r.report.rewordedMerges).toEqual([]);
  });

  it('ignores a prior bullet moved to the other section of its tier', () => {
    const r = checkSynthesisOutput({
      prior: { ...NONE, generalContext: prior },
      newBullets: [newFact],
      output: out(`- Unrelated. [src: ${A}, ${B}]`, { generalTransient: prior }),
    });
    expect(r.report.rewordedMerges).toEqual([]);
  });

  it('does not count sources that came from no new bullet as a merge (campaign merge has none)', () => {
    const r = checkSynthesisOutput({
      prior: {
        ...NONE,
        generalContext: `- Brief due July 15. [src: ${A}]\n- The brief is due on July 15. [src: ${B}]`,
      },
      newBullets: [],
      output: out(`- The brief is due July 15. [src: ${A}, ${B}]`),
    });
    expect(r.report.rewordedMerges).toEqual([]);
  });

  it('checks each tier on its own', () => {
    const r = checkSynthesisOutput({
      prior: { ...NONE, sensitiveContext: `- The ACD role is budgeted at $140K. [src: ${A}]` },
      newBullets: [{ text: 'x', source_file_ids: [B] }],
      output: out(`- Hiring an ACD. [src: ${A}, ${B}]`, {
        sensitiveContext: `- The ACD role is budgeted at $140K. [src: ${A}]`,
      }),
    });
    expect(r.report.rewordedMerges).toEqual([]);
  });
});
