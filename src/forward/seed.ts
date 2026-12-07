/**
 * forward/seed.ts — one-shot historical edit-stats seed (design Q3).
 *
 * Replays windowed Activity queries back ~1 year (the probe-verified
 * retention horizon on the test account; older events don't exist server-side) and
 * upserts the same per-(file, day, actor) tallies the forward driver
 * maintains from now on. Stats only — no scanning, no proposals, no
 * cursor movement. Idempotent: re-running recomputes identical counts.
 *
 * Invoked via `main.ts seed-edit-stats [--account-id X]`, once per
 * account at validation time.
 */

import { prisma } from '../prisma';
import { accountFolderIds } from '../drive/scope';
import { log, rule } from '../scan/output';
import { queryActivityWindow, foldEvents } from './activity';
import { resolveActors } from './people';
import crypto from 'node:crypto';
import { writeRunEditStats } from './stats';

/**
 * The mode's arguments, `[--account-id X | --account-id=X]`. Strict, like
 * refresh-snapshots: before this parser the flag was silently dropped and the
 * mode seeded EVERY account, and seed windows are additive (each one is a new
 * synthetic run), so a repeated or parallel run multiplies the tallies.
 */
export function parseSeedEditStatsArgs(args: readonly string[]): { accountId?: string } {
  const out: { accountId?: string } = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let value: string | undefined;
    if (arg.startsWith('--account-id=')) value = arg.slice('--account-id='.length);
    else if (arg === '--account-id') value = args[++i];
    else throw new Error(`mode=seed-edit-stats: unknown argument ${arg}`);
    if (!value || value.startsWith('--')) {
      throw new Error('mode=seed-edit-stats: --account-id needs a value');
    }
    out.accountId = value;
  }
  return out;
}

export interface SeedEditStatsResult {
  accounts: number;
  windows: number;
  events: number;
  statRows: number;
}

export async function seedEditStats(args: {
  accountId?: string;
  daysBack?: number;
  windowDays?: number;
}): Promise<SeedEditStatsResult> {
  const daysBack = args.daysBack ?? 365;
  const windowDays = args.windowDays ?? 30;

  // Every drive of each account (D48): its account_drives, or the legacy
  // drive_folder_id of an account not yet moved.
  const accounts = await prisma.account.findMany({
    where: {
      OR: [{ driveFolderId: { not: null } }, { drives: { some: {} } }],
      ...(args.accountId ? { id: args.accountId } : {}),
    },
    select: { id: true, name: true },
  });

  const result: SeedEditStatsResult = { accounts: 0, windows: 0, events: 0, statRows: 0 };
  const now = Date.now();

  for (const account of accounts) {
    result.accounts++;
    log('');
    log(rule(`Seed edit stats: ${account.name}  (~${daysBack}d back, ${windowDays}d windows)`));

    for (let offset = daysBack; offset > 0; offset -= windowDays) {
      const fromIso = new Date(now - offset * 86_400_000).toISOString();
      const toIso = new Date(now - Math.max(0, offset - windowDays) * 86_400_000).toISOString();
      const events = [];
      for (const folderId of await accountFolderIds(account.id)) {
        events.push(...(await queryActivityWindow(folderId, fromIso, toIso)));
      }
      result.windows++;
      result.events += events.length;
      if (events.length === 0) continue;

      const folded = foldEvents(events);
      const actorEmailBy = await resolveActors(folded.actorResources);
      // Run framing: each seed window is a synthetic "run" dated by its
      // window end. Re-seeding with the same windows produces new run
      // ids — TRUNCATE first (the migration does) or accept additive
      // re-seeds only after a wipe; forward runs are unaffected either
      // way (they own their queue-row ids).
      const windowRows = await writeRunEditStats({
        accountId: account.id,
        syncRunId: crypto.randomUUID(),
        day: toIso.slice(0, 10),
        tallies: folded.editTallies,
        actorEmailBy,
      });
      result.statRows += windowRows;
      log(
        `  ${fromIso.slice(0, 10)} → ${toIso.slice(0, 10)}: ${events.length} event(s) → ${windowRows} stat row(s)`,
      );
    }
  }

  log('');
  log(
    rule(
      `Seed done — ${result.accounts} account(s), ${result.windows} window(s), ${result.events} event(s), ${result.statRows} stat row(s)`,
    ),
  );
  return result;
}
