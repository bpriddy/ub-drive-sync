/**
 * Test helper: a scan context's scope as an account not yet moved to
 * account_drives has it (D48) — one global drive whose state is the account's
 * own drive_* columns, built from the context's cursor and structure cache.
 * Writes through it land on prisma.account.update with the same columns as
 * before the scope existed.
 */
import type { EntityCtx } from '../../scan/batch-types';
import type { SyncScope } from '../../drive/scope';

type CtxWithoutScope = Omit<EntityCtx, 'scope' | 'officeId'> & Partial<Pick<EntityCtx, 'officeId'>>;

export function legacyScope(ctx: CtxWithoutScope): SyncScope {
  return {
    accountId: ctx.accountId,
    officeId: null,
    officeName: null,
    drives: [
      {
        id: null,
        folderId: ctx.accountFolderId ?? ctx.folderId,
        name: ctx.accountName,
        bootstrapCursor: ctx.driveBootstrapCursor,
        bootstrapCompletedAt: null,
        backfillLine: null,
        forwardCursorAt: null,
        structureClassification: ctx.driveStructureClassification,
      },
    ],
  };
}

/** The context with officeId null and its legacy one-drive scope. */
export function withLegacyScope(ctx: CtxWithoutScope): EntityCtx {
  return { ...ctx, officeId: ctx.officeId ?? null, scope: legacyScope(ctx) };
}
