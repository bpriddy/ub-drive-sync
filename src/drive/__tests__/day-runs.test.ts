/**
 * The merged marker (D54): which day row a retry takes over, and which queue
 * rows it may drain. Only the scope's latest row for the date counts, and
 * only the rows its merge read that are still queued.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface RunRow {
  id: string;
  accountId: string;
  officeId: string | null;
  mode: string;
  day: Date;
  status: string;
  startedAt: Date;
  logSummary: string | null;
}

const db = vi.hoisted(() => ({ runs: [] as RunRow[], queued: new Set<string>() }));

vi.mock('../../prisma', () => ({
  prisma: {
    driveSyncRun: {
      findFirst: async ({ where }: { where: Partial<RunRow> }) =>
        db.runs
          .filter(
            (r) =>
              r.accountId === where.accountId &&
              r.officeId === where.officeId &&
              r.mode === where.mode &&
              r.day.getTime() === where.day!.getTime(),
          )
          .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0] ?? null,
      update: async ({ where, data }: { where: { id: string }; data: Partial<RunRow> }) =>
        Object.assign(
          db.runs.find((r) => r.id === where.id)!,
          data,
        ),
      updateMany: async () => ({ count: 1 }),
    },
    accountDriveBackfillFileList: {
      findMany: async ({ where }: { where: { id: { in: string[] } } }) =>
        where.id.in.filter((id) => db.queued.has(id)).map((id) => ({ id })),
    },
  },
}));

import { mergedMarker, parseMergedMarker, takeOverMergedDay } from '../day-runs';

const SCOPE = { accountId: 'acc-1', officeId: null, mode: 'bootstrap' };
const DAY = '2024-03-02';

function run(id: string, minutes: number, over: Partial<RunRow> = {}): RunRow {
  const row: RunRow = {
    id,
    accountId: 'acc-1',
    officeId: null,
    mode: 'bootstrap',
    day: new Date(`${DAY}T00:00:00Z`),
    status: 'failed',
    startedAt: new Date(Date.UTC(2026, 11, 1, 0, minutes)),
    logSummary: null,
    ...over,
  };
  db.runs.push(row);
  return row;
}

beforeEach(() => {
  db.runs = [];
  db.queued = new Set();
});

describe('the merged marker', () => {
  it('names the day and the queue rows, and parses back', () => {
    const line = mergedMarker(DAY, ['r1', 'r2']);
    expect(line).toBe('[merged] 2024-03-02 rows=r1,r2');
    expect(parseMergedMarker(`${line}\nmore log`)).toEqual({ day: DAY, rowIds: ['r1', 'r2'] });
    expect(parseMergedMarker('[merged] 2024-03-02: merged; the drain follows')).toBeNull();
    expect(parseMergedMarker(null)).toBeNull();
  });

  it('takes over the latest row, draining only its rows still queued', async () => {
    run('old', 1, { logSummary: mergedMarker(DAY, ['r1', 'r2']) });
    db.queued = new Set(['r1', 'r-new-drive']);
    expect(await takeOverMergedDay(SCOPE, DAY)).toEqual({
      runId: 'old',
      rowIds: ['r1'],
      marker: mergedMarker(DAY, ['r1', 'r2']),
    });
    expect(db.runs[0]!.status).toBe('running');
  });

  it('a marker on a row that is not the latest for the date is history', async () => {
    run('old', 1, { logSummary: mergedMarker(DAY, ['r1']) });
    run('newer', 5, { status: 'completed', logSummary: 'done' });
    db.queued = new Set(['r1']);
    expect(await takeOverMergedDay(SCOPE, DAY)).toBeNull();
  });

  it('nothing to take over when the drain committed (its rows are gone)', async () => {
    run('old', 1, { status: 'running', logSummary: mergedMarker(DAY, ['r1']) });
    db.queued = new Set(['r-new-drive']);
    expect(await takeOverMergedDay(SCOPE, DAY)).toBeNull();
  });
});
