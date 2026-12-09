/**
 * The reserving probe: a started file holds its gates, bytes and native-read
 * slot until its first call through each gate gets through (gates) or its
 * read settles (the rest), and every release fires onChange.
 */
import { describe, expect, it, vi } from 'vitest';
import { ReservingProbe, type GatePacer } from '../probe';
import type { FileProfile, PacedApi } from '../types';

class FakePacer implements GatePacer {
  delay = 0;
  private readonly fns = new Set<() => void>();
  delayUntilNextMs(): number {
    return this.delay;
  }
  onStart(fn: () => void): () => void {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
  /** A call's start slot comes up, in the caller's async context. */
  start(): void {
    for (const fn of this.fns) fn();
  }
}

function setup(o: { nativeReadsMax?: number; capacityBytes?: number; heavyBytes?: number } = {}) {
  const pacers = {
    drive: new FakePacer(),
    docs: new FakePacer(),
    slides: new FakePacer(),
    sheets: new FakePacer(),
  } satisfies Record<PacedApi, FakePacer>;
  const endFns = new Set<() => void>();
  const drive = {
    inFlight: 0,
    maxCallsInFlight: 4,
    onCallEnd: (fn: () => void) => {
      endFns.add(fn);
      return () => endFns.delete(fn);
    },
  };
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const probe = new ReservingProbe({
    pacers,
    drive,
    bytes: { capacityBytes: o.capacityBytes ?? 100, heavyBytes: o.heavyBytes ?? 50 },
    nativeReadsMax: o.nativeReadsMax ?? 16,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
  });
  const changed = vi.fn();
  probe.onChange(changed);
  return { probe, pacers, drive, endFns, timers, changed };
}

const SHEET: FileProfile = { gates: ['sheets'], bytes: null, llm: true };
const PDF = (bytes: number | null): FileProfile => ({ gates: ['drive'], bytes, llm: true });

/** A deferred read the test settles. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe('ReservingProbe: paced gates', () => {
  it('two Sheets files do not both start inside one pacer interval', async () => {
    const { probe, pacers, changed, timers } = setup();
    pacers.sheets.delay = 1100; // a call just went through: the next waits 1.1 s
    expect(probe.canStart(SHEET)).toBe(true);
    const a = deferred();
    let reachedPacer!: () => void;
    const atPacer = new Promise<void>((r) => (reachedPacer = r));
    const readA = probe.begin(SHEET).run(async () => {
      await atPacer; // A's read reaches the pacer…
      pacers.sheets.start(); // …and its call gets through
      await a.promise;
    });

    // A has not got its call through and the pacer is busy: B waits.
    expect(probe.canStart(SHEET)).toBe(false);
    // The probe wakes the scheduler when the pacer's wait runs out.
    expect(timers.map((t) => t.ms)).toEqual([1100]);
    // Other gates are not held up.
    expect(probe.canStart({ gates: ['docs'], bytes: null, llm: true })).toBe(true);

    changed.mockClear();
    reachedPacer();
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    // A's call is through: B may start now and queue one interval behind it.
    expect(probe.canStart(SHEET)).toBe(true);
    a.resolve();
    await readA;
  });

  it('a started file whose call has not gone does not block a free pacer', () => {
    const { probe } = setup();
    void probe.begin(SHEET).run(() => new Promise(() => undefined));
    expect(probe.canStart(SHEET)).toBe(true); // delay 0: the pacer has room now
  });

  it('a call from outside the file (a merge) does not count as the file getting through', async () => {
    const { probe, pacers } = setup();
    pacers.sheets.delay = 500;
    void probe.begin(SHEET).run(() => new Promise(() => undefined));
    pacers.sheets.start(); // no reservation in this async context
    expect(probe.snapshot().outstanding.sheets).toBe(1);
    expect(probe.canStart(SHEET)).toBe(false);
  });

  it('Drive: refused while a start is outstanding and the in-flight cap is full', async () => {
    const { probe, drive, endFns, changed } = setup();
    void probe.begin(PDF(1)).run(() => new Promise(() => undefined));
    drive.inFlight = 4;
    expect(probe.canStart(PDF(1))).toBe(false);
    changed.mockClear();
    drive.inFlight = 3;
    for (const fn of endFns) fn();
    expect(changed).toHaveBeenCalled();
    expect(probe.canStart(PDF(1))).toBe(true);
  });
});

describe('ReservingProbe: download bytes', () => {
  it('a light file waits for room in the budget; settling frees it and fires onChange', async () => {
    const { probe, changed } = setup({ capacityBytes: 100, heavyBytes: 50 });
    const a = deferred();
    const readA = probe.begin(PDF(40)).run(() => a.promise);
    void probe.begin(PDF(40)).run(() => new Promise(() => undefined));
    expect(probe.snapshot().reservedBytes).toBe(80);
    expect(probe.canStart(PDF(30))).toBe(false);
    expect(probe.canStart(PDF(20))).toBe(true);
    changed.mockClear();
    a.resolve();
    await readA;
    expect(changed).toHaveBeenCalled();
    expect(probe.canStart(PDF(30))).toBe(true);
  });

  it('a heavy file, or a Drive file of unknown size, runs alone', async () => {
    const { probe } = setup({ capacityBytes: 100, heavyBytes: 50 });
    const a = deferred();
    const readA = probe.begin(PDF(10)).run(() => a.promise);
    expect(probe.canStart(PDF(60))).toBe(false);
    expect(probe.canStart(PDF(null))).toBe(false);
    a.resolve();
    await readA;
    expect(probe.canStart(PDF(null))).toBe(true);
    const h = deferred();
    const readH = probe.begin(PDF(null)).run(() => h.promise);
    expect(probe.canStart(PDF(1))).toBe(false);
    // A file that downloads nothing is not held up by the budget.
    expect(probe.canStart({ gates: [], bytes: null, llm: false })).toBe(true);
    h.resolve();
    await readH;
    expect(probe.canStart(PDF(1))).toBe(true);
  });
});

describe('ReservingProbe: native reads', () => {
  it('caps Google-native reads in flight', async () => {
    const { probe } = setup({ nativeReadsMax: 2 });
    const a = deferred();
    const readA = probe.begin({ gates: ['docs'], bytes: null, llm: true }).run(() => a.promise);
    void probe
      .begin({ gates: ['slides'], bytes: null, llm: true })
      .run(() => new Promise(() => undefined));
    expect(probe.canStart({ gates: ['docs'], bytes: null, llm: true })).toBe(false);
    expect(probe.canStart(PDF(1))).toBe(true);
    a.resolve();
    await readA;
    expect(probe.canStart({ gates: ['docs'], bytes: null, llm: true })).toBe(true);
  });

  it('a failed read still releases what it held', async () => {
    const { probe } = setup({ nativeReadsMax: 1 });
    await expect(
      probe.begin(SHEET).run(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(probe.snapshot()).toEqual({
      outstanding: { drive: 0, docs: 0, slides: 0, sheets: 0 },
      reservedBytes: 0,
      nativeInFlight: 0,
    });
  });
});
