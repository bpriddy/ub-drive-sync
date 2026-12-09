/**
 * GeminiLlmDriver's gate on the shared Gemini limit (D54): each attempt holds
 * one unit of limits().gemini, a 429 halves the capacity, a success counts
 * toward growing it. Same stubbed-fetch setup as gemini.client.test.ts: the
 * real SDK runs, only the transport is replaced.
 */
import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';

const { loggerMock } = vi.hoisted(() => ({
  loggerMock: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../../config', () => ({
  config: {
    GEMINI_USE_ENTERPRISE: false,
    GEMINI_API_KEY: undefined,
    GCP_PROJECT_ID: undefined,
    GEMINI_LOCATION: 'global',
    GEMINI_TIMEOUT_DEFAULT_MS: 0,
  },
}));
vi.mock('../../logger', () => ({ logger: loggerMock }));

import { GeminiLlmDriver } from '../gemini.client';
import { __resetLimitsForTests, limits } from '../../limits';
import { withTaskContext } from '../../sched/context';

function okResponse(): Response {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: '{}' }] }, finishReason: 'STOP' }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function errorResponse(status: number, statusText: string): Response {
  return new Response(
    JSON.stringify({ error: { code: status, message: `stubbed ${status}`, status: statusText } }),
    { status, statusText, headers: { 'content-type': 'application/json' } },
  );
}

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const driver = (): GeminiLlmDriver =>
  new GeminiLlmDriver({ apiKey: 'test-key' }, { sleep: async () => {} });
const REQ = { model: 'gemini-test', temperature: 0, prompt: 'hi', tag: 'unit.test' };
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  __resetLimitsForTests({ geminiInitial: 8, geminiMin: 2, geminiMax: 16, successesPerStep: 2 });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GeminiLlmDriver on the shared Gemini limit', () => {
  it('holds one unit during each attempt and releases it after', async () => {
    const used: number[] = [];
    fetchMock.mockImplementation(async () => {
      used.push(limits().gemini.used);
      return okResponse();
    });
    await driver().complete(REQ);
    expect(used).toEqual([1]);
    expect(limits().gemini.used).toBe(0);
  });

  it('halves the capacity on a 429, still retries, and frees the unit during backoff', async () => {
    let usedDuringBackoff = -1;
    const d = new GeminiLlmDriver(
      { apiKey: 'test-key' },
      {
        sleep: async () => {
          usedDuringBackoff = limits().gemini.used;
        },
      },
    );
    fetchMock
      .mockResolvedValueOnce(errorResponse(429, 'RESOURCE_EXHAUSTED'))
      .mockResolvedValueOnce(okResponse());
    await expect(d.complete(REQ)).resolves.toMatchObject({ text: '{}' });
    expect(limits().gemini.capacity).toBe(4);
    expect(limits().geminiAimd.value).toBe(4);
    expect(usedDuringBackoff).toBe(0);
    expect(limits().gemini.used).toBe(0);
  });

  it('leaves the capacity alone on a 503', async () => {
    fetchMock
      .mockResolvedValueOnce(errorResponse(503, 'Service Unavailable'))
      .mockResolvedValueOnce(okResponse());
    await driver().complete(REQ);
    expect(limits().gemini.capacity).toBe(8);
  });

  it('grows the capacity after a run of successes', async () => {
    fetchMock.mockImplementation(async () => okResponse());
    await driver().complete(REQ);
    await driver().complete(REQ);
    expect(limits().gemini.capacity).toBe(9);
  });

  it('releases the unit when the call fails for good', async () => {
    fetchMock.mockResolvedValue(errorResponse(400, 'Bad Request'));
    await expect(driver().complete(REQ)).rejects.toThrow();
    expect(limits().gemini.used).toBe(0);
  });

  it('waits when the limit is full, and serves a merge first', async () => {
    __resetLimitsForTests({ geminiInitial: 1, geminiMin: 1 });
    const hold = limits().gemini.tryAcquire()!;
    fetchMock.mockImplementation(async () => okResponse());
    const done: string[] = [];
    const file = driver()
      .complete({ ...REQ, tag: 'file' })
      .then(() => done.push('file'));
    const merge = withTaskContext({ priority: 'merge', scope: 's', day: '2025-01-01' }, () =>
      driver().complete({ ...REQ, tag: 'merge' }),
    ).then(() => done.push('merge'));
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(limits().gemini.waiting).toBe(2);
    hold();
    await Promise.all([file, merge]);
    expect(done).toEqual(['merge', 'file']);
  });
});
