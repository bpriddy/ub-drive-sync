/**
 * Sync scopes (gcp-universal-backend D48, ub-drive-sync#100): an account's
 * office, or its global drives; an account not yet moved to account_drives is
 * one global scope on its legacy drive_folder_id.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

const m = vi.hoisted(() => ({
  driveFindMany: vi.fn(),
  driveCount: vi.fn(),
  driveUpdate: vi.fn(),
  accountFindUnique: vi.fn(),
  accountFindMany: vi.fn(),
  accountUpdate: vi.fn(),
  officeFindUnique: vi.fn(),
}));

vi.mock('../../prisma', () => ({
  prisma: {
    accountDrive: { findMany: m.driveFindMany, count: m.driveCount, update: m.driveUpdate },
    account: {
      findUnique: m.accountFindUnique,
      findMany: m.accountFindMany,
      update: m.accountUpdate,
    },
    office: { findUnique: m.officeFindUnique },
  },
}));

import { forwardEligibleScopes, loadScope, persistDriveCursor } from '../scope';

const LEGACY_ACCOUNT = {
  name: 'Acme',
  driveFolderId: 'folder-legacy',
  driveBootstrapCursor: new Date('2024-03-01T00:00:00Z'),
  driveBootstrapCompletedAt: null,
  driveForwardCursorAt: null,
  driveStructureClassification: null,
};

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.officeFindUnique.mockResolvedValue({ name: 'London' });
});

describe('loadScope', () => {
  it("an office's drives, oldest first, with their own state", async () => {
    m.driveFindMany.mockResolvedValue([
      {
        id: 'd1',
        driveFolderId: 'folder-1',
        name: 'LON-Tanqueray',
        bootstrapCursor: new Date('2024-03-02T00:00:00Z'),
        bootstrapCompletedAt: null,
        forwardCursorAt: null,
        structureClassification: null,
      },
    ]);
    m.driveCount.mockResolvedValue(2);

    const scope = await loadScope('acc-1', 'office-lon');

    expect(m.driveFindMany.mock.calls[0]![0].where).toEqual({
      accountId: 'acc-1',
      officeId: 'office-lon',
    });
    expect(scope).toMatchObject({
      officeId: 'office-lon',
      officeName: 'London',
      drives: [{ id: 'd1', folderId: 'folder-1', bootstrapCursor: '2024-03-02' }],
    });
    expect(m.accountFindUnique).not.toHaveBeenCalled();
  });

  it('an account not yet moved is one global scope on its legacy column', async () => {
    m.driveFindMany.mockResolvedValue([]);
    m.driveCount.mockResolvedValue(0);
    m.accountFindUnique.mockResolvedValue(LEGACY_ACCOUNT);

    const scope = await loadScope('acc-1', null);

    expect(scope.drives).toEqual([
      expect.objectContaining({
        id: null,
        folderId: 'folder-legacy',
        bootstrapCursor: '2024-03-01',
      }),
    ]);
  });

  it('once moved, the legacy column is no drive of any scope', async () => {
    m.driveFindMany.mockResolvedValue([]); // no global drive
    m.driveCount.mockResolvedValue(1); // but an office drive exists

    const scope = await loadScope('acc-1', null);

    expect(scope.drives).toEqual([]);
    expect(m.accountFindUnique).not.toHaveBeenCalled();
  });
});

describe('persistDriveCursor', () => {
  it("writes a drive's own row, or the account's columns for a legacy drive", async () => {
    const drive = {
      id: 'd1',
      folderId: 'f',
      name: 'n',
      bootstrapCursor: null,
      bootstrapCompletedAt: null,
      forwardCursorAt: null,
      structureClassification: null,
    };
    await persistDriveCursor('acc-1', drive, '2024-03-02', false);
    await persistDriveCursor('acc-1', { ...drive, id: null }, '2024-03-02', true);

    expect(m.driveUpdate.mock.calls[0]![0]).toMatchObject({
      where: { id: 'd1' },
      data: { bootstrapCursor: new Date('2024-03-02T00:00:00Z') },
    });
    expect(m.accountUpdate.mock.calls[0]![0]).toMatchObject({
      where: { id: 'acc-1' },
      select: { id: true },
      data: { driveBootstrapCursor: new Date('2024-03-02T00:00:00Z') },
    });
    expect(m.accountUpdate.mock.calls[0]![0].data.driveBootstrapCompletedAt).toBeInstanceOf(Date);
    expect(drive.bootstrapCursor).toBe('2024-03-02');
  });
});

describe('forwardEligibleScopes', () => {
  it('a scope runs once every drive of it has finished its bootstrap', async () => {
    const done = new Date();
    m.driveFindMany.mockResolvedValue([
      { accountId: 'a1', officeId: 'lon', bootstrapCompletedAt: done },
      { accountId: 'a1', officeId: 'lon', bootstrapCompletedAt: null },
      { accountId: 'a1', officeId: 'nyc', bootstrapCompletedAt: done },
      { accountId: 'a1', officeId: null, bootstrapCompletedAt: done },
    ]);
    m.accountFindMany.mockResolvedValue([{ id: 'a1' }, { id: 'a2' }]);

    expect(await forwardEligibleScopes()).toEqual([
      { accountId: 'a1', officeId: 'nyc' },
      { accountId: 'a1', officeId: null },
      // a2 is not yet moved: one global scope on its legacy drive.
      { accountId: 'a2', officeId: null },
    ]);
  });
});
