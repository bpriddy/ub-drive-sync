// Part of the backfill engine (see index.ts). Extracted verbatim from the
// former scripts/backfill.ts monolith — behavior-preserving reorganization.
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import { readAccountRecord, readCampaignRecords } from '../drive/record';
import { loadScope, scopeLabel } from '../drive/scope';
import type { EntityCtx } from '../scan/batch-types';
import type { Args } from './args';

export type { EntityCtx } from '../scan/batch-types';

// ── Entity ───────────────────────────────────────────────────────────────────

/**
 * Every Account scalar EXCEPT drive_bootstrap_files. That column is the files
 * cache — one JSONB that grows with the drive (~19 MiB at 26k files) — and it
 * must not ride along with every loadEntity call: structure-only and forward
 * runs never use it, and the bootstrap path reads it lazily through
 * loadBootstrapFilesCache (days.ts).
 *
 * Prisma 5's `omit` is a preview feature that has to be enabled in the
 * generator block, which lives in the shared gub-schemas package, so this
 * selects the complement instead. It is derived from the generated scalar
 * enum, not typed out: a column added to Account later is then loaded
 * automatically, where a hand-written list would silently stop loading it.
 */
const ACCOUNT_SCALARS_WITHOUT_FILES_CACHE = Object.fromEntries(
  Object.values(Prisma.AccountScalarFieldEnum)
    .filter((field) => field !== 'driveBootstrapFiles')
    .map((field) => [field, true] as const),
) as { [K in Exclude<Prisma.AccountScalarFieldEnum, 'driveBootstrapFiles'>]: true };

const ACCOUNT_CTX_SELECT = {
  ...ACCOUNT_SCALARS_WITHOUT_FILES_CACHE,
  owner: { select: { id: true, email: true } },
} satisfies Prisma.AccountSelect;

export async function loadEntity(args: Args): Promise<EntityCtx> {
  const officeId = args.officeId ?? null;
  if (args.accountId) {
    const a = await prisma.account.findUniqueOrThrow({
      where: { id: args.accountId },
      select: ACCOUNT_CTX_SELECT,
    });
    // The drives this scope walks as one timeline (D48): the office's, or
    // the global ones (the legacy drive_folder_id until the account's
    // drives are moved to account_drives).
    const scope = await loadScope(a.id, officeId);
    const first = scope.drives[0];
    if (!first) {
      throw new Error(`Account ${a.name} has no ${scopeLabel(scope)} drive to scan`);
    }
    const record = await readAccountRecord(a, officeId);
    return {
      type: 'account',
      id: a.id,
      name: a.name,
      folderId: first.folderId,
      accountId: a.id,
      accountFolderId: first.folderId,
      officeId,
      scope,
      accountState: record.state,
      accountName: a.name,
      campaignName: null,
      campaignState: null,
      statusMarkdown: record.statusMarkdown,
      statusSensitiveMarkdown: record.statusSensitiveMarkdown,
      driveBootstrapCursor: first.bootstrapCursor,
      driveStructureClassification: first.structureClassification,
      reviewerEmail: a.owner?.email ?? null,
      reviewerStaffId: a.owner?.id ?? null,
    };
  }
  const c = await prisma.campaign.findUniqueOrThrow({
    where: { id: args.campaignId! },
    include: { account: { select: ACCOUNT_CTX_SELECT } },
  });
  if (!c.driveFolderId) throw new Error(`Campaign ${c.name} has no drive_folder_id`);
  // A campaign scan reads and writes the office's records too; its cursor and
  // structure cache are the scope's first drive's, as they were the account's.
  const scope = await loadScope(c.account.id, officeId);
  const first = scope.drives[0] ?? null;
  const [accountRecord, campaignRecords] = await Promise.all([
    readAccountRecord(c.account, officeId),
    readCampaignRecords([c], officeId),
  ]);
  const campaignRecord = campaignRecords.get(c.id)!;
  return {
    type: 'campaign',
    id: c.id,
    name: c.name,
    folderId: c.driveFolderId,
    accountId: c.account.id,
    accountFolderId: first?.folderId ?? c.account.driveFolderId ?? null,
    officeId,
    scope,
    accountState: accountRecord.state,
    accountName: c.account.name,
    campaignName: c.name,
    campaignState: campaignRecord.state,
    statusMarkdown: campaignRecord.statusMarkdown,
    statusSensitiveMarkdown: campaignRecord.statusSensitiveMarkdown,
    driveBootstrapCursor: first?.bootstrapCursor ?? null,
    driveStructureClassification: first?.structureClassification ?? null,
    reviewerEmail: c.account.owner?.email ?? null,
    reviewerStaffId: c.account.owner?.id ?? null,
  };
}
