/**
 * A sync scope: one account and one office, or the account's global drives
 * (gcp-universal-backend D48, ub-drive-sync#100).
 *
 * An account can have several client drives (`account_drives`), each with an
 * office, or none: a drive with no office is global. A run scans one scope:
 * all of that office's drives (or all the global ones) as one timeline, and
 * writes that office's record (or the global one, the account's and
 * campaigns' own columns). Structure and sync state stay per drive.
 *
 * Until an account's drives are moved to `account_drives` (#321), an account
 * with none there but `accounts.drive_folder_id` set has one global drive
 * whose state is the account's own drive_* columns: a legacy drive, `id`
 * null. That keeps every account syncing exactly as before the move.
 */

import { Prisma } from '@prisma/client';
import { prisma } from '../prisma';
import {
  decodeBootstrapFilesCache,
  encodeBootstrapFilesCache,
  ymdFromDate,
} from '../backfill/days';
import type { BootstrapFilesCache, StructureCache } from '../backfill/days';

export interface ScopeDrive {
  /** account_drives.id; null for a legacy drive (the account's own columns). */
  id: string | null;
  folderId: string;
  /** The drive's name in Drive, for logs. */
  name: string;
  /** Last processed day, YYYY-MM-DD, or null. */
  bootstrapCursor: string | null;
  bootstrapCompletedAt: Date | null;
  forwardCursorAt: Date | null;
  structureClassification: unknown;
}

export interface SyncScope {
  accountId: string;
  /** The office whose record this scope writes; null: the global record. */
  officeId: string | null;
  officeName: string | null;
  drives: ScopeDrive[];
}

/** One scope's key, for logs and queue rows. */
export const scopeLabel = (s: Pick<SyncScope, 'officeName' | 'officeId'>): string =>
  s.officeId ? (s.officeName ?? s.officeId) : 'global';

/**
 * The drives of an account's scope, oldest first. `officeId` null loads the
 * global drives, or the legacy drive of an account with no account_drives.
 */
export async function loadScope(accountId: string, officeId: string | null): Promise<SyncScope> {
  const [drives, office, anyDrive] = await Promise.all([
    prisma.accountDrive.findMany({
      where: { accountId, officeId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        driveFolderId: true,
        name: true,
        bootstrapCursor: true,
        bootstrapCompletedAt: true,
        forwardCursorAt: true,
        structureClassification: true,
      },
    }),
    officeId
      ? prisma.office.findUnique({ where: { id: officeId }, select: { name: true } })
      : Promise.resolve(null),
    prisma.accountDrive.count({ where: { accountId } }),
  ]);
  const scope: SyncScope = {
    accountId,
    officeId,
    officeName: office?.name ?? null,
    drives: drives.map((d) => ({
      id: d.id,
      folderId: d.driveFolderId,
      name: d.name ?? d.driveFolderId,
      bootstrapCursor: ymdFromDate(d.bootstrapCursor),
      bootstrapCompletedAt: d.bootstrapCompletedAt,
      forwardCursorAt: d.forwardCursorAt,
      structureClassification: d.structureClassification,
    })),
  };
  if (officeId === null && anyDrive === 0) {
    const a = await prisma.account.findUnique({
      where: { id: accountId },
      select: {
        name: true,
        driveFolderId: true,
        driveBootstrapCursor: true,
        driveBootstrapCompletedAt: true,
        driveForwardCursorAt: true,
        driveStructureClassification: true,
      },
    });
    if (a?.driveFolderId) {
      scope.drives.push({
        id: null,
        folderId: a.driveFolderId,
        name: a.name,
        bootstrapCursor: ymdFromDate(a.driveBootstrapCursor),
        bootstrapCompletedAt: a.driveBootstrapCompletedAt,
        forwardCursorAt: a.driveForwardCursorAt,
        structureClassification: a.driveStructureClassification,
      });
    }
  }
  return scope;
}

/** Every scope of an account that has a drive: one per office, plus global. */
export async function listScopes(accountId: string): Promise<Array<{ officeId: string | null }>> {
  const rows = await prisma.accountDrive.findMany({
    where: { accountId },
    distinct: ['officeId'],
    select: { officeId: true },
  });
  if (rows.length > 0) return rows.map((r) => ({ officeId: r.officeId }));
  const a = await prisma.account.findUnique({
    where: { id: accountId },
    select: { driveFolderId: true },
  });
  return a?.driveFolderId ? [{ officeId: null }] : [];
}

/** Every Drive folder id of an account: its drives, and the legacy column. */
export async function accountFolderIds(accountId: string): Promise<string[]> {
  const [drives, a] = await Promise.all([
    prisma.accountDrive.findMany({ where: { accountId }, select: { driveFolderId: true } }),
    prisma.account.findUnique({ where: { id: accountId }, select: { driveFolderId: true } }),
  ]);
  const ids = new Set(drives.map((d) => d.driveFolderId));
  if (a?.driveFolderId) ids.add(a.driveFolderId);
  return [...ids];
}

// ── Per-drive state ──────────────────────────────────────────────────────────
//
// RETURNING only the id on account updates: by default Prisma reads back
// every column, drive_bootstrap_files included (~19 MiB on a large drive).

async function writeDrive(
  accountId: string,
  drive: ScopeDrive,
  drives: Prisma.AccountDriveUpdateInput,
  legacy: Prisma.AccountUpdateInput,
): Promise<void> {
  if (drive.id) {
    await prisma.accountDrive.update({
      where: { id: drive.id },
      select: { id: true },
      data: drives,
    });
  } else {
    await prisma.account.update({ where: { id: accountId }, select: { id: true }, data: legacy });
  }
}

/**
 * A drive's bootstrap cursor; with `completed`, its bootstrap is done and its
 * files cache is freed. Structure classification stays for forward sync.
 */
export async function persistDriveCursor(
  accountId: string,
  drive: ScopeDrive,
  ymd: string,
  completed: boolean,
): Promise<void> {
  const cursor = new Date(`${ymd}T00:00:00Z`);
  const now = new Date();
  await writeDrive(
    accountId,
    drive,
    {
      bootstrapCursor: cursor,
      lastRunAt: now,
      ...(completed ? { bootstrapCompletedAt: now, bootstrapFiles: Prisma.JsonNull } : {}),
    },
    {
      driveBootstrapCursor: cursor,
      driveLastRunAt: now,
      ...(completed
        ? { driveBootstrapCompletedAt: now, driveBootstrapFiles: Prisma.JsonNull }
        : {}),
    },
  );
  drive.bootstrapCursor = ymd;
  if (completed) drive.bootstrapCompletedAt = now;
}

export async function persistDriveStructure(
  accountId: string,
  drive: ScopeDrive,
  cache: StructureCache,
): Promise<void> {
  const json = cache as unknown as Prisma.InputJsonValue;
  await writeDrive(
    accountId,
    drive,
    { structureClassification: json },
    { driveStructureClassification: json },
  );
  drive.structureClassification = cache;
}

/** A drive's files cache; read only by the bootstrap path (it grows with the drive). */
export async function loadDriveFiles(
  accountId: string,
  drive: ScopeDrive,
): Promise<BootstrapFilesCache | null> {
  const raw = drive.id
    ? (
        await prisma.accountDrive.findUnique({
          where: { id: drive.id },
          select: { bootstrapFiles: true },
        })
      )?.bootstrapFiles
    : (
        await prisma.account.findUnique({
          where: { id: accountId },
          select: { driveBootstrapFiles: true },
        })
      )?.driveBootstrapFiles;
  return decodeBootstrapFilesCache(raw ?? null);
}

export async function persistDriveFiles(
  accountId: string,
  drive: ScopeDrive,
  cache: BootstrapFilesCache,
): Promise<void> {
  const json = encodeBootstrapFilesCache(cache) as unknown as Prisma.InputJsonValue;
  await writeDrive(accountId, drive, { bootstrapFiles: json }, { driveBootstrapFiles: json });
}

/** A drive's forward cursor, and when it last synced. */
export async function persistDriveForwardCursor(
  accountId: string,
  drive: ScopeDrive,
  at: Date,
): Promise<void> {
  const now = new Date();
  await writeDrive(
    accountId,
    drive,
    { forwardCursorAt: at, lastSyncedAt: now },
    { driveForwardCursorAt: at, driveLastSyncedAt: now },
  );
  drive.forwardCursorAt = at;
}

/**
 * The scopes forward sync runs: each account's office (or global drives)
 * whose every drive has finished its bootstrap, and each account not yet
 * moved to account_drives whose legacy drive has.
 */
export async function forwardEligibleScopes(): Promise<
  Array<{ accountId: string; officeId: string | null }>
> {
  const drives = await prisma.accountDrive.findMany({
    select: { accountId: true, officeId: true, bootstrapCompletedAt: true },
  });
  const scopes = new Map<string, { accountId: string; officeId: string | null; done: boolean }>();
  for (const d of drives) {
    const key = `${d.accountId}:${d.officeId ?? ''}`;
    const sc = scopes.get(key) ?? { accountId: d.accountId, officeId: d.officeId, done: true };
    sc.done &&= d.bootstrapCompletedAt !== null;
    scopes.set(key, sc);
  }
  const moved = new Set(drives.map((d) => d.accountId));
  const legacy = await prisma.account.findMany({
    where: { driveFolderId: { not: null }, driveBootstrapCompletedAt: { not: null } },
    select: { id: true },
  });
  return [
    ...[...scopes.values()]
      .filter((sc) => sc.done)
      .map(({ accountId, officeId }) => ({ accountId, officeId })),
    ...legacy.filter((a) => !moved.has(a.id)).map((a) => ({ accountId: a.id, officeId: null })),
  ];
}
