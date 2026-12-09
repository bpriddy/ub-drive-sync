/**
 * idea-scan.ts — ideas wired into the REAL scan (the production path).
 *
 * The per-file extractor (interpret.ts) classifies every file's deck_type as
 * a byproduct of the read it already does. When a file is a pitch or
 * creative-review deck, the orchestrator calls processFileIdeas: the focused
 * idea extraction (which re-verifies the gate itself — the two calls agree by
 * design), then the account-scoped match+merge (add new facets, supersede
 * refined ones), then persistence (idea + idea_changes) — the same
 * add-and-overwrite semantics the extract-ideas harness validated on a test campaign.
 *
 * A context object carries the per-scan known-ideas cache: loaded lazily on
 * the first deck, then advanced in memory as ideas are created/merged, so
 * multiple decks in one scan collapse against each other, not just against
 * the DB. Because this runs inside the scan, it inherits the scan's delta
 * gating — an unchanged deck is never reprocessed, which is what keeps the
 * (stochastic-reword) change-log churn bounded in forward operation.
 *
 * Failure discipline: idea work must never fail the FILE — the observation
 * pipeline is the primary product. Every error is counted and swallowed.
 */

import { prisma } from '../prisma';
import { config } from '../config';
import { withDbConnection } from '../limits';
import { withAccountLock } from '../sched/account-lock';
import { accountFolderIds } from './scope';
import { logger } from '../logger';
import { extractIdeasFromFile, type ExtractedIdea } from './idea-extraction';
import { matchAndMergeIdea, type KnownIdea } from './idea-matcher';
import { facetsEqual, renderFacets } from './idea-runner';
import { DRIVE_SYNC_SYSTEM_STAFF_ID } from './heal';
import type { PerFileDeckType } from './interpret';
import type { TraversedFile } from './types';

export interface IdeaScanStats {
  /** Files classified pitch/creative_review that reached idea extraction. */
  deckFiles: number;
  ideasCreated: number;
  ideasUpdated: number;
  /** Merges that re-stated an idea with nothing new (no write). */
  ideasUnchanged: number;
  /** Files whose idea work failed (extraction, match, or persist). */
  ideaErrors: number;
}

export interface IdeaScanContext {
  /** Account root folder id — the org-scope key on idea rows. */
  accountExternalId: string;
  /**
   * Every folder id the account's ideas may carry: one per drive (D48). The
   * known set is the account's, whichever drive an idea came from.
   */
  knownExternalIds: string[];
  /** The account, when known: its every drive is added to the known set's keys. */
  accountId: string | null;
  accountName: string | null;
  /** false = dry-run: extract + match in memory, write nothing. */
  apply: boolean;
  stats: IdeaScanStats;
  /** Lazy per-scan cache of the account's ideas; advanced in memory. */
  known: KnownIdea[] | null;
  /**
   * The account's idea generation `known` was loaded at (see
   * mergeIdeaCandidates). Another scope's write moves the generation on and the
   * cache is reloaded before the next merge.
   */
  knownGen?: number;
}

// ── One idea writer per account (D54) ───────────────────────────────────────
//
// Ideas are one pool per account across its offices (D48), and the scheduler
// runs an account's office scopes at the same time. Two merges of one
// account could each miss the other's new idea and create it twice, so every
// merge of an account runs under the account's lock, and a cache loaded
// before another scope wrote is reloaded. Within one scope the accept chain
// already runs merges one at a time. The lock is held across the Gemini
// match too: match-then-create must be atomic across the offices, so an
// account's merges queue behind one another (other accounts don't wait).

const accountGen = new Map<string, number>();

/** The lock key: the account, which every office's scope shares. */
function ideaAccountKey(ctx: IdeaScanContext): string {
  return ctx.accountId ?? `folder:${ctx.accountExternalId}`;
}

export function createIdeaScanContext(args: {
  accountExternalId: string;
  /** The account's other drives' folder ids; defaults to accountExternalId alone. */
  knownExternalIds?: string[];
  accountId?: string | null;
  accountName: string | null;
  apply: boolean;
}): IdeaScanContext {
  return {
    accountExternalId: args.accountExternalId,
    knownExternalIds: [...new Set([args.accountExternalId, ...(args.knownExternalIds ?? [])])],
    accountId: args.accountId ?? null,
    accountName: args.accountName,
    apply: args.apply,
    stats: { deckFiles: 0, ideasCreated: 0, ideasUpdated: 0, ideasUnchanged: 0, ideaErrors: 0 },
    known: null,
  };
}

/**
 * Deck-gated idea EXTRACTION — the parallel-safe half of the ideas flow.
 * A pure LLM call over the file text: no known-cache reads, no DB writes,
 * so it may run concurrently across files inside one day's batch (its only
 * shared touches are stats counters, atomic on Node's single thread).
 * Returns null unless the file is a pitch / creative-review deck; 'failed'
 * when extraction errored (counted, never thrown — idea failures must not
 * fail the file's observation flow).
 */
export async function extractIdeaCandidates(
  ctx: IdeaScanContext,
  args: {
    file: TraversedFile;
    text: string;
    deckType: PerFileDeckType;
  },
): Promise<ExtractedIdea[] | 'failed' | null> {
  if (args.deckType === 'other') return null;
  ctx.stats.deckFiles += 1;
  try {
    const res = await extractIdeasFromFile({
      file: args.file,
      text: args.text,
      accountName: ctx.accountName,
    });
    return res.ideas;
  } catch (err) {
    ctx.stats.ideaErrors += 1;
    logger.warn(
      { err, fileId: args.file.id, fileName: args.file.name },
      '[drive.idea-scan] idea extraction failed for file — observations unaffected',
    );
    return 'failed';
  }
}

/**
 * Match/merge/persist for one file's extracted candidates — the ORDER-
 * SENSITIVE half. It reads and advances the known-ideas cache and writes
 * the idea/idea_changes ratchet, so it must run serially, in file order
 * (see the scan-parallelism doctrine: concurrent merges double-create or
 * interleave the add-and-overwrite log). Never throws.
 */
export async function mergeIdeaCandidates(
  ctx: IdeaScanContext,
  args: {
    file: TraversedFile;
    /** Folder id of the owning campaign (external ref on the idea row). */
    campaignExternalId: string | null;
    ideas: ExtractedIdea[];
  },
): Promise<void> {
  if (args.ideas.length === 0) return;
  const key = ideaAccountKey(ctx);
  await withAccountLock(`ideas:${key}`, async () => {
    const gen = accountGen.get(key) ?? 0;
    // Another scope of the account wrote ideas since this cache was loaded.
    if (ctx.known !== null && ctx.knownGen !== gen) ctx.known = null;
    ctx.knownGen = gen;
    const wrote = await mergeUnderLock(ctx, args);
    if (wrote) {
      accountGen.set(key, gen + 1);
      ctx.knownGen = gen + 1;
    }
  });
}

/** mergeIdeaCandidates' body, under the account's lock. Resolves true when it wrote. */
async function mergeUnderLock(
  ctx: IdeaScanContext,
  args: Parameters<typeof mergeIdeaCandidates>[1],
): Promise<boolean> {
  let wrote = false;
  try {
    if (ctx.known === null) {
      ctx.known = (
        await prisma.idea.findMany({
          where: {
            accountExternalId: {
              in: ctx.accountId
                ? [
                    ...new Set([
                      ...ctx.knownExternalIds,
                      ...(await accountFolderIds(ctx.accountId)),
                    ]),
                  ]
                : ctx.knownExternalIds,
            },
          },
          select: { id: true, name: true, facets: true },
          orderBy: { createdAt: 'asc' },
        })
      ).map((k) => ({ id: k.id, name: k.name, facets: k.facets }));
    }

    for (const idea of args.ideas) {
      let matchId: string | null;
      let mergedFacets: string[];
      try {
        ({ matchId, mergedFacets } = await matchAndMergeIdea({
          newIdea: idea,
          existingIdeas: ctx.known,
          accountName: ctx.accountName,
        }));
      } catch (err) {
        // Matcher failure must not lose the idea — fall back to a plain create.
        logger.warn(
          { err, ideaName: idea.name },
          '[drive.idea-scan] match failed — creating as new',
        );
        matchId = null;
        mergedFacets = idea.facets;
      }

      if (matchId) {
        const target = ctx.known.find((k) => k.id === matchId)!;
        if (facetsEqual(target.facets, mergedFacets)) {
          ctx.stats.ideasUnchanged += 1;
          continue;
        }
        if (ctx.apply && !target.id.startsWith('dryrun:')) {
          await withDbConnection(() =>
            prisma.$transaction([
              prisma.idea.update({ where: { id: target.id }, data: { facets: mergedFacets } }),
              prisma.ideaChange.create({
                data: {
                  ideaId: target.id,
                  property: 'facets',
                  previousValueText: renderFacets(target.facets),
                  valueText: renderFacets(mergedFacets),
                  changedBy: DRIVE_SYNC_SYSTEM_STAFF_ID,
                },
              }),
            ]),
          );
        }
        target.facets = mergedFacets; // advance the in-memory memory
        ctx.stats.ideasUpdated += 1;
        wrote = wrote || ctx.apply;
      } else {
        let newId = `dryrun:${ctx.stats.ideasCreated}`;
        if (ctx.apply) {
          const created = await withDbConnection(() =>
            prisma.$transaction(async (tx) => {
              const c = await tx.idea.create({
                data: {
                  accountExternalId: ctx.accountExternalId,
                  ...(args.campaignExternalId
                    ? { campaignExternalId: args.campaignExternalId }
                    : {}),
                  name: idea.name,
                  facets: mergedFacets,
                  sourceFileId: args.file.id,
                },
              });
              await tx.ideaChange.create({
                data: {
                  ideaId: c.id,
                  property: 'facets',
                  previousValueText: null,
                  valueText: renderFacets(mergedFacets),
                  changedBy: DRIVE_SYNC_SYSTEM_STAFF_ID,
                },
              });
              return c;
            }, txOptions()),
          );
          newId = created.id;
          wrote = true;
        }
        ctx.known.push({ id: newId, name: idea.name, facets: mergedFacets });
        ctx.stats.ideasCreated += 1;
      }
    }
  } catch (err) {
    ctx.stats.ideaErrors += 1;
    // A failed write may have half-landed: have the next merge reload.
    wrote = wrote || ctx.apply;
    logger.warn(
      { err, fileId: args.file.id, fileName: args.file.name },
      '[drive.idea-scan] idea merge failed for file — observations unaffected',
    );
  }
  return wrote;
}

/** The scheduler's wait for a pooled connection (D54); unset (a unit suite): Prisma's default. */
function txOptions(): { maxWait?: number } {
  const maxWait = (config as { PERSIST_TX_MAX_WAIT_MS?: number }).PERSIST_TX_MAX_WAIT_MS;
  return maxWait === undefined ? {} : { maxWait };
}
