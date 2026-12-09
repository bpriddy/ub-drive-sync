/**
 * The forward window's metadata fetch (D54 item E): the changed files'
 * metadata is fetched several at a time, and the shared Drive limiter still
 * decides how many calls are in flight. The limiter is the real one.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../config', () => ({ config: {} }));
vi.mock('../../workspace', () => ({ buildBotOAuthClient: vi.fn() }));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../prisma', () => ({ prisma: {} }));
vi.mock('../../scan/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../scan/output')>()),
  log: vi.fn(),
}));

import { DriveRateLimiter } from '../../drive/client';
import { fetchChangedMetadata } from '../run';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function limitedDrive(maxInFlight: number) {
  const limiter = new DriveRateLimiter({ callsPerSec: 1_000, maxInFlight });
  const seen = { inFlight: 0, peak: 0, calls: 0 };
  const getMetadata = (id: string) =>
    limiter.run(async () => {
      seen.calls++;
      seen.inFlight++;
      seen.peak = Math.max(seen.peak, seen.inFlight);
      await sleep(3);
      seen.inFlight--;
      if (id === 'locked') throw Object.assign(new Error('forbidden'), { code: 403 });
      return id === 'gone' ? null : { id, name: `${id}.pdf` };
    });
  return { getMetadata, seen };
}

describe('fetchChangedMetadata', () => {
  it('fetches concurrently, never more in flight than the Drive limiter allows', async () => {
    const { getMetadata, seen } = limitedDrive(3);
    const ids = Array.from({ length: 20 }, (_, i) => `f${i}`);

    const res = await fetchChangedMetadata(ids, { concurrency: 8, getMetadata });

    expect(seen.calls).toBe(20);
    expect(seen.peak).toBe(3); // concurrent, and capped by the limiter, not the pool
    expect(res.metas.map((m) => m?.id)).toEqual(ids); // in the files' order
    expect(res).toMatchObject({ unfetchable: 0, transient: 0 });
  });

  it('the pool bounds it below a higher limiter cap', async () => {
    const { getMetadata, seen } = limitedDrive(10);
    await fetchChangedMetadata(
      Array.from({ length: 12 }, (_, i) => `f${i}`),
      { concurrency: 4, getMetadata },
    );
    expect(seen.peak).toBe(4);
  });

  it('a gone file is null, an unreadable one undefined and counted', async () => {
    const { getMetadata } = limitedDrive(2);
    const res = await fetchChangedMetadata(['a', 'gone', 'locked', 'b'], {
      concurrency: 4,
      getMetadata,
    });
    expect(res.metas.map((m) => (m === undefined ? 'undefined' : (m?.id ?? null)))).toEqual([
      'a',
      null,
      'undefined',
      'b',
    ]);
    expect(res).toMatchObject({ unfetchable: 1, transient: 0 });
  });
});
