import { describe, expect, it } from 'vitest';
import { withTaskContext } from '../context';
import { SchedMetrics } from '../metrics';
import type { DayHandle, ResourceName } from '../types';

// Every expected number below is worked out by hand from the timeline in the
// test: integrals are (capacity − use) or busy slots × the segment's length.

function setup(utilEveryMs?: number) {
  const clock = { t: 0 };
  const caps: Partial<Record<ResourceName, number>> = { fileSlot: 4, gemini: 2 };
  const lines: string[] = [];
  const m = new SchedMetrics({
    now: () => clock.t,
    capacity: (r) => caps[r] ?? Infinity,
    emit: (l) => lines.push(l),
    utilEveryMs,
  });
  // Scheduler events carry their own t; keep the clock in step for the limits.
  const at = (t: number) => {
    clock.t = t;
    return t;
  };
  const parsed = (prefix: string) =>
    lines
      .filter((l) => l.startsWith(`[${prefix}] `))
      .map((l) => JSON.parse(l.slice(prefix.length + 3)));
  return { m, clock, caps, lines, at, parsed };
}

function day(scope: string, date: string, files: number): DayHandle {
  return {
    scope,
    date,
    runId: `run-${scope}-${date}`,
    files: Array.from({ length: files }, () => ({ gates: [], bytes: null, llm: false })),
    readFile: async () => {},
    merge: async () => {},
  };
}

const inTask = (scope: string, d: string, fn: () => void) =>
  withTaskContext({ priority: 'file', scope, day: d }, async () => fn());

describe('SchedMetrics', () => {
  it('measures one day: reads, slots, merge, waits, idle, headroom and the gap', async () => {
    const { m, at, parsed } = setup();
    const d1 = day('a:global', '2025-01-01', 3);
    m.dayOpened(d1, at(0));
    m.fileStarted(d1, 0, at(0));
    m.fileStarted(d1, 1, at(0));
    m.fileDone(d1, 0, at(10));
    m.fileStarted(d1, 2, at(10));
    m.fileDone(d1, 1, at(20));
    m.fileDone(d1, 2, at(30));
    m.readsDone(d1, at(30));
    m.mergeStarted(d1, at(30));
    at(40);
    await withTaskContext({ priority: 'merge', scope: 'a:global', day: '2025-01-01' }, async () =>
      m.acquired('gemini', 5, 1, 'merge'),
    );
    at(60);
    m.released('gemini', 1);
    m.mergeDone(d1, true, at(70));

    const r = m.dayReport('a:global', '2025-01-01');
    expect(r).toEqual({
      scope: 'a:global',
      date: '2025-01-01',
      files: 3,
      readMs: 30,
      // 2 slots × 10 + 2 × 10 + 1 × 10
      meanBusySlots: 50 / 30,
      mergeMs: 40,
      gapToNextDayMs: -1,
      waitMsByResource: { gemini: 5 },
      // 4 free slots × 40 ms of merge
      headroomSlotMsDuringMerge: 160,
      idleMsByResource: {
        // (4−2)×10 + (4−2)×10 + (4−1)×10 + 4×40
        fileSlot: 230,
        // 2×40 + 1×20 + 2×10
        gemini: 120,
      },
    });
    const [line] = parsed('sched.day');
    expect(line).toEqual({ ...r, slotCapMsDuringMerge: 4 * 40, ok: true });

    // The gap is known once the scope's next day opens.
    m.dayOpened(day('a:global', '2025-01-02', 0), at(100));
    expect(m.dayReport('a:global', '2025-01-01').gapToNextDayMs).toBe(30);
    expect(parsed('sched.gap')).toEqual([
      { scope: 'a:global', date: '2025-01-01', gapToNextDayMs: 30 },
    ]);
  });

  it('keeps two overlapping scopes apart, sharing the process-wide slots', async () => {
    const { m, at, clock, parsed } = setup(1);
    const a = day('a:global', '2025-01-01', 1);
    const b = day('b:nyc', '2025-03-01', 2);
    m.dayOpened(a, at(0));
    m.fileStarted(a, 0, at(0));
    m.dayOpened(b, at(0));
    m.fileStarted(b, 0, at(0));
    m.fileStarted(b, 1, at(0));
    m.fileDone(a, 0, at(10));
    m.readsDone(a, at(10));
    m.mergeStarted(a, at(10));

    at(20);
    await inTask('a:global', '2025-01-01', () => m.acquired('drive', 7, 1));
    await inTask('b:nyc', '2025-03-01', () => m.acquired('drive', 3, 1));
    m.acquired('drive', 11, 1); // outside any task
    await inTask('a:global', '2024-12-31', () => m.acquired('drive', 13, 1)); // day not open

    m.fileDone(b, 0, at(30));
    m.mergeDone(a, true, at(40));
    m.fileDone(b, 1, at(50));
    m.readsDone(b, at(50));
    m.mergeStarted(b, at(50));
    m.mergeDone(b, true, at(60));

    const ra = m.dayReport('a:global', '2025-01-01');
    expect(ra.readMs).toBe(10);
    expect(ra.meanBusySlots).toBe(1);
    // B holds 2 slots for 20 ms of A's merge, then 1 slot for 10 ms.
    expect(ra.headroomSlotMsDuringMerge).toBe((4 - 2) * 20 + (4 - 1) * 10);
    expect(ra.idleMsByResource.fileSlot).toBe(1 * 10 + 2 * 20 + 3 * 10);
    expect(ra.waitMsByResource).toEqual({ drive: 7 });

    const rb = m.dayReport('b:nyc', '2025-03-01');
    expect(rb.readMs).toBe(50);
    expect(rb.meanBusySlots).toBe((2 * 30 + 1 * 20) / 50);
    expect(rb.mergeMs).toBe(10);
    expect(rb.headroomSlotMsDuringMerge).toBe(4 * 10);
    expect(rb.idleMsByResource.fileSlot).toBe(1 * 10 + 2 * 20 + 3 * 20 + 4 * 10);
    expect(rb.waitMsByResource).toEqual({ drive: 3 });
    // Drive is unbounded here, so it has no idle time.
    expect(rb.idleMsByResource.drive).toBeUndefined();

    // Waits no open day can claim stay process-wide, in the util line.
    m.tick();
    const [util] = parsed('sched.util');
    expect(util.waitMsUnattributed).toEqual({ drive: 24 });
    expect(util.waitMsTotal).toEqual({ drive: 34 });
    expect(util.resources.drive).toEqual({ used: 4, cap: null });

    clock.t = 3_600_000;
    expect(m.scopeRate('a:global')).toEqual({ daysPerHour: 1, days: 1 });
    expect(m.scopeRate('nobody')).toEqual({ daysPerHour: 0, days: 0 });
  });

  it('integrates with the capacity in force on each side of a change', () => {
    const { m, at, caps, parsed } = setup();
    const d = day('a:global', '2025-01-01', 1);
    m.dayOpened(d, at(0));
    m.fileStarted(d, 0, at(0));
    at(10);
    caps.fileSlot = 8;
    m.capacityChanged('fileSlot', 8, 'success-run');
    m.fileDone(d, 0, at(20));
    m.readsDone(d, at(20));
    m.mergeStarted(d, at(20));
    at(40);
    caps.fileSlot = 2;
    m.capacityChanged('fileSlot', 2, 'rate-limited');
    m.mergeDone(d, true, at(50));

    const r = m.dayReport('a:global', '2025-01-01');
    expect(r.idleMsByResource.fileSlot).toBe((4 - 1) * 10 + (8 - 1) * 10 + 8 * 20 + 2 * 10);
    expect(r.headroomSlotMsDuringMerge).toBe(8 * 20 + 2 * 10);
    expect(parsed('sched.day')[0].slotCapMsDuringMerge).toBe(8 * 20 + 2 * 10);
  });

  it('measures a day with no files', () => {
    const { m, at, parsed } = setup();
    const d = day('a:global', '2006-05-01', 0);
    m.dayOpened(d, at(0));
    m.readsDone(d, at(0));
    m.mergeStarted(d, at(0));
    m.mergeDone(d, true, at(25));
    expect(parsed('sched.day')[0]).toMatchObject({
      files: 0,
      readMs: 0,
      meanBusySlots: 0,
      mergeMs: 25,
      waitMsByResource: {},
      headroomSlotMsDuringMerge: 4 * 25,
      idleMsByResource: { fileSlot: 4 * 25, gemini: 2 * 25 },
      ok: true,
    });
  });

  it('logs a failed merge without counting it, and drops a day that never merged', () => {
    const { m, at, parsed, clock } = setup();
    const d = day('a:global', '2025-01-01', 1);
    m.dayOpened(d, at(0));
    m.fileStarted(d, 0, at(0));
    m.fileDone(d, 0, at(5));
    // Retried without a mergeDone: the first attempt is forgotten.
    m.dayOpened(d, at(100));
    m.readsDone(d, at(100));
    m.mergeStarted(d, at(100));
    m.mergeDone(d, false, at(110));
    expect(parsed('sched.day')).toHaveLength(1);
    expect(parsed('sched.day')[0]).toMatchObject({ readMs: 0, mergeMs: 10, ok: false });
    clock.t = 3_600_000;
    expect(m.scopeRate('a:global').days).toBe(0);
    expect(() => m.dayReport('a:global', '1999-01-01')).toThrow();
  });

  it('reports an open day up to now, and samples use against capacity', async () => {
    const { m, at } = setup();
    const d = day('a:global', '2025-01-01', 2);
    m.dayOpened(d, at(0));
    m.fileStarted(d, 0, at(0));
    await inTask('a:global', '2025-01-01', () => m.acquired('gemini', 0, 1));
    at(30);
    expect(m.dayReport('a:global', '2025-01-01')).toMatchObject({
      readMs: 30,
      meanBusySlots: 1,
      mergeMs: 0,
      idleMsByResource: { fileSlot: 3 * 30, gemini: 1 * 30 },
      waitMsByResource: {},
    });
    expect(m.sample().fileSlot).toEqual({ used: 1, cap: 4 });
    expect(m.sample().gemini).toEqual({ used: 1, cap: 2 });
  });

  it('emits [sched.util] only once utilEveryMs has passed', () => {
    const { m, clock, parsed } = setup(1000);
    clock.t = 999;
    m.tick();
    expect(parsed('sched.util')).toHaveLength(0);
    clock.t = 1000;
    m.tick();
    clock.t = 1500;
    m.tick();
    const lines = parsed('sched.util');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      t: 1000,
      openDays: 0,
      resources: { fileSlot: { used: 0, cap: 4 } },
    });
  });
});
