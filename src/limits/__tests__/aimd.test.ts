/**
 * Aimd: +1 after a run of successes, halve on a rate limit, within [min, max];
 * each change is logged as [limits.adapt] and pushed to subscribers.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { infoLog } = vi.hoisted(() => ({ infoLog: vi.fn() }));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: infoLog, warn: vi.fn(), error: vi.fn() },
}));

import { Aimd } from '../aimd';

const make = (o: Partial<ConstructorParameters<typeof Aimd>[0]> = {}): Aimd =>
  new Aimd({
    name: 'gemini',
    initial: 8,
    min: 2,
    max: 10,
    successesPerStep: 3,
    cooldownMs: 0,
    ...o,
  });

beforeEach(() => infoLog.mockReset());

describe('Aimd', () => {
  it('steps up by one after successesPerStep successes in a row', () => {
    const a = make();
    a.onSuccess();
    a.onSuccess();
    expect(a.value).toBe(8);
    a.onSuccess();
    expect(a.value).toBe(9);
    expect(infoLog).toHaveBeenCalledWith(
      { resource: 'gemini', from: 8, to: 9, reason: 'success-run' },
      '[limits.adapt]',
    );
  });

  it('stops at max', () => {
    const a = make({ initial: 10 });
    for (let i = 0; i < 9; i++) a.onSuccess();
    expect(a.value).toBe(10);
    expect(infoLog).not.toHaveBeenCalled();
  });

  it('halves on a rate limit, floored at min, and restarts the success run', () => {
    const a = make();
    a.onSuccess();
    a.onSuccess();
    a.onRateLimited();
    expect(a.value).toBe(4);
    a.onSuccess();
    expect(a.value).toBe(4);
    a.onRateLimited();
    expect(a.value).toBe(2);
    a.onRateLimited();
    expect(a.value).toBe(2);
    expect(infoLog).toHaveBeenCalledTimes(2);
  });

  it('notifies subscribers and the observer until unsubscribed', () => {
    const capacityChanged = vi.fn();
    const a = make({ obs: { acquired: vi.fn(), released: vi.fn(), capacityChanged } });
    const seen: number[] = [];
    const off = a.subscribe((n) => seen.push(n));
    a.onRateLimited();
    off();
    a.onRateLimited();
    expect(seen).toEqual([4]);
    expect(capacityChanged).toHaveBeenLastCalledWith('gemini', 2, 'rate-limited');
  });

  it('halves once for a burst of rate limits inside the cooldown', () => {
    let t = 1_000;
    const a = make({ initial: 10, cooldownMs: 5_000, now: () => t });
    for (let i = 0; i < 10; i++) a.onRateLimited();
    expect(a.value).toBe(5);
    t += 4_999;
    a.onRateLimited();
    expect(a.value).toBe(5);
    t += 1;
    a.onRateLimited();
    expect(a.value).toBe(2);
  });

  it('rejects an initial value outside [min, max]', () => {
    expect(() => make({ initial: 1 })).toThrow(RangeError);
    expect(() => make({ initial: 11 })).toThrow(RangeError);
  });
});
