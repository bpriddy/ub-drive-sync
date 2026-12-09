import { describe, expect, it } from 'vitest';
import { currentPriority, currentTaskContext } from '../context';
import { Scheduler } from '../core';
import type { FileProfile } from '../types';
import {
  FakeProbe,
  FakeScope,
  FakeSlots,
  deferred,
  flush,
  pdf,
  recordingObserver,
  sheet,
  type Log,
} from './fakes';

const t0 = new Date('2026-12-01T00:00:00Z');
const at = (min: number) => new Date(t0.getTime() + min * 60_000);
const pdfs = (n: number) => Array.from({ length: n }, () => pdf);
const reads = (log: Log) => log.filter((e) => e.startsWith('read:'));
const opens = (log: Log) => log.filter((e) => e.startsWith('open:'));

function scheduler(slots: FakeSlots, probe = new FakeProbe(), maxOpenScopes = 4) {
  return new Scheduler({ fileSlots: slots, probe, maxOpenScopes, sleep: () => Promise.resolve() });
}

describe('Scheduler', () => {
  it('fills the open day first, then opens the oldest request next', async () => {
    const log: Log = [];
    const a = new FakeScope('a', at(0), [{ date: '2025-01-01', files: pdfs(4) }], log);
    const b = new FakeScope('b', at(5), [{ date: '2025-01-01', files: pdfs(2) }], log);
    const sched = scheduler(new FakeSlots(2));
    sched.addScope(b); // added first, but requested later
    sched.addScope(a);
    const done = sched.run();
    await flush();
    expect(opens(log)).toEqual(['open:a:2025-01-01']);
    expect(reads(log)).toEqual(['read:a:2025-01-01:0', 'read:a:2025-01-01:1']);

    a.reads.get('2025-01-01/0')!.resolve();
    a.reads.get('2025-01-01/1')!.resolve();
    await flush();
    // a still had files to start, so b waited.
    expect(opens(log)).toEqual(['open:a:2025-01-01']);
    expect(reads(log).slice(2)).toEqual(['read:a:2025-01-01:2', 'read:a:2025-01-01:3']);

    a.reads.get('2025-01-01/2')!.resolve();
    await flush();
    // a has nothing left to start and a slot is free: b's day opens.
    expect(opens(log)).toEqual(['open:a:2025-01-01', 'open:b:2025-01-01']);
    expect(reads(log).slice(4)).toEqual(['read:b:2025-01-01:0']);

    a.reads.get('2025-01-01/3')!.resolve();
    await flush();
    b.reads.get('2025-01-01/0')!.resolve();
    await flush();
    b.reads.get('2025-01-01/1')!.resolve();
    expect(await done).toEqual({ daysMerged: 2, daysFailed: 0, scopesStopped: [] });
  });

  it('spills over to the next scope when the open day cannot use the free slots, and round-robins', async () => {
    const log: Log = [];
    let sheetsOpen = false;
    const probe = new FakeProbe((p) => sheetsOpen || !p.gates.includes('sheets'));
    const a = new FakeScope(
      'a',
      at(0),
      [{ date: '2025-01-01', files: [pdf, sheet, sheet, sheet, sheet] }],
      log,
    );
    const b = new FakeScope('b', at(1), [{ date: '2025-01-01', files: pdfs(6) }], log);
    const sched = scheduler(new FakeSlots(4), probe);
    sched.addScope(a);
    sched.addScope(b);
    const done = sched.run();
    await flush();
    // a's pdf starts; its Sheets are blocked, so b's day takes the free slots.
    expect(reads(log)).toEqual([
      'read:a:2025-01-01:0',
      'read:b:2025-01-01:0',
      'read:b:2025-01-01:1',
      'read:b:2025-01-01:2',
    ]);

    sheetsOpen = true;
    probe.fire(); // no slot is free yet
    await flush();
    expect(reads(log)).toHaveLength(4);

    // Each freed slot goes to the scope served least recently: a, b, a, b, ...
    for (const key of ['0', '1', '2', '3']) {
      b.reads.get(`2025-01-01/${key}`)?.resolve();
      await flush();
    }
    expect(reads(log).slice(4)).toEqual([
      'read:a:2025-01-01:1',
      'read:b:2025-01-01:3',
      'read:a:2025-01-01:2',
      'read:b:2025-01-01:4',
    ]);
    // Settle everything left.
    for (let n = 0; n < 10; n++) {
      for (const s of [a, b]) for (const d of s.reads.values()) d.resolve();
      await flush();
    }
    expect((await done).daysMerged).toBe(2);
  });

  it('does not let a blocked Sheet hold up the PDFs queued behind it', async () => {
    const log: Log = [];
    let sheetsOpen = false;
    const probe = new FakeProbe((p) => sheetsOpen || !p.gates.includes('sheets'));
    const a = new FakeScope('a', at(0), [{ date: '2025-01-01', files: [sheet, pdf, pdf] }], log);
    const sched = scheduler(new FakeSlots(3), probe);
    sched.addScope(a);
    const done = sched.run();
    await flush();
    expect(reads(log)).toEqual(['read:a:2025-01-01:1', 'read:a:2025-01-01:2']);

    sheetsOpen = true;
    probe.fire();
    await flush();
    expect(reads(log)).toEqual([
      'read:a:2025-01-01:1',
      'read:a:2025-01-01:2',
      'read:a:2025-01-01:0',
    ]);
    for (const d of a.reads.values()) d.resolve();
    expect((await done).daysMerged).toBe(1);
    expect(probe.subscribers).toBe(0);
  });

  it('runs a scope in sequence: reads, merge, then the next day, in order', async () => {
    const log: Log = [];
    const events: string[] = [];
    let clock = 0;
    const a = new FakeScope(
      'a',
      at(0),
      [
        { date: '2025-01-01', files: pdfs(3) },
        { date: '2025-01-02', files: [] },
        { date: '2025-01-03', files: pdfs(2) },
      ],
      log,
      { read: () => flush(2), merge: () => flush(3) },
    );
    const sched = new Scheduler({
      fileSlots: new FakeSlots(8),
      probe: new FakeProbe(),
      maxOpenScopes: 2,
      observer: recordingObserver(events),
      now: () => ++clock,
    });
    sched.addScope(a);
    expect(await sched.run()).toEqual({ daysMerged: 3, daysFailed: 0, scopesStopped: [] });
    expect(a.violations).toEqual([]);
    expect(log.filter((e) => /^(open|merge|end):/.test(e))).toEqual([
      'open:a:2025-01-01',
      'merge:a:2025-01-01',
      'open:a:2025-01-02',
      'merge:a:2025-01-02',
      'open:a:2025-01-03',
      'merge:a:2025-01-03',
      'end:a',
    ]);
    // Every read of a day ends before its merge starts.
    const mergeAt = log.indexOf('merge:a:2025-01-01');
    expect(log.lastIndexOf('read-end:a:2025-01-01:2', mergeAt)).toBeGreaterThan(-1);
    // The observer saw every event, with timestamps from the clock, in order.
    expect(events.filter((e) => e.includes('2025-01-02'))).toEqual([
      expect.stringMatching(/^dayOpened a:2025-01-02 @\d+$/),
      expect.stringMatching(/^readsDone a:2025-01-02 @\d+$/),
      expect.stringMatching(/^mergeStarted a:2025-01-02 @\d+$/),
      expect.stringMatching(/^mergeDone a:2025-01-02 true @\d+$/),
    ]);
    const stamps = events.map((e) => Number(e.split('@')[1]));
    expect(stamps).toEqual([...stamps].sort((x, y) => x - y));
    expect(events.filter((e) => e.startsWith('fileStarted'))).toHaveLength(5);
    expect(events.filter((e) => e.startsWith('fileDone'))).toHaveLength(5);
  });

  it("runs merges with priority 'merge' and reads with 'file'", async () => {
    const seen: string[] = [];
    const a = new FakeScope('a:global', at(0), [{ date: '2025-01-01', files: pdfs(2) }], [], {
      read: () => flush(1),
      inTask: (kind, date) => {
        const ctx = currentTaskContext();
        seen.push(`${kind}:${currentPriority()}:${ctx?.scope}:${ctx?.day === date}`);
      },
    });
    const sched = scheduler(new FakeSlots(4));
    sched.addScope(a);
    await sched.run();
    expect(seen).toEqual([
      'read:file:a:global:true',
      'read:file:a:global:true',
      'merge:merge:a:global:true',
    ]);
  });

  it('retries a failed day after the delay, stops a scope that says stop, and lets others carry on', async () => {
    const log: Log = [];
    const slept: number[] = [];
    const a = new FakeScope(
      'a',
      at(0),
      [
        { date: '2025-01-01', files: pdfs(3) },
        { date: '2025-01-02', files: pdfs(1) },
      ],
      log,
      {
        read: async (date, i, attempt) => {
          await flush(1);
          if (date === '2025-01-01' && i === 1 && attempt === 1) throw new Error('drive 500');
        },
        onDayFailed: () => Promise.resolve({ retryAfterMs: 30_000 }),
      },
    );
    const b = new FakeScope(
      'b',
      at(1),
      [
        { date: '2025-01-01', files: pdfs(1) },
        { date: '2025-01-02', files: pdfs(1) },
      ],
      log,
      {
        read: () => flush(1),
        merge: () => Promise.reject(new Error('synth failed')),
        onDayFailed: () => Promise.resolve('stop'),
      },
    );
    const c = new FakeScope('c', at(2), [{ date: '2025-01-01', files: pdfs(2) }], log, {
      read: () => flush(1),
    });
    const sched = new Scheduler({
      fileSlots: new FakeSlots(2),
      probe: new FakeProbe(),
      maxOpenScopes: 3,
      sleep: async (ms) => {
        slept.push(ms);
        await flush(3);
      },
    });
    for (const s of [a, b, c]) sched.addScope(s);
    expect(await sched.run()).toEqual({ daysMerged: 3, daysFailed: 2, scopesStopped: ['b'] });
    expect(slept).toEqual([30_000]);
    for (const s of [a, b, c]) expect(s.violations).toEqual([]);
    // a's first day was read again in full after the retry, then merged, then its next day.
    expect(log.filter((e) => /^(open|failed|merge):a/.test(e))).toEqual([
      'open:a:2025-01-01',
      'failed:a:2025-01-01',
      'open:a:2025-01-01',
      'merge:a:2025-01-01',
      'open:a:2025-01-02',
      'merge:a:2025-01-02',
    ]);
    // b stopped after its first day failed: its second day was never opened.
    expect(log.filter((e) => e.startsWith('open:b'))).toEqual(['open:b:2025-01-01']);
    expect(c.cursor).toBe(1);
  });

  it('stops a scope whose openNextDay rejects', async () => {
    const a = new FakeScope('a', at(0), [], []);
    a.openNextDay = () => Promise.reject(new Error('db down'));
    const sched = scheduler(new FakeSlots(1));
    sched.addScope(a);
    expect(await sched.run()).toEqual({ daysMerged: 0, daysFailed: 0, scopesStopped: ['a'] });
  });

  it('retries a scope whose openNextDay rejects when its source says so', async () => {
    const log: Log = [];
    const a = new FakeScope('a', at(0), [{ date: '2025-01-01', files: pdfs(1) }], log, {
      read: () => Promise.resolve(),
    });
    const realOpen = a.openNextDay.bind(a);
    let fails = 1;
    a.openNextDay = () => (fails-- > 0 ? Promise.reject(new Error('db blip')) : realOpen());
    const decisions: unknown[] = [];
    Object.assign(a, {
      onOpenFailed: async (err: unknown) => {
        decisions.push(err);
        return { retryAfterMs: 5 };
      },
    });
    const sched = scheduler(new FakeSlots(1));
    sched.addScope(a);
    expect(await sched.run()).toEqual({ daysMerged: 1, daysFailed: 0, scopesStopped: [] });
    expect(decisions).toHaveLength(1);
  });

  it('drops finished scopes, so a long run does not keep them', async () => {
    const log: Log = [];
    const sched = scheduler(new FakeSlots(2));
    for (const name of ['a', 'b', 'c']) {
      sched.addScope(
        new FakeScope(name, at(0), [{ date: '2025-01-01', files: pdfs(1) }], log, {
          read: () => Promise.resolve(),
        }),
      );
    }
    const stopped = new FakeScope('d', at(0), [], log);
    stopped.openNextDay = () => Promise.reject(new Error('gone'));
    sched.addScope(stopped);
    expect(sched.scopeCount).toBe(4);
    await sched.run();
    expect(sched.scopeCount).toBe(0);
  });

  it('takes scopes added while running', async () => {
    const log: Log = [];
    const gate = deferred();
    const a = new FakeScope('a', at(0), [{ date: '2025-01-01', files: pdfs(1) }], log, {
      read: () => flush(1),
      merge: () => gate.promise,
    });
    const b = new FakeScope('b', at(1), [{ date: '2025-01-05', files: pdfs(2) }], log, {
      read: () => flush(1),
    });
    const sched = scheduler(new FakeSlots(2));
    sched.addScope(a);
    let resolved = false;
    const done = sched.run().then((r) => ((resolved = true), r));
    await flush();
    sched.addScope(b);
    await flush();
    expect(b.cursor).toBe(1); // b's day ran while a's merge waited
    expect(resolved).toBe(false);
    gate.resolve();
    expect(await done).toEqual({ daysMerged: 2, daysFailed: 0, scopesStopped: [] });
  });

  it('keeps at most maxOpenScopes days open', async () => {
    const log: Log = [];
    const scopes = ['a', 'b', 'c'].map(
      (k, n) => new FakeScope(k, at(n), [{ date: '2025-01-01', files: pdfs(1) }], log),
    );
    const sched = scheduler(new FakeSlots(10), new FakeProbe(), 2);
    for (const s of scopes) sched.addScope(s);
    const done = sched.run();
    await flush();
    expect(opens(log)).toEqual(['open:a:2025-01-01', 'open:b:2025-01-01']);
    scopes[1]!.reads.get('2025-01-01/0')!.resolve();
    await flush();
    expect(opens(log)).toEqual(['open:a:2025-01-01', 'open:b:2025-01-01', 'open:c:2025-01-01']);
    for (const s of scopes) s.reads.get('2025-01-01/0')!.resolve();
    expect((await done).daysMerged).toBe(3);
  });

  it('resolves run() at once with no scopes, and stop() waits for running reads', async () => {
    expect(await scheduler(new FakeSlots(1)).run()).toEqual({
      daysMerged: 0,
      daysFailed: 0,
      scopesStopped: [],
    });

    const log: Log = [];
    const slots = new FakeSlots(2);
    const a = new FakeScope('a', at(0), [{ date: '2025-01-01', files: pdfs(4) }], log);
    const sched = scheduler(slots);
    sched.addScope(a);
    const done = sched.run();
    await flush();
    let stopped = false;
    const stopping = sched.stop().then(() => (stopped = true));
    a.reads.get('2025-01-01/0')!.resolve();
    await flush();
    expect(stopped).toBe(false);
    expect(reads(log)).toHaveLength(2); // nothing new started
    a.reads.get('2025-01-01/1')!.resolve();
    await stopping;
    expect(await done).toEqual({ daysMerged: 0, daysFailed: 0, scopesStopped: [] });
    expect(log.some((e) => e.startsWith('merge:'))).toBe(false);
    expect(slots.inUse).toBe(0);
  });

  it('after stop(), lets a running merge finish but opens no next day', async () => {
    const log: Log = [];
    const gate = deferred();
    const a = new FakeScope(
      'a',
      at(0),
      [
        { date: '2025-01-01', files: [] },
        { date: '2025-01-02', files: pdfs(1) },
      ],
      log,
      { merge: () => gate.promise },
    );
    const sched = scheduler(new FakeSlots(1));
    sched.addScope(a);
    const done = sched.run();
    await flush();
    const stopping = sched.stop();
    gate.resolve();
    await stopping;
    expect(await done).toEqual({ daysMerged: 1, daysFailed: 0, scopesStopped: [] });
    expect(opens(log)).toEqual(['open:a:2025-01-01']);
  });

  it('keeps its invariants under random durations, blocks and failures', async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const rand = mulberry32(seed);
      const log: Log = [];
      const slots = new FakeSlots(1 + Math.floor(rand() * 6));
      const maxOpen = 1 + Math.floor(rand() * 3);
      // Sheets: one read in flight at a time, like a 1/s pacer.
      let sheetsInFlight = 0;
      const probe = new FakeProbe((p) => !p.gates.includes('sheets') || sheetsInFlight === 0);
      let openDays = 0;
      let maxOpenDays = 0;
      const expected: Record<string, string[]> = {};
      const scopes: FakeScope[] = [];
      const nScopes = 1 + Math.floor(rand() * 5);
      for (let n = 0; n < nScopes; n++) {
        const key = `s${n}`;
        const days = Array.from({ length: Math.floor(rand() * 4) }, (_, d) => ({
          date: `2025-01-${String(d + 1).padStart(2, '0')}`,
          files: Array.from({ length: Math.floor(rand() * 7) }, (): FileProfile =>
            rand() < 0.3 ? sheet : pdf,
          ),
        }));
        expected[key] = days.map((d) => d.date);
        const scope: FakeScope = new FakeScope(key, at(Math.floor(rand() * 10)), days, log, {
          read: async (date, i, attempt) => {
            const isSheet = scope.days[scope.cursor]!.files[i]!.gates.includes('sheets');
            if (isSheet) sheetsInFlight++;
            try {
              await flush(1 + Math.floor(rand() * 4));
              if (attempt === 1 && rand() < 0.05) throw new Error('read failed');
            } finally {
              if (isSheet) {
                sheetsInFlight--;
                probe.fire();
              }
            }
          },
          merge: async (_date, attempt) => {
            await flush(1 + Math.floor(rand() * 4));
            if (attempt === 1 && rand() < 0.1) throw new Error('merge failed');
          },
          onDayFailed: () => Promise.resolve({ retryAfterMs: 10 }),
        });
        // Count days open: from openNextDay until the merge ends or the day fails.
        const open = scope.openNextDay.bind(scope);
        scope.openNextDay = async () => {
          openDays++;
          maxOpenDays = Math.max(maxOpenDays, openDays);
          const day = await open();
          if (!day) {
            openDays--;
            return null;
          }
          return { ...day, merge: () => day.merge().then(() => void openDays--) };
        };
        const failed = scope.onDayFailed.bind(scope);
        scope.onDayFailed = (day, err) => {
          openDays--;
          return failed(day, err);
        };
        scopes.push(scope);
      }
      const sched = new Scheduler({
        fileSlots: slots,
        probe,
        maxOpenScopes: maxOpen,
        sleep: () => flush(2),
      });
      // Half the scopes join while the run is under way, held open by one more scope.
      const hold = deferred();
      const holder = new FakeScope('hold', at(0), [{ date: '2025-01-01', files: [] }], [], {
        merge: () => hold.promise,
      });
      const late = scopes.filter((_, n) => n % 2 === 1);
      for (const s of [holder, ...scopes]) if (!late.includes(s)) sched.addScope(s);
      const done = sched.run();
      await flush(Math.floor(rand() * 5));
      for (const s of late) sched.addScope(s);
      hold.resolve();
      const result = await done;

      const ctx = `seed ${seed}`;
      for (const s of scopes) {
        expect(s.violations, ctx).toEqual([]);
        expect(s.cursor, ctx).toBe(s.days.length);
        // Days merged in date order.
        const merged = log
          .filter((e) => e.startsWith(`merge-end:${s.scope}:`))
          .map((e) => e.split(':')[2]);
        expect([...new Set(merged)], ctx).toEqual(expected[s.scope]);
      }
      const totalDays = scopes.reduce((n, s) => n + s.days.length, 0);
      expect(result.daysMerged, ctx).toBe(totalDays + 1);
      expect(result.scopesStopped, ctx).toEqual([]);
      expect(slots.maxInUse, ctx).toBeLessThanOrEqual(slots.size);
      expect(slots.inUse, ctx).toBe(0);
      expect(maxOpenDays, ctx).toBeLessThanOrEqual(maxOpen);
      expect(openDays, ctx).toBe(0);
      expect(sheetsInFlight, ctx).toBe(0);
    }
  });
});

/** A small seeded PRNG, so a failing seed can be replayed. */
function mulberry32(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
