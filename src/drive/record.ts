/**
 * Which record a scan reads and writes (gcp-universal-backend D48,
 * ub-drive-sync#101). Mirrors UB's drive.office-record.ts.
 *
 * A scope with an office reads and writes that office's own record of an
 * account or campaign: its `account_offices` or `campaign_offices` row. The
 * global scope (no office) reads and writes the account's and campaign's own
 * columns. Nothing from an office's drive is written to the global record,
 * and nothing is copied between records.
 *
 * Sync never overrides a person's value: personSetFields() names the fields
 * whose latest change on a record was a person's own edit.
 */

import type { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import {
  buildAccountCurrentState,
  buildCampaignCurrentState,
  type AccountCurrentState,
  type CampaignCurrentState,
} from './schema';

/**
 * The Drive Sync system staff row (seeded in UB). Defined here, as in
 * backfill-queue.ts and campaign-merge.ts, so this module does not pull in
 * config through heal.ts.
 */
const DRIVE_SYNC_SYSTEM_STAFF_ID = 'dcd5d8e3-0000-4000-a000-000000000001';

export type RecordEntityType = 'account' | 'campaign';

/** The interactive-transaction client of the prisma singleton. */
type Tx = Parameters<Parameters<(typeof prisma)['$transaction']>[0]>[0];

/**
 * Account columns an office keeps. `industry` is a fact about the client
 * everywhere: only a person or a global drive sets it.
 */
const OFFICE_ACCOUNT_COLUMNS = new Set([
  'status',
  'accountExecStaffId',
  'primaryContactName',
  'primaryContactEmail',
  'notes',
]);
const OFFICE_CAMPAIGN_COLUMNS = new Set(['status', 'budget', 'awardedAt', 'liveAt', 'endsAt']);
const MARKDOWN_COLUMNS = new Set(['statusMarkdown', 'statusSensitiveMarkdown']);

/** Whether an office's record of `entityType` keeps `column`. */
export function keptPerOffice(entityType: RecordEntityType, column: string): boolean {
  if (MARKDOWN_COLUMNS.has(column)) return true;
  return (entityType === 'account' ? OFFICE_ACCOUNT_COLUMNS : OFFICE_CAMPAIGN_COLUMNS).has(column);
}

export interface RecordView<S> {
  state: S;
  statusMarkdown: string | null;
  statusSensitiveMarkdown: string | null;
}

type AccountRow = Parameters<typeof buildAccountCurrentState>[0] & {
  statusMarkdown: string | null;
  statusSensitiveMarkdown: string | null;
};

/**
 * The account record a scope reads: the office's (its columns, with the
 * account's industry), or the account's own.
 */
export async function readAccountRecord(
  account: AccountRow & { id: string },
  officeId: string | null,
): Promise<RecordView<AccountCurrentState>> {
  if (!officeId) {
    return {
      state: buildAccountCurrentState(account),
      statusMarkdown: account.statusMarkdown ?? null,
      statusSensitiveMarkdown: account.statusSensitiveMarkdown ?? null,
    };
  }
  const o = await prisma.accountOffice.findUnique({
    where: { accountId_officeId: { accountId: account.id, officeId } },
  });
  return {
    state: buildAccountCurrentState({
      industry: account.industry,
      status: o?.status ?? null,
      accountExecStaffId: o?.accountExecStaffId ?? null,
      primaryContactName: o?.primaryContactName ?? null,
      primaryContactEmail: o?.primaryContactEmail ?? null,
      notes: o?.notes ?? null,
    }),
    statusMarkdown: o?.statusMarkdown ?? null,
    statusSensitiveMarkdown: o?.statusSensitiveMarkdown ?? null,
  };
}

type CampaignRow = Parameters<typeof buildCampaignCurrentState>[0] & {
  id: string;
  statusMarkdown: string | null;
  statusSensitiveMarkdown: string | null;
};

/**
 * Campaign records a scope reads, by campaign id: the office's, or (no
 * office) each campaign's own. A campaign the office has no record of yet
 * reads as empty.
 */
export async function readCampaignRecords(
  campaigns: readonly CampaignRow[],
  officeId: string | null,
): Promise<Map<string, RecordView<CampaignCurrentState>>> {
  const out = new Map<string, RecordView<CampaignCurrentState>>();
  if (!officeId) {
    for (const c of campaigns) {
      out.set(c.id, {
        state: buildCampaignCurrentState(c),
        statusMarkdown: c.statusMarkdown ?? null,
        statusSensitiveMarkdown: c.statusSensitiveMarkdown ?? null,
      });
    }
    return out;
  }
  const rows = campaigns.length
    ? await prisma.campaignOffice.findMany({
        where: { officeId, campaignId: { in: campaigns.map((c) => c.id) } },
      })
    : [];
  const byCampaign = new Map(rows.map((r) => [r.campaignId, r]));
  for (const c of campaigns) {
    const o = byCampaign.get(c.id);
    out.set(c.id, {
      state: {
        ...buildCampaignCurrentState({
          status: '',
          budget: o?.budget ?? null,
          awardedAt: o?.awardedAt ?? null,
          liveAt: o?.liveAt ?? null,
          endsAt: o?.endsAt ?? null,
        }),
        status: o?.status ?? null,
      },
      statusMarkdown: o?.statusMarkdown ?? null,
      statusSensitiveMarkdown: o?.statusSensitiveMarkdown ?? null,
    });
  }
  return out;
}

/**
 * Write columns of one record: the office's row (created when missing), or
 * the account's or campaign's own. A column an office does not keep is
 * dropped for an office's record, never written elsewhere.
 */
export async function writeRecord(
  tx: Tx,
  entityType: RecordEntityType,
  entityId: string,
  officeId: string | null,
  data: Record<string, unknown>,
): Promise<void> {
  if (!officeId) {
    if (entityType === 'account') {
      await tx.account.update({
        where: { id: entityId },
        // RETURNING only the id, not drive_bootstrap_files.
        select: { id: true },
        data: data as Prisma.AccountUpdateInput,
      });
    } else {
      await tx.campaign.update({
        where: { id: entityId },
        data: data as Prisma.CampaignUpdateInput,
      });
    }
    return;
  }
  const kept = Object.fromEntries(
    Object.entries(data).filter(([column]) => keptPerOffice(entityType, column)),
  );
  if (entityType === 'account') {
    await tx.accountOffice.upsert({
      where: { accountId_officeId: { accountId: entityId, officeId } },
      create: {
        accountId: entityId,
        officeId,
        ...kept,
      } as Prisma.AccountOfficeUncheckedCreateInput,
      update: kept as Prisma.AccountOfficeUncheckedUpdateInput,
    });
  } else {
    await tx.campaignOffice.upsert({
      where: { campaignId_officeId: { campaignId: entityId, officeId } },
      create: {
        campaignId: entityId,
        officeId,
        ...kept,
      } as Prisma.CampaignOfficeUncheckedCreateInput,
      update: kept as Prisma.CampaignOfficeUncheckedUpdateInput,
    });
  }
}

/**
 * The fields (change-row property names) of one record whose current value a
 * person set: the latest change row was written by someone other than Drive
 * sync, and no Drive proposal applied it. Sync never overrides them (D48).
 */
export async function personSetFields(
  entityType: RecordEntityType,
  entityId: string,
  officeId: string | null,
  properties: readonly string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (properties.length === 0) return out;
  const where = { officeId, property: { in: [...properties] } };
  const rows =
    entityType === 'account'
      ? await prisma.accountChange.findMany({
          where: { accountId: entityId, ...where },
          orderBy: { changedAt: 'desc' },
          select: { id: true, property: true, changedBy: true },
        })
      : await prisma.campaignChange.findMany({
          where: { campaignId: entityId, ...where },
          orderBy: { changedAt: 'desc' },
          select: { id: true, property: true, changedBy: true },
        });
  const latest = new Map<string, { id: string; property: string; changedBy: string }>();
  for (const r of rows) if (!latest.has(r.property)) latest.set(r.property, r);
  const byPeople = [...latest.values()].filter((r) => r.changedBy !== DRIVE_SYNC_SYSTEM_STAFF_ID);
  if (byPeople.length === 0) return out;
  const applied = new Set(
    (
      await prisma.driveChangeProposal.findMany({
        where: { appliedChangeId: { in: byPeople.map((r) => r.id) } },
        select: { appliedChangeId: true },
      })
    ).map((p) => p.appliedChangeId),
  );
  for (const r of byPeople) if (!applied.has(r.id)) out.add(r.property);
  return out;
}
