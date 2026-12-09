/**
 * limits(): the process singleton from config, its defaults when config
 * leaves a key out, and the Gemini counter following its AIMD.
 */
import { describe, expect, it, vi } from 'vitest';
import { availableParallelism } from 'node:os';

vi.mock('../../config', () => ({ config: { FILE_SLOTS: 7 } }));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { __resetLimitsForTests, limits } from '..';

describe('limits()', () => {
  it('is one instance per process, built from config with defaults', () => {
    const l = limits();
    expect(limits()).toBe(l);
    expect(l.fileSlots.capacity).toBe(7);
    expect(l.gemini.capacity).toBe(32);
    expect(l.geminiAimd.value).toBe(32);
    expect(l.driveAimd.value).toBe(4);
    expect(l.cpuParse.capacity).toBe(availableParallelism());
    expect(l.db.capacity).toBe(20);
  });

  it('resets to a fresh instance with overrides', () => {
    const before = limits();
    __resetLimitsForTests({ geminiInitial: 8, geminiMin: 2, cpuParseSlots: 1 });
    const l = limits();
    expect(l).not.toBe(before);
    expect(l.gemini.capacity).toBe(8);
    expect(l.cpuParse.capacity).toBe(1);
  });

  it('sets the Gemini capacity from its AIMD', () => {
    __resetLimitsForTests({ geminiInitial: 8, geminiMin: 2, successesPerStep: 2 });
    const l = limits();
    l.geminiAimd.onRateLimited();
    expect(l.gemini.capacity).toBe(4);
    l.geminiAimd.onSuccess();
    l.geminiAimd.onSuccess();
    expect(l.gemini.capacity).toBe(5);
  });
});
