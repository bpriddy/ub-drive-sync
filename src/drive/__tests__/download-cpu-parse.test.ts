/**
 * withDownloadedFile holds one shared cpuParse slot (D54) around the caller's
 * parse, and only around it: the fetch runs without one, and the slot is freed
 * on every exit.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { downloadMock } = vi.hoisted(() => ({ downloadMock: vi.fn() }));

vi.mock('../client', () => ({ downloadFileBuffer: downloadMock }));
vi.mock('../../config', () => ({
  config: { DOWNLOAD_INFLIGHT_BYTES: 1000, DOWNLOAD_HEAVY_BYTES: 100 },
}));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { ByteBudget } from '../download-budget';
import { withDownloadedFile } from '../download';
import { __resetLimitsForTests, limits } from '../../limits';

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const newBudget = (): ByteBudget => new ByteBudget({ capacityBytes: 1000, heavyBytes: 100 });

beforeEach(() => {
  downloadMock.mockReset();
  downloadMock.mockResolvedValue(Buffer.from('bytes'));
  __resetLimitsForTests({ cpuParseSlots: 1 });
});

describe('withDownloadedFile cpuParse slot', () => {
  it('holds a slot during the parse but not the fetch', async () => {
    let atFetch = -1;
    let atParse = -1;
    downloadMock.mockImplementation(async () => {
      atFetch = limits().cpuParse.used;
      return Buffer.from('abc');
    });
    await withDownloadedFile(
      { id: 'f', size: 10 },
      async () => {
        atParse = limits().cpuParse.used;
      },
      newBudget(),
    );
    expect(atFetch).toBe(0);
    expect(atParse).toBe(1);
    expect(limits().cpuParse.used).toBe(0);
  });

  it('parses no more files at once than there are slots', async () => {
    const budget = newBudget();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const parsed: string[] = [];
    const a = withDownloadedFile(
      { id: 'a', size: 10 },
      async () => {
        parsed.push('a');
        await gate;
      },
      budget,
    );
    const b = withDownloadedFile(
      { id: 'b', size: 10 },
      async () => {
        parsed.push('b');
      },
      budget,
    );
    await tick();
    await tick();
    expect(parsed).toEqual(['a']);
    expect(limits().cpuParse.waiting).toBe(1);
    release();
    await Promise.all([a, b]);
    expect(parsed).toEqual(['a', 'b']);
  });

  it('frees the slot when the parse throws', async () => {
    await expect(
      withDownloadedFile(
        { id: 'f', size: 10 },
        async () => {
          throw new Error('bad pdf');
        },
        newBudget(),
      ),
    ).rejects.toThrow('bad pdf');
    expect(limits().cpuParse.used).toBe(0);
  });
});
