/**
 * D54: the log capture, phase timer and usage tally are per task, so several
 * days running in one process each get a run summary of their own. Outside a
 * task the process-wide state is untouched (the other timing and listing
 * tests cover that path unchanged). A day's file tasks and merge share the
 * day's slots and roll up into one summary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { dayCollector, getLogCapture, log, setLogCapture } from '../output';
import { printPhaseSummary, resetPhaseTimer, timed } from '../timing';
import { llmUsageByTag, recordLlmUsage, resetLlmUsage } from '../../ai/usage-tally';
import { withTaskContext } from '../../sched/context';
import type { TaskPriority } from '../../sched/types';

const usage = (output: number) => ({
  promptTokens: 10,
  outputTokens: output,
  thoughtsTokens: 0,
  totalTokens: 10 + output,
  cachedContentTokens: 0,
});

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

function task<T>(
  day: string,
  fn: () => Promise<T>,
  opts: { priority?: TaskPriority; slots?: Map<string, unknown> } = {},
): Promise<T> {
  return withTaskContext(
    { priority: opts.priority ?? 'file', scope: 'a:global', day, slots: opts.slots },
    fn,
  );
}

/** One day's run, as runBackfill frames it: capture, reset, work, summary. */
async function runDay(day: string, outputTokens: number, waits: number[]): Promise<string[]> {
  return task(day, async () => {
    const lines: string[] = [];
    setLogCapture(lines);
    resetPhaseTimer();
    for (const ms of waits) {
      log(`${day} step`);
      await timed(`phase_${day}`, () => tick(ms));
      recordLlmUsage(`tag.${day}`, usage(outputTokens), 'STOP');
    }
    printPhaseSummary(100);
    return lines;
  });
}

let processLines: string[];

beforeEach(() => {
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  processLines = [];
  setLogCapture(processLines);
  resetPhaseTimer();
});

afterEach(() => {
  setLogCapture(null);
  resetLlmUsage();
  vi.restoreAllMocks();
});

describe('per-task run state', () => {
  it('keeps two concurrent days apart: lines, phases and tokens', async () => {
    const [a, b] = await Promise.all([runDay('d1', 7, [1]), runDay('d2', 9, [1])]);

    expect(a.filter((l) => l.endsWith(' step'))).toEqual(['d1 step']);
    expect(b.filter((l) => l.endsWith(' step'))).toEqual(['d2 step']);
    expect(a.some((l) => l.includes('phase_d1'))).toBe(true);
    expect(a.some((l) => l.includes('phase_d2') || l.includes('tag.d2'))).toBe(false);
    expect(b.some((l) => l.includes('phase_d1') || l.includes('tag.d1'))).toBe(false);
    expect(a.some((l) => l.trim().startsWith('tag.d1'))).toBe(true);
    // Nothing leaked into the process-wide state.
    expect(processLines).toEqual([]);
    expect(llmUsageByTag()).toEqual([]);
  });

  it('stays apart when the two days interleave their awaits', async () => {
    const [a, b] = await Promise.all([runDay('d1', 7, [5, 1, 5]), runDay('d2', 9, [1, 5, 1])]);

    expect(a.filter((l) => l.endsWith(' step'))).toEqual(['d1 step', 'd1 step', 'd1 step']);
    expect(b.filter((l) => l.endsWith(' step'))).toEqual(['d2 step', 'd2 step', 'd2 step']);
    const totalRow = (lines: string[]) =>
      lines
        .find((l) => l.trim().startsWith('total'))!
        .trim()
        .split(/\s{2,}/);
    // calls, prompt, cached, output, thoughts: three calls each, own outputs only.
    expect(totalRow(a)).toEqual(['total', '3', '30', '0', '21', '0']);
    expect(totalRow(b)).toEqual(['total', '3', '30', '0', '27', '0']);
    expect(processLines).toEqual([]);
  });

  it('leaves the process-wide state alone, and tasks do not see it', async () => {
    log('outside');
    recordLlmUsage('tag.outside', usage(1), 'STOP');
    await task('d1', async () => {
      expect(getLogCapture()).toBeNull();
      expect(llmUsageByTag()).toEqual([]);
      log('inside');
      recordLlmUsage('tag.inside', usage(1), 'STOP');
    });
    expect(processLines).toEqual(['outside']);
    expect(llmUsageByTag().map((r) => r.tag)).toEqual(['tag.outside']);
  });

  it("rolls a day's file tasks and merge up into one summary", async () => {
    const captured: string[] = [];
    const d1 = dayCollector(captured);
    const other = dayCollector([]);
    const file = (n: number, slots: Map<string, unknown>) =>
      task(
        '2025-01-02',
        async () => {
          log(`file ${n}`);
          await timed('interpret_file', () => tick(n));
          recordLlmUsage('drive.file_extraction.v1', usage(n), 'STOP');
        },
        { slots },
      );

    // Another day's file task runs alongside and must not land in d1's summary.
    await Promise.all([file(1, d1.slots), file(2, d1.slots), file(50, other.slots)]);
    await task(
      '2025-01-02',
      async () => {
        log('merge');
        await timed('synthesis', () => tick(1));
        recordLlmUsage('drive.synthesis.v1', usage(100), 'STOP');
        printPhaseSummary(1000);
      },
      { priority: 'merge', slots: d1.slots },
    );

    expect(captured.slice(0, 3)).toEqual(['file 1', 'file 2', 'merge']);
    expect(captured).not.toContain('file 50');
    const row = (tag: string) =>
      captured
        .find((l) => l.trim().startsWith(tag))
        ?.trim()
        .split(/\s{2,}/);
    expect(row('drive.file_extraction.v1')).toEqual([
      'drive.file_extraction.v1',
      '2',
      '20',
      '0',
      '3',
      '0',
    ]);
    expect(row('drive.synthesis.v1')?.[1]).toBe('1');
    expect(row('total')?.[1]).toBe('3');
    expect(captured.some((l) => l.startsWith('  Interpret file (per-file LLM)'))).toBe(true);
    expect(captured.some((l) => l.startsWith('  Synthesize (per-entity LLM)'))).toBe(true);
    expect(processLines).toEqual([]);
  });
});
