import { describe, expect, it } from 'vitest';
import { drainCountsFor, exitCodeFor } from '../exit-code';

const scheduler = (failed: number, requeuedAtExit = 0) => ({
  skipped: false,
  daysMerged: 3,
  failed,
  requeuedAtExit,
  released: 0,
});

describe('exitCodeFor', () => {
  it('the scheduler exits 1 when a scope failed, 0 when scopes were only handed back', () => {
    expect(exitCodeFor('scheduler', { failed: 1, requeuedAtExit: 0, released: 0 })).toBe(1);
    expect(exitCodeFor('scheduler', { failed: 0, requeuedAtExit: 0, released: 3 })).toBe(0);
    expect(drainCountsFor('scheduler', { failed: 2, requeuedAtExit: 0 })).toEqual({
      failed: 2,
      requeuedAtExit: 0,
    });
  });

  it('backfill-pending runs the scheduler: its summary sets the code', () => {
    expect(exitCodeFor('backfill-pending', scheduler(1))).toBe(1);
    expect(exitCodeFor('backfill-pending', scheduler(0))).toBe(0);
  });

  it('forward-all reports the scheduler it ran after its enqueue', () => {
    expect(exitCodeFor('forward-all', { enqueued: 2, scheduler: scheduler(1) })).toBe(1);
    expect(exitCodeFor('forward-all', { enqueued: 2, scheduler: scheduler(0) })).toBe(0);
    expect(drainCountsFor('forward-all', { scheduler: scheduler(2) })).toEqual({
      failed: 2,
      requeuedAtExit: 0,
    });
  });

  it("a scheduler skipped for another one's lock exits 0", () => {
    const skipped = { skipped: true, failed: 0, requeuedAtExit: 0 };
    expect(exitCodeFor('forward-all', { enqueued: 1, scheduler: skipped })).toBe(0);
  });

  it('leaves every other mode at 0', () => {
    expect(exitCodeFor('poll', { failed: 3 })).toBe(0);
    expect(exitCodeFor('notify', {})).toBe(0);
    expect(exitCodeFor('forward-all', {})).toBe(0);
  });
});
