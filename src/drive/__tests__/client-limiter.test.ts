/**
 * The Drive limiter (D54, ub-drive-sync#115): call starts paced, calls in
 * flight capped, the slot given up during a rate-limit backoff, and each
 * result reported. googleapis is never reached; the limiter is the real one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('googleapis', () => ({ google: { drive: vi.fn(() => ({})) } }));
vi.mock('../../workspace', () => ({ buildBotOAuthClient: vi.fn(async () => ({})) }));
vi.mock('../../config', () => ({ config: { DRIVE_READ_TIMEOUT_MS: 60_000 } }));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { DriveRateLimiter, driveLimiterInstance } from '../client';
import { withTaskContext } from '../../sched/context';
import type { LimitsObserver } from '../../sched/types';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A call the test finishes by hand. */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T12:00:00Z'));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('DriveRateLimiter pacing', () => {
  it('spaces call starts by 1000 / callsPerSec', async () => {
    const limiter = new DriveRateLimiter({ callsPerSec: 4, maxInFlight: 10 });
    const t0 = Date.now();
    const starts: number[] = [];
    const all = Promise.all(
      [1, 2, 3, 4].map(() => limiter.run(async () => starts.push(Date.now() - t0))),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await all;
    expect(starts).toEqual([0, 250, 500, 750]);
  });

  it('lets calls overlap in time: the slot is not held for the call', async () => {
    const limiter = new DriveRateLimiter({ callsPerSec: 4, maxInFlight: 4 });
    let running = 0;
    let peak = 0;
    const slowCall = () =>
      limiter.run(async () => {
        peak = Math.max(peak, ++running);
        await sleep(2000);
        running--;
      });
    const t0 = Date.now();
    const all = Promise.all([slowCall(), slowCall(), slowCall()]);
    await vi.advanceTimersByTimeAsync(2500);
    await all;
    expect(peak).toBe(3);
    // Serialized (pre-D54) this took 3 × 2000 ms plus the spacing.
    expect(Date.now() - t0).toBeLessThanOrEqual(2500);
  });

  it('caps calls in flight', async () => {
    const limiter = new DriveRateLimiter({ callsPerSec: 1000, maxInFlight: 2 });
    let running = 0;
    let peak = 0;
    const all = Promise.all(
      [1, 2, 3, 4, 5].map(() =>
        limiter.run(async () => {
          peak = Math.max(peak, ++running);
          await sleep(1000);
          running--;
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(limiter.inFlight).toBe(2);
    expect(limiter.waiting).toBe(3);
    await vi.advanceTimersByTimeAsync(5000);
    await all;
    expect(peak).toBe(2);
    expect(limiter.inFlight).toBe(0);
    expect(limiter.waiting).toBe(0);
  });
});

describe('DriveRateLimiter rate-limit retry', () => {
  it('releases the slot during the backoff and re-paces the retry', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0); // first backoff: 2 s × 0.5
    const limiter = new DriveRateLimiter({ callsPerSec: 1, maxInFlight: 1 });
    const t0 = Date.now();
    const aStarts: number[] = [];
    const bStarts: number[] = [];
    const a = limiter.run(async () => {
      aStarts.push(Date.now() - t0);
      if (aStarts.length === 1) throw { code: 429 };
      return 'a';
    });
    const b = limiter.run(async () => {
      bStarts.push(Date.now() - t0);
      await sleep(100);
      return 'b';
    });

    // A fails at 0 and backs off; B takes the freed slot at its start slot (1000).
    await vi.advanceTimersByTimeAsync(500);
    expect(limiter.inFlight).toBe(1);
    expect(limiter.waiting).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(Promise.all([a, b])).resolves.toEqual(['a', 'b']);

    expect(bStarts).toEqual([1000]);
    // A's backoff ends at 1000, but B holds the only slot until 1100, and the
    // next start slot is 2000.
    expect(aStarts).toEqual([0, 2000]);
  });

  it('gives up after 5 rate-limited attempts', async () => {
    const limiter = new DriveRateLimiter({ callsPerSec: 1000, maxInFlight: 4 });
    const fn = vi.fn().mockRejectedValue({ code: 429 });
    const assertion = expect(limiter.run(fn)).rejects.toEqual({ code: 429 });
    await vi.advanceTimersByTimeAsync(120_000);
    await assertion;
    expect(fn).toHaveBeenCalledTimes(5);
    expect(limiter.inFlight).toBe(0);
  });
});

describe('DriveRateLimiter.setMaxInFlight', () => {
  it('raises and lowers the cap while calls run', async () => {
    const limiter = new DriveRateLimiter({ callsPerSec: 1000, maxInFlight: 1 });
    const calls = [deferred(), deferred(), deferred(), deferred()];
    const started: number[] = [];
    const all = Promise.all(
      calls.map((d, i) =>
        limiter.run(async () => {
          started.push(i);
          await d.promise;
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(10);
    expect([limiter.inFlight, limiter.waiting]).toEqual([1, 3]);

    limiter.setMaxInFlight(3);
    await vi.advanceTimersByTimeAsync(10);
    expect([limiter.inFlight, limiter.waiting]).toEqual([3, 1]);
    expect(started).toEqual([0, 1, 2]);

    // Lowered: running calls finish, the waiting one holds until below the cap.
    limiter.setMaxInFlight(1);
    calls[0].resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect([limiter.inFlight, limiter.waiting]).toEqual([2, 1]);
    calls[1].resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect([limiter.inFlight, limiter.waiting]).toEqual([1, 1]);
    calls[2].resolve();
    await vi.advanceTimersByTimeAsync(10);
    expect([limiter.inFlight, limiter.waiting]).toEqual([1, 0]);
    expect(started).toEqual([0, 1, 2, 3]);

    calls[3].resolve();
    await vi.advanceTimersByTimeAsync(10);
    await all;
    expect(limiter.inFlight).toBe(0);
  });
});

describe('DriveRateLimiter callbacks', () => {
  it('reports each success and each rate-limited attempt', async () => {
    const onSuccess = vi.fn();
    const onRateLimited = vi.fn();
    const limiter = new DriveRateLimiter({
      callsPerSec: 1000,
      maxInFlight: 4,
      onSuccess,
      onRateLimited,
    });
    const p = limiter.run(
      vi
        .fn()
        .mockRejectedValueOnce({ code: 429 })
        .mockRejectedValueOnce({ code: 429 })
        .mockResolvedValue('ok'),
    );
    await vi.advanceTimersByTimeAsync(20_000);
    await expect(p).resolves.toBe('ok');
    expect(onRateLimited).toHaveBeenCalledTimes(2);
    expect(onSuccess).toHaveBeenCalledTimes(1);

    // Any other error is neither.
    await expect(limiter.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(onRateLimited).toHaveBeenCalledTimes(2);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('tells the observer each acquire (wait and priority) and release', async () => {
    const observer: LimitsObserver = {
      acquired: vi.fn(),
      released: vi.fn(),
      capacityChanged: vi.fn(),
    };
    const limiter = new DriveRateLimiter({ callsPerSec: 4, maxInFlight: 4, observer });
    const all = Promise.all([
      limiter.run(async () => 1),
      withTaskContext({ priority: 'merge', scope: 's', day: '2026-12-08' }, () =>
        limiter.run(async () => 2),
      ),
    ]);
    await vi.advanceTimersByTimeAsync(500);
    await all;
    expect(observer.acquired).toHaveBeenNthCalledWith(1, 'drive', 0, 1, 'file');
    expect(observer.acquired).toHaveBeenNthCalledWith(2, 'drive', 250, 1, 'merge');
    expect(observer.released).toHaveBeenCalledTimes(2);
    expect(observer.released).toHaveBeenCalledWith('drive', 1);
  });
});

describe('driveLimiterInstance', () => {
  it('is one process-wide limiter', () => {
    expect(driveLimiterInstance()).toBe(driveLimiterInstance());
    expect(driveLimiterInstance().inFlight).toBe(0);
  });
});
