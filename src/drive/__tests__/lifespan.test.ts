import { describe, expect, it } from 'vitest';
import {
  addMonths,
  endOfPeriod,
  expiryOf,
  parseLifespan,
  pruneExpiredContextBullets,
  stampSeen,
} from '../lifespan';

describe('endOfPeriod', () => {
  it('reads a partial date as the end of its period', () => {
    expect(endOfPeriod('2024')).toBe('2024-12-31');
    expect(endOfPeriod('2024-Q1')).toBe('2024-03-31');
    expect(endOfPeriod('2024-q4')).toBe('2024-12-31');
    expect(endOfPeriod('2024-02')).toBe('2024-02-29');
    expect(endOfPeriod('2024-03-14')).toBe('2024-03-14');
    expect(endOfPeriod('soon')).toBeNull();
  });
});

describe('addMonths', () => {
  it('clamps to the last day of a shorter month', () => {
    expect(addMonths('2024-08-31', 6)).toBe('2025-02-28');
    expect(addMonths('2024-11-15', 12)).toBe('2025-11-15');
  });
});

describe('expiryOf', () => {
  const at = (line: string) => expiryOf(parseLifespan(line));

  it('history stays until the later of year-end and six months after', () => {
    expect(at('- Ran X. [lasts: history 2024-03] [src: a]')).toBe('2024-12-31');
    expect(at('- Ran Y. [lasts: history 2024-11-10] [src: a]')).toBe('2025-05-10');
    // A year alone counts as its last day: Dec 31 + 6 months.
    expect(at('- Ran Z. [lasts: history 2024] [src: a]')).toBe('2025-06-30');
  });

  it('a renewed class runs from the last confirmation, capped by a named period', () => {
    expect(at('- Platform P. [lasts: 12m] [seen: 2025-01-14] [src: a]')).toBe('2026-01-14');
    expect(at('- Brief B. [lasts: 6m] [seen: 2025-01-14] [src: a]')).toBe('2025-07-14');
    expect(
      at('- 2025MY positioning. [lasts: 12m] [ends: 2025-12-31] [seen: 2025-06-01] [src: a]'),
    ).toBe('2025-12-31');
  });

  it('lasting bullets and bullets with no readable class never leave', () => {
    expect(at('- Sarah is the brand lead. [lasts: lasting] [src: a]')).toBeNull();
    expect(at('- No class here. [src: a]')).toBeNull();
    expect(at('- Undated history. [lasts: history] [src: a]')).toBeNull();
  });
});

describe('pruneExpiredContextBullets', () => {
  it('drops what has run out on the scan day and counts unclassified bullets', () => {
    const body = [
      '- Ran X. [lasts: history 2024-03] [src: a]',
      '- Platform P. [lasts: 12m] [seen: 2025-03-01] [src: b]',
      '- Sarah is the brand lead. [lasts: lasting] [src: c]',
      '- Old line. [src: d]',
    ].join('\n');
    const r = pruneExpiredContextBullets(body, '2025-02-01');
    expect(r.dropped).toEqual(['- Ran X. [lasts: history 2024-03] [src: a]']);
    expect(r.unclassified).toBe(1);
    expect(r.body?.split('\n')).toHaveLength(3);
    expect(pruneExpiredContextBullets(null, '2025-02-01').body).toBeNull();
  });
});

describe('stampSeen', () => {
  it('today for a bullet citing a document of the day, else the newest prior date it shares a source with', () => {
    const prior = [
      '- Platform P. [lasts: 12m] [seen: 2025-01-10] [src: a]',
      '- Platform Q. [lasts: 12m] [seen: 2025-02-20] [src: b]',
    ].join('\n');
    const output = [
      '- Platform P. [lasts: 12m] [src: a, t1]',
      '- Platform Q. [lasts: 12m] [seen: 2025-02-20] [src: b]',
      '- Merged R. [lasts: 6m] [src: a, b]',
      '- New S. [lasts: 12m] [src: z]',
      '- Sarah is the brand lead. [lasts: lasting] [seen: 2025-01-01] [src: c]',
    ].join('\n');
    const lines = stampSeen({
      prior,
      output,
      todaysIds: new Set(['t1']),
      scanDay: '2025-03-01',
    }).split('\n');
    expect(lines[0]).toBe('- Platform P. [lasts: 12m] [seen: 2025-03-01] [src: a, t1]');
    expect(lines[1]).toBe('- Platform Q. [lasts: 12m] [seen: 2025-02-20] [src: b]');
    expect(lines[2]).toBe('- Merged R. [lasts: 6m] [seen: 2025-02-20] [src: a, b]');
    expect(lines[3]).toBe('- New S. [lasts: 12m] [seen: 2025-03-01] [src: z]');
    expect(lines[4]).toBe('- Sarah is the brand lead. [lasts: lasting] [src: c]');
  });

  it('a historical mention keeps its seen date when it adds no document of the day', () => {
    const out = stampSeen({
      prior: '- Time to Fly. [lasts: 12m] [seen: 2023-01-05] [src: a]',
      output: '- Time to Fly. [lasts: 12m] [seen: 2023-01-05] [src: a]',
      todaysIds: new Set(['t9']),
      scanDay: '2025-02-14',
    });
    expect(out).toBe('- Time to Fly. [lasts: 12m] [seen: 2023-01-05] [src: a]');
  });
});
