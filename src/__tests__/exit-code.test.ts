import { describe, expect, it } from 'vitest';
import { drainCountsFor, exitCodeFor } from '../exit-code';

const drain = (failed: number, requeuedAtExit: number) => ({
  processed: 3,
  completed: 1,
  failed,
  retriedLater: 2,
  recovered: 1,
  requeuedAtExit,
});

describe('exitCodeFor', () => {
  it('exits 1 when a drain left a row failed or still re-queued', () => {
    expect(exitCodeFor('backfill-pending', { scheduler: drain(0, 0), drain: drain(1, 0) })).toBe(1);
    expect(exitCodeFor('backfill-pending', { scheduler: drain(0, 0), drain: drain(0, 1) })).toBe(1);
    expect(
      exitCodeFor('backfill-pending', {
        scheduler: { failed: 1, requeuedAtExit: 0 },
        drain: drain(0, 0),
      }),
    ).toBe(1);
    expect(exitCodeFor('forward-all', { enqueued: 2, drain: drain(0, 1) })).toBe(1);
  });

  it('the scheduler exits 1 when a scope failed, 0 when scopes were only handed back', () => {
    expect(exitCodeFor('scheduler', { failed: 1, requeuedAtExit: 0, released: 0 })).toBe(1);
    expect(exitCodeFor('scheduler', { failed: 0, requeuedAtExit: 0, released: 3 })).toBe(0);
    expect(drainCountsFor('scheduler', { failed: 2, requeuedAtExit: 0 })).toEqual({
      failed: 2,
      requeuedAtExit: 0,
    });
  });

  it('backfill-pending stopped before its scheduler counts the forward drain alone', () => {
    expect(exitCodeFor('backfill-pending', { drain: drain(0, 0), scheduler: null })).toBe(0);
    expect(exitCodeFor('backfill-pending', { drain: drain(1, 0), scheduler: null })).toBe(1);
  });

  it('exits 0 for a clean drain, recoveries included', () => {
    expect(exitCodeFor('backfill-pending', { scheduler: drain(0, 0), drain: drain(0, 0) })).toBe(0);
    expect(exitCodeFor('forward-all', { enqueued: 0, drain: drain(0, 0) })).toBe(0);
  });

  it('leaves every other mode at 0', () => {
    expect(exitCodeFor('poll', { failed: 3 })).toBe(0);
    expect(exitCodeFor('notify', {})).toBe(0);
    expect(exitCodeFor('forward-all', {})).toBe(0);
  });

  it('reports the counts behind the code', () => {
    expect(drainCountsFor('forward-all', { drain: drain(2, 1) })).toEqual({
      failed: 2,
      requeuedAtExit: 1,
    });
  });
});
