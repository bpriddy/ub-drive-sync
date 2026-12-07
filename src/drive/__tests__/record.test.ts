/**
 * Which record a scan writes (gcp-universal-backend D48, ub-drive-sync#101),
 * and sync never overriding a person's value.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

// config.ts validates the environment on import; heal pulls it in.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

const m = vi.hoisted(() => ({
  accountUpdate: vi.fn(),
  campaignUpdate: vi.fn(),
  accountOfficeUpsert: vi.fn(),
  campaignOfficeUpsert: vi.fn(),
  accountChangeFindMany: vi.fn(),
  campaignChangeFindMany: vi.fn(),
  proposalFindMany: vi.fn(),
  accountOfficeFindUnique: vi.fn(),
  campaignOfficeFindMany: vi.fn(),
}));

vi.mock('../../prisma', () => ({
  prisma: {
    accountChange: { findMany: m.accountChangeFindMany },
    campaignChange: { findMany: m.campaignChangeFindMany },
    driveChangeProposal: { findMany: m.proposalFindMany },
    accountOffice: { findUnique: m.accountOfficeFindUnique },
    campaignOffice: { findMany: m.campaignOfficeFindMany },
  },
}));

import {
  keptPerOffice,
  personSetFields,
  readAccountRecord,
  readCampaignRecords,
  writeRecord,
} from '../record';
import { DRIVE_SYNC_SYSTEM_STAFF_ID } from '../heal';

const tx = {
  account: { update: m.accountUpdate },
  campaign: { update: m.campaignUpdate },
  accountOffice: { upsert: m.accountOfficeUpsert },
  campaignOffice: { upsert: m.campaignOfficeUpsert },
} as never;

const PERSON = 'staff-person';
const NYC = 'office-nyc';

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  m.proposalFindMany.mockResolvedValue([]);
});

describe('writeRecord', () => {
  it("an office's write goes to its own row, created when missing", async () => {
    await writeRecord(tx, 'account', 'acc-1', NYC, { notes: 'x', statusMarkdown: 'md' });

    expect(m.accountOfficeUpsert).toHaveBeenCalledWith({
      where: { accountId_officeId: { accountId: 'acc-1', officeId: NYC } },
      create: { accountId: 'acc-1', officeId: NYC, notes: 'x', statusMarkdown: 'md' },
      update: { notes: 'x', statusMarkdown: 'md' },
    });
    expect(m.accountUpdate).not.toHaveBeenCalled();
  });

  it('drops a column an office does not keep, and never writes it elsewhere', async () => {
    await writeRecord(tx, 'account', 'acc-1', NYC, { industry: 'Autos', notes: 'x' });

    expect(m.accountOfficeUpsert.mock.calls[0]![0].update).toEqual({ notes: 'x' });
    expect(m.accountUpdate).not.toHaveBeenCalled();
  });

  it("the global scope writes the campaign's own columns", async () => {
    await writeRecord(tx, 'campaign', 'camp-1', null, { status: 'live' });

    expect(m.campaignUpdate).toHaveBeenCalledWith({
      where: { id: 'camp-1' },
      data: { status: 'live' },
    });
    expect(m.campaignOfficeUpsert).not.toHaveBeenCalled();
  });

  it('keeps per office every campaign field, and all account fields but industry', () => {
    for (const c of ['status', 'budget', 'awardedAt', 'liveAt', 'endsAt']) {
      expect(keptPerOffice('campaign', c)).toBe(true);
    }
    expect(keptPerOffice('account', 'industry')).toBe(false);
    expect(keptPerOffice('account', 'primaryContactName')).toBe(true);
  });
});

describe('reading a record', () => {
  it("an office reads its own row, with the account's industry", async () => {
    m.accountOfficeFindUnique.mockResolvedValue({
      status: 'active',
      accountExecStaffId: null,
      primaryContactName: 'Dana',
      primaryContactEmail: null,
      notes: null,
      statusMarkdown: 'nyc md',
      statusSensitiveMarkdown: null,
    });

    const view = await readAccountRecord(
      {
        id: 'acc-1',
        industry: 'Autos',
        status: 'inactive',
        accountExecStaffId: null,
        primaryContactName: 'Global',
        primaryContactEmail: null,
        notes: null,
        statusMarkdown: 'global md',
        statusSensitiveMarkdown: null,
      },
      NYC,
    );

    expect(view.statusMarkdown).toBe('nyc md');
    expect(view.state).toMatchObject({
      industry: 'Autos',
      status: 'active',
      primary_contact_name: 'Dana',
    });
  });

  it('a campaign the office has no record of reads as empty', async () => {
    m.campaignOfficeFindMany.mockResolvedValue([]);

    const views = await readCampaignRecords(
      [
        {
          id: 'camp-1',
          status: 'live',
          budget: null,
          awardedAt: null,
          liveAt: null,
          endsAt: null,
          statusMarkdown: 'global md',
          statusSensitiveMarkdown: null,
        },
      ],
      NYC,
    );

    expect(views.get('camp-1')).toEqual({
      state: { status: null, budget: null, awarded_at: null, live_at: null, ends_at: null },
      statusMarkdown: null,
      statusSensitiveMarkdown: null,
    });
  });
});

describe('personSetFields', () => {
  const row = (id: string, property: string, changedBy: string) => ({ id, property, changedBy });

  it("names a field whose latest change was a person's own edit", async () => {
    m.accountChangeFindMany.mockResolvedValue([
      row('c2', 'notes', PERSON),
      row('c1', 'notes', DRIVE_SYNC_SYSTEM_STAFF_ID),
    ]);

    expect(await personSetFields('account', 'acc-1', NYC, ['notes'])).toEqual(new Set(['notes']));
    expect(m.accountChangeFindMany.mock.calls[0]![0].where).toEqual({
      accountId: 'acc-1',
      officeId: NYC,
      property: { in: ['notes'] },
    });
  });

  it("not one whose latest change was Drive sync's", async () => {
    m.accountChangeFindMany.mockResolvedValue([
      row('c2', 'notes', DRIVE_SYNC_SYSTEM_STAFF_ID),
      row('c1', 'notes', PERSON),
    ]);

    expect(await personSetFields('account', 'acc-1', NYC, ['notes'])).toEqual(new Set());
  });

  it('not one a reviewer applied from a proposal', async () => {
    m.campaignChangeFindMany.mockResolvedValue([row('c3', 'status', PERSON)]);
    m.proposalFindMany.mockResolvedValue([{ appliedChangeId: 'c3' }]);

    expect(await personSetFields('campaign', 'camp-1', null, ['status'])).toEqual(new Set());
  });
});
