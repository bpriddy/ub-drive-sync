/**
 * limits/aimd.ts — an adaptive concurrency limit (D54, #115).
 *
 * Additive increase, multiplicative decrease: the value grows by one after
 * `successesPerStep` successes in a row (up to `max`) and halves on a rate
 * limit (down to `min`). A rate limit also restarts the success run. Each
 * change is logged as `[limits.adapt]` and pushed to subscribers, which set
 * the matching counter's or limiter's capacity.
 *
 * Only successes and rate limits move it; other failures (5xx, timeouts) say
 * nothing about the quota and leave it alone.
 *
 * A burst of calls in flight that all hit the limit at once is one signal,
 * not many: after a halving, further rate limits within `cooldownMs` only
 * restart the success run, so twenty simultaneous 429s halve once, not
 * twenty times.
 */
import { logger } from '../logger';
import type { LimitsObserver, ResourceName } from '../sched/types';

export interface AimdOptions {
  name: ResourceName;
  initial: number;
  min: number;
  max: number;
  successesPerStep: number;
  obs?: LimitsObserver | undefined;
  /** At most one halving per this window (default DEFAULT_COOLDOWN_MS); 0 halves on every rate limit. */
  cooldownMs?: number;
  now?: () => number;
}

/** A burst of 429s from calls already in flight lands well within this. */
export const DEFAULT_COOLDOWN_MS = 5_000;

export class Aimd {
  readonly name: ResourceName;
  private current: number;
  private readonly min: number;
  private readonly max: number;
  private readonly successesPerStep: number;
  private readonly obs: LimitsObserver | undefined;
  private readonly cooldownMs: number;
  private readonly now: () => number;
  private lastHalvedAt = -Infinity;
  private run = 0;
  private readonly subscribers = new Set<(n: number) => void>();

  constructor(o: AimdOptions) {
    for (const [k, v] of Object.entries({
      initial: o.initial,
      min: o.min,
      max: o.max,
      successesPerStep: o.successesPerStep,
    })) {
      if (!Number.isSafeInteger(v) || v < 1) {
        throw new RangeError(`Aimd(${o.name}): ${k} must be an integer >= 1 (got ${v})`);
      }
    }
    if (o.initial < o.min || o.initial > o.max) {
      throw new RangeError(
        `Aimd(${o.name}): initial must be between min and max (${o.min} <= ${o.initial} <= ${o.max})`,
      );
    }
    this.name = o.name;
    this.current = o.initial;
    this.min = o.min;
    this.max = o.max;
    this.successesPerStep = o.successesPerStep;
    this.obs = o.obs;
    this.cooldownMs = o.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.now = o.now ?? Date.now;
  }

  get value(): number {
    return this.current;
  }

  onSuccess(): void {
    this.run++;
    if (this.run < this.successesPerStep) return;
    this.run = 0;
    if (this.current < this.max) this.set(this.current + 1, 'success-run');
  }

  onRateLimited(): void {
    this.run = 0;
    const t = this.now();
    if (t - this.lastHalvedAt < this.cooldownMs) return;
    this.lastHalvedAt = t;
    const next = Math.max(this.min, Math.floor(this.current / 2));
    if (next !== this.current) this.set(next, 'rate-limited');
  }

  /** Call `fn` on every change; returns the unsubscribe. */
  subscribe(fn: (n: number) => void): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  private set(n: number, reason: 'success-run' | 'rate-limited'): void {
    const from = this.current;
    this.current = n;
    logger.info({ resource: this.name, from, to: n, reason }, '[limits.adapt]');
    this.obs?.capacityChanged(this.name, n, reason);
    for (const fn of this.subscribers) fn(n);
  }
}
