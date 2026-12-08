/**
 * A file's date from Drive's metadata alone (gcp-universal-backend D53), the
 * days a drive's files fall on, and the parts a day is cut into for the
 * backfill queue.
 */
import { describe, expect, it, vi } from 'vitest';
import type { drive_v3 } from 'googleapis';
import type { TraversedFile } from '../../drive/types';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});
vi.mock('../../prisma', () => ({ prisma: {} }));
vi.mock('../../scan/output', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../scan/output')>()),
  log: vi.fn(),
}));

import { DATE_FLOOR, fileDate, groupFilesByDate } from '../days';
import { DAY_PART_FILES, partsOf } from '../queue';
import { photoTaken } from '../../drive/client';

const LISTED_AT = '2026-12-08T15:00:00.000Z';
const CTX = { listedAt: LISTED_AT, driveStart: '2016-05-01T09:00:00.000Z' };

function file(over: Partial<TraversedFile>): TraversedFile {
  return {
    id: 'f',
    name: 'f.pdf',
    mimeType: 'application/pdf',
    path: 'f.pdf',
    modifiedTime: null,
    modifiedByEmail: null,
    createdTime: null,
    size: 1,
    isFolder: false,
    ...over,
  };
}

describe('fileDate', () => {
  it('takes modifiedTime, even when it is earlier than createdTime (an upload)', () => {
    const f = file({
      modifiedTime: '2014-06-10T12:00:00.000Z',
      createdTime: '2020-01-15T12:00:00.000Z',
    });
    expect(fileDate(f, CTX)).toBe('2014-06-10T12:00:00.000Z');
  });

  it.each([
    ['1970-01-01T00:00:00.000Z'],
    ['1980-01-01T00:00:00.000Z'],
    ['1979-12-31T23:00:00.000Z'],
    ['2004-08-31T23:59:59.000Z'],
  ])('skips a modifiedTime before %s the floor for createdTime', (modified) => {
    const f = file({ modifiedTime: modified, createdTime: '2021-03-04T10:00:00.000Z' });
    expect(fileDate(f, CTX)).toBe('2021-03-04T10:00:00.000Z');
  });

  it('skips a date later than the listing', () => {
    const f = file({
      modifiedTime: '2031-01-01T00:00:00.000Z',
      createdTime: '2021-03-04T10:00:00.000Z',
    });
    expect(fileDate(f, CTX)).toBe('2021-03-04T10:00:00.000Z');
  });

  it("uses a photo's capture time before createdTime", () => {
    const f = file({
      modifiedTime: '1970-01-01T00:00:00.000Z',
      imageTakenTime: '2018-07-20T14:00:00.000Z',
      createdTime: '2021-03-04T10:00:00.000Z',
    });
    expect(fileDate(f, CTX)).toBe('2018-07-20T14:00:00.000Z');
  });

  it("falls back to the drive's creation date, then to nothing", () => {
    const f = file({
      modifiedTime: '1970-01-01T00:00:00.000Z',
      createdTime: '1980-01-01T00:00:00.000Z',
    });
    expect(fileDate(f, CTX)).toBe('2016-05-01T09:00:00.000Z');
    expect(fileDate(f, { listedAt: LISTED_AT, driveStart: null })).toBeNull();
  });

  it('keeps the floor itself', () => {
    expect(fileDate(file({ modifiedTime: DATE_FLOOR }), CTX)).toBe(DATE_FLOOR);
  });
});

describe('groupFilesByDate', () => {
  it('groups by day, oldest first; a file with no real date goes on the floor day', () => {
    const files = [
      file({ id: 'a', modifiedTime: '2019-04-16T10:00:00.000Z' }),
      file({
        id: 'b',
        modifiedTime: '2014-06-10T10:00:00.000Z',
        createdTime: '2020-01-15T10:00:00.000Z',
      }),
      file({ id: 'c', modifiedTime: '2019-04-16T23:00:00.000Z' }),
      file({ id: 'd', modifiedTime: '1970-01-01T00:00:00.000Z' }),
    ];
    const days = groupFilesByDate(files, { listedAt: LISTED_AT, driveStart: null });
    expect(days.map((d) => [d.date, d.files.map((f) => f.id)])).toEqual([
      ['2004-09-01', ['d']],
      ['2014-06-10', ['b']],
      ['2019-04-16', ['a', 'c']],
    ]);
  });
});

describe('partsOf', () => {
  it('cuts a busy day into parts of DAY_PART_FILES, in order', () => {
    const many = Array.from({ length: DAY_PART_FILES * 2 + 5 }, (_, i) => file({ id: `f${i}` }));
    const rows = partsOf('drive-1', [
      { date: '2019-04-16', files: many },
      { date: '2019-04-17', files: [file({ id: 'x' })] },
    ]);
    expect(rows.map((r) => [r.day.toISOString().slice(0, 10), r.part, r.files.length])).toEqual([
      ['2019-04-16', 0, DAY_PART_FILES],
      ['2019-04-16', 1, DAY_PART_FILES],
      ['2019-04-16', 2, 5],
      ['2019-04-17', 0, 1],
    ]);
    expect(rows.every((r) => r.accountDriveId === 'drive-1')).toBe(true);
  });
});

describe('photoTaken', () => {
  it("reads Drive's EXIF-style time as ISO 8601", () => {
    const f = { imageMediaMetadata: { time: '2019:06:01 12:30:00' } } as drive_v3.Schema$File;
    expect(photoTaken(f)).toEqual({ imageTakenTime: '2019-06-01T12:30:00.000Z' });
  });

  it('is empty without a time, or with one that does not parse', () => {
    expect(photoTaken({} as drive_v3.Schema$File)).toEqual({});
    expect(
      photoTaken({ imageMediaMetadata: { time: '0000:00:00 00:00:00' } } as drive_v3.Schema$File),
    ).toEqual({});
  });
});
