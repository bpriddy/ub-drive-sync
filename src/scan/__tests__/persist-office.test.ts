/**
 * persistTarget for an office's scope (gcp-universal-backend D48,
 * ub-drive-sync#101): the office's record is written, never the global one;
 * a field a person set last is left alone; every change row names the office;
 * a new campaign found in an office's drive is shared identity, with its
 * fields and markdown on that office's record.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EntityCtx } from '../batch-types';
import type { ValidatedChange } from '../persist';

vi.hoisted(() => {
  process.env.DATABASE_URL ??= 'postgres://test/test';
});

const m = vi.hoisted(() => {
  const tx = {
    account: { update: vi.fn() },
    campaign: { update: vi.fn() },
    accountOffice: { upsert: vi.fn() },
    campaignOffice: { upsert: vi.fn() },
    accountChange: { create: vi.fn() },
    campaignChange: { create: vi.fn() },
  };
  return {
    tx,
    prisma: {
      $transaction: vi.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
      accountChange: { findMany: vi.fn() },
      campaignChange: { findMany: vi.fn() },
      driveChangeProposal: { findMany: vi.fn(async () => []) },
      campaign: { findFirst: vi.fn(), create: vi.fn() },
      campaignPiece: { findFirst: vi.fn(async () => null) },
    },
  };
});

vi.mock('../../prisma', () => ({ prisma: m.prisma }));
vi.mock('../../ai', () => ({ parseLlmJson: vi.fn(), runPreset: vi.fn() }));

import { persistTarget } from '../persist';
import { DRIVE_SYNC_SYSTEM_STAFF_ID } from '../../drive/heal';

const NYC = 'office-nyc';
const ctx = { type: 'account', id: 'acc-1', accountId: 'acc-1', officeId: NYC } as EntityCtx;

function change(field: string, column: string, value: string): ValidatedChange {
  return {
    field,
    spec: { entityColumn: column, changeKind: 'text' },
    validatedValue: value,
    previousValue: null,
    proposedValueRaw: value,
    confidence: 0.9,
    reasoning: null,
    sourceFileIds: [],
  } as ValidatedChange;
}

beforeEach(() => {
  for (const group of [m.tx, m.prisma]) {
    for (const model of Object.values(group)) {
      if (typeof model === 'function') continue;
      for (const fn of Object.values(model as Record<string, ReturnType<typeof vi.fn>>)) {
        fn.mockClear();
      }
    }
  }
  m.prisma.accountChange.findMany.mockResolvedValue([]);
  m.prisma.campaignChange.findMany.mockResolvedValue([]);
});

const accountTarget = {
  entityType: 'account' as const,
  entityName: 'Acme',
  entityStatus: 'account' as const,
  entityId: 'acc-1',
  campaignFolderId: null,
  campaignFolderPath: null,
};

describe("an office's account record", () => {
  it("writes the office's row and change rows naming the office, never the account", async () => {
    await persistTarget({
      target: accountTarget,
      ctx,
      validatedChanges: [change('status', 'status', 'active')],
      synthesizedMarkdown: 'nyc status',
      synthesizedSensitiveMarkdown: null,
    });

    expect(m.tx.account.update).not.toHaveBeenCalled();
    expect(m.tx.accountOffice.upsert.mock.calls[0]![0].update).toEqual({
      status: 'active',
      statusMarkdown: 'nyc status',
    });
    expect(
      m.tx.accountChange.create.mock.calls.map(([a]) => [a.data.property, a.data.officeId]),
    ).toEqual([
      ['status', NYC],
      ['status_markdown', NYC],
    ]);
  });

  it('leaves a field a person set last, and still writes the rest', async () => {
    m.prisma.accountChange.findMany.mockResolvedValue([
      { id: 'c1', property: 'primary_contact_name', changedBy: 'staff-person' },
    ]);

    await persistTarget({
      target: accountTarget,
      ctx,
      validatedChanges: [
        change('primary_contact_name', 'primaryContactName', 'Dana'),
        change('status', 'status', 'active'),
      ],
      synthesizedMarkdown: 'nyc status',
      synthesizedSensitiveMarkdown: null,
    });

    expect(m.tx.accountOffice.upsert.mock.calls[0]![0].update).toEqual({
      status: 'active',
      statusMarkdown: 'nyc status',
    });
    expect(m.tx.accountChange.create.mock.calls.map(([a]) => a.data.property)).toEqual([
      'status',
      'status_markdown',
    ]);
  });

  it("overwrites Drive sync's own earlier value", async () => {
    m.prisma.accountChange.findMany.mockResolvedValue([
      { id: 'c1', property: 'primary_contact_name', changedBy: DRIVE_SYNC_SYSTEM_STAFF_ID },
    ]);

    await persistTarget({
      target: accountTarget,
      ctx,
      validatedChanges: [change('primary_contact_name', 'primaryContactName', 'Dana')],
      synthesizedMarkdown: 'md',
      synthesizedSensitiveMarkdown: null,
    });

    expect(m.tx.accountOffice.upsert.mock.calls[0]![0].update).toMatchObject({
      primaryContactName: 'Dana',
    });
  });

  it('skips industry: an office does not keep it', async () => {
    await persistTarget({
      target: accountTarget,
      ctx,
      validatedChanges: [change('industry', 'industry', 'Autos')],
      synthesizedMarkdown: 'md',
      synthesizedSensitiveMarkdown: null,
    });

    expect(m.tx.accountOffice.upsert.mock.calls[0]![0].update).toEqual({ statusMarkdown: 'md' });
    expect(m.tx.account.update).not.toHaveBeenCalled();
  });
});

describe("a new campaign from an office's drive", () => {
  it('is created as identity only; its fields and markdown go on the office record', async () => {
    m.prisma.campaign.findFirst.mockResolvedValue(null);
    m.prisma.campaign.create.mockResolvedValue({ id: 'camp-new' });

    await persistTarget({
      target: {
        entityType: 'campaign',
        entityName: 'Spring',
        entityStatus: 'new',
        entityId: null,
        campaignFolderId: 'folder-spring',
        campaignFolderPath: 'Acme / 2026 / Spring',
      },
      ctx,
      validatedChanges: [change('status', 'status', 'live')],
      synthesizedMarkdown: 'nyc spring',
      synthesizedSensitiveMarkdown: null,
    });

    expect(m.prisma.campaign.create.mock.calls[0]![0].data).toEqual({
      name: 'Spring',
      accountId: 'acc-1',
      createdBy: DRIVE_SYNC_SYSTEM_STAFF_ID,
      driveFolderId: 'folder-spring',
      driveFolderPath: 'Acme / 2026 / Spring',
    });
    expect(m.tx.campaignOffice.upsert.mock.calls[0]![0]).toMatchObject({
      where: { campaignId_officeId: { campaignId: 'camp-new', officeId: NYC } },
      update: { status: 'live', statusMarkdown: 'nyc spring' },
    });
    expect(m.tx.campaign.update).not.toHaveBeenCalled();
  });
});
