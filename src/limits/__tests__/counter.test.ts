/**
 * CapacityCounter: who starts when. Merges go before file reads, FIFO within
 * a priority, and a capacity change applies to waiters without revoking
 * holders.
 */
import { describe, expect, it, vi } from 'vitest';
import { CapacityCounter } from '../counter';
import type { LimitsObserver, Release } from '../../sched/types';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Start `acquire` and record the label once it resolves. */
function queue(
  c: CapacityCounter,
  label: string,
  order: string[],
  priority: 'merge' | 'file' = 'file',
  units = 1,
): Promise<Release> {
  return c.acquire(units, priority).then((release) => {
    order.push(label);
    return release;
  });
}

describe('CapacityCounter', () => {
  it('admits up to capacity, then queues', async () => {
    const c = new CapacityCounter('gemini', 2);
    const a = c.tryAcquire();
    const b = c.tryAcquire();
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(c.tryAcquire()).toBeNull();
    expect(c.used).toBe(2);
    const order: string[] = [];
    const p = queue(c, 'w', order);
    await tick();
    expect(order).toEqual([]);
    expect(c.waiting).toBe(1);
    a!();
    await p;
    expect(order).toEqual(['w']);
    expect(c.used).toBe(2);
  });

  it('serves a merge waiter before file waiters that queued earlier', async () => {
    const c = new CapacityCounter('gemini', 1);
    const hold = c.tryAcquire()!;
    const order: string[] = [];
    const f1 = queue(c, 'f1', order);
    const f2 = queue(c, 'f2', order);
    const m1 = queue(c, 'm1', order, 'merge');
    await tick();
    hold();
    (await m1)();
    (await f1)();
    (await f2)();
    expect(order).toEqual(['m1', 'f1', 'f2']);
  });

  it('is FIFO within a priority', async () => {
    const c = new CapacityCounter('db', 1);
    const hold = c.tryAcquire()!;
    const order: string[] = [];
    const ps = ['m1', 'm2', 'm3'].map((l) => queue(c, l, order, 'merge'));
    await tick();
    hold();
    for (const p of ps) (await p)();
    expect(order).toEqual(['m1', 'm2', 'm3']);
  });

  it('tryAcquire does not jump the line', async () => {
    const c = new CapacityCounter('db', 2);
    const a = c.tryAcquire(2)!;
    const p = c.acquire(2);
    a();
    // The waiter was admitted on release, so the room is taken.
    expect(c.tryAcquire()).toBeNull();
    (await p)();
    expect(c.used).toBe(0);
  });

  it('keeps holders when the capacity drops, and admits once below it', async () => {
    const c = new CapacityCounter('gemini', 4);
    const held = [1, 2, 3, 4].map(() => c.tryAcquire()!);
    c.setCapacity(2);
    expect(c.used).toBe(4);
    const order: string[] = [];
    const p = queue(c, 'w', order);
    held[0]();
    held[1]();
    await tick();
    // used 2 of 2: still waiting
    expect(order).toEqual([]);
    held[2]();
    await p;
    expect(order).toEqual(['w']);
    expect(c.used).toBe(2);
  });

  it('starts waiters as soon as the capacity rises', async () => {
    const c = new CapacityCounter('gemini', 1);
    c.tryAcquire();
    const order: string[] = [];
    const ps = [queue(c, 'a', order), queue(c, 'b', order)];
    await tick();
    c.setCapacity(3);
    await Promise.all(ps);
    expect(order).toEqual(['a', 'b']);
    expect(c.used).toBe(3);
  });

  it('runs a request larger than the capacity once nothing else is held', async () => {
    const c = new CapacityCounter('cpuParse', 2);
    const a = c.tryAcquire()!;
    const order: string[] = [];
    const big = queue(c, 'big', order, 'file', 5);
    await tick();
    expect(order).toEqual([]);
    a();
    (await big)();
    expect(order).toEqual(['big']);
  });

  it('holds back waiters behind a head that does not fit', async () => {
    const c = new CapacityCounter('db', 3);
    const a = c.tryAcquire(2)!;
    const order: string[] = [];
    const two = queue(c, 'two', order, 'file', 2);
    const one = queue(c, 'one', order, 'file', 1);
    await tick();
    // 'one' would fit, but 'two' is ahead of it.
    expect(order).toEqual([]);
    a();
    await Promise.all([two, one]);
    expect(order).toEqual(['two', 'one']);
  });

  it('release is idempotent and reports to the observer', async () => {
    const obs: LimitsObserver = {
      acquired: vi.fn(),
      released: vi.fn(),
      capacityChanged: vi.fn(),
    };
    const c = new CapacityCounter('fileSlot', 1, obs);
    const r = await c.acquire(1, 'merge');
    r();
    r();
    expect(c.used).toBe(0);
    expect(obs.acquired).toHaveBeenCalledWith('fileSlot', expect.any(Number), 1, 'merge');
    expect(obs.released).toHaveBeenCalledTimes(1);
  });

  it('rejects a capacity or unit count below 1', () => {
    expect(() => new CapacityCounter('db', 0)).toThrow(RangeError);
    const c = new CapacityCounter('db', 1);
    expect(() => c.setCapacity(0)).toThrow(RangeError);
    expect(() => c.tryAcquire(0)).toThrow(RangeError);
  });
});
