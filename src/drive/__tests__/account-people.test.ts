import { describe, expect, it } from 'vitest';
import {
  effectiveOf,
  parsePeopleResponse,
  planPeopleWrites,
  renderPeoplePrompt,
  type PersonRow,
} from '../account-people';

const LISA: PersonRow = {
  id: 'p1',
  name: 'Lisa Wong',
  email: 'lisa.wong@zalando.de',
  title: 'Head of Integrated Proposition Marketing',
  status: 'current',
  isPrimaryContact: false,
  sourceFileIds: ['f0'],
  lastSeenOn: '2025-01-10',
  effective: { title: '2025-01-10' },
};

describe('parsePeopleResponse', () => {
  const known = { knownIds: new Set(['p1']), sourceIds: new Set(['f1', 'f2']) };

  it('keeps entries with a name and a source of the day, and drops agency staff', () => {
    const out = parsePeopleResponse(
      JSON.stringify({
        people: [
          { name: 'Sara Spannar', title: 'VP Brand', source_file_ids: ['f1'], confidence: 0.9 },
          { name: 'No Source', title: 'CMO', source_file_ids: ['zz'], confidence: 0.9 },
          { name: 'Agency Person', email: 'a@anomaly.com', source_file_ids: ['f1'], confidence: 1 },
          {
            name: 'Lisa Wong',
            existing_id: 'p1',
            title: 'VP Marketing',
            source_file_ids: ['f2'],
            confidence: 2,
          },
          { name: 'Ghost', existing_id: 'nope', source_file_ids: ['f2'], confidence: 0.5 },
        ],
      }),
      known,
    );
    expect(out.map((p) => p.name)).toEqual(['Sara Spannar', 'Lisa Wong', 'Ghost']);
    expect(out[1]!.existingId).toBe('p1');
    expect(out[1]!.confidence).toBe(1);
    expect(out[2]!.existingId).toBeNull();
  });
});

describe('effectiveOf', () => {
  it('uses the end of a stated period, else the scan day', () => {
    expect(effectiveOf('2024', '2025-02-01')).toEqual({ on: '2024-12-31', precision: 'year' });
    expect(effectiveOf('2024-Q2', '2025-02-01')).toEqual({
      on: '2024-06-30',
      precision: 'quarter',
    });
    expect(effectiveOf('2024-03', '2025-02-01')).toEqual({ on: '2024-03-31', precision: 'month' });
    expect(effectiveOf(null, '2025-02-01')).toEqual({ on: '2025-02-01', precision: 'day' });
    expect(effectiveOf('recently', '2025-02-01')).toEqual({ on: '2025-02-01', precision: 'day' });
  });
});

describe('planPeopleWrites', () => {
  const change = (over: Partial<Parameters<typeof planPeopleWrites>[1][number]>) => ({
    existingId: null,
    name: 'Lisa Wong',
    email: null,
    title: null,
    status: null,
    isPrimaryContact: null,
    effective: null,
    sourceFileIds: ['f1'],
    confidence: 0.8,
    ...over,
  });

  it('a new person gets a row and a change row per starting value', () => {
    const [plan] = planPeopleWrites(
      [],
      [change({ name: 'Sara Spannar', title: 'VP Brand' })],
      '2025-02-01',
    );
    expect(plan!.id).toBeNull();
    expect(plan!.row).toMatchObject({ name: 'Sara Spannar', title: 'VP Brand', status: 'current' });
    expect(plan!.changes.map((c) => [c.property, c.valueText])).toEqual([
      ['name', 'Sara Spannar'],
      ['title', 'VP Brand'],
    ]);
  });

  it('a known person matched by exact name: a new title is a change, a restated one adds sources only', () => {
    const [moved] = planPeopleWrites([LISA], [change({ title: 'VP Marketing' })], '2025-02-01');
    expect(moved!.id).toBe('p1');
    expect(moved!.row.title).toBe('VP Marketing');
    expect(moved!.changes).toEqual([
      expect.objectContaining({
        property: 'title',
        previousValueText: 'Head of Integrated Proposition Marketing',
        valueText: 'VP Marketing',
      }),
    ]);
    const [same] = planPeopleWrites(
      [LISA],
      [change({ title: 'Head of Integrated Proposition Marketing' })],
      '2025-02-01',
    );
    expect(same!.changes).toEqual([]);
    expect(same!.row.sourceFileIds).toEqual(['f0', 'f1']);
    expect(same!.row.lastSeenOn).toBe('2025-02-01');
  });

  it('an older change is logged but never overwrites a newer current state', () => {
    const [plan] = planPeopleWrites(
      [LISA],
      [change({ title: 'Senior Manager', effective: '2023' })],
      '2025-02-01',
    );
    expect(plan!.changes[0]).toMatchObject({
      valueText: 'Senior Manager',
      effectiveOn: '2023-12-31',
    });
    expect(plan!.row.title).toBe('Head of Integrated Proposition Marketing');
  });

  it('a first name alone does not match a known person', () => {
    const plans = planPeopleWrites([LISA], [change({ name: 'Lisa', title: 'CMO' })], '2025-02-01');
    expect(plans).toHaveLength(1);
    expect(plans[0]!.id).toBeNull();
    expect(plans[0]!.row.name).toBe('Lisa');
  });

  it('a person who left becomes former', () => {
    const [plan] = planPeopleWrites([LISA], [change({ status: 'former' })], '2025-02-01');
    expect(plan!.row.status).toBe('former');
  });
});

describe('renderPeoplePrompt', () => {
  it('lists the known people and the day', () => {
    const p = renderPeoplePrompt({
      accountName: 'Zalando',
      scanDay: '2025-02-01',
      people: [LISA],
      observations: [{ text: 'Sara Spannar is VP Brand at Zalando.', sourceFileId: 'f1' }],
    });
    expect(p).toContain('"id": "p1"');
    expect(p).toContain('DIRECT ATTRIBUTION ONLY');
    expect(p).toContain('2025-02-01');
  });
});
