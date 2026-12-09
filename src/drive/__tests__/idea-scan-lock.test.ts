/**
 * Ideas are one pool per account across its offices (D48), and the scheduler
 * (D54) merges two office scopes of one account at the same time. Each scope
 * has its own idea context, so without the account's lock both would miss the
 * other's new idea and create it twice. The DB and the matcher are fakes; the
 * matcher is slow, so the two merges overlap unless they are serialized.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  ideas: [] as Array<{ id: string; name: string; facets: string[]; accountExternalId: string }>,
}));

vi.mock('../../config', () => ({ config: {} }));
vi.mock('../../logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../prisma', () => {
  const tx = {
    idea: {
      create: async ({
        data,
      }: {
        data: { name: string; facets: string[]; accountExternalId: string };
      }) => {
        const row = { id: `idea-${db.ideas.length + 1}`, ...data };
        db.ideas.push(row);
        return row;
      },
    },
    ideaChange: { create: async () => ({}) },
  };
  return {
    prisma: {
      idea: {
        findMany: async ({ where }: { where: { accountExternalId: { in: string[] } } }) =>
          db.ideas.filter((i) => where.accountExternalId.in.includes(i.accountExternalId)),
        update: async () => ({}),
      },
      ideaChange: { create: async () => ({}) },
      $transaction: async (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});
// Both offices' drives are the account's.
vi.mock('../scope', () => ({ accountFolderIds: async () => ['root-lon', 'root-nyc'] }));
vi.mock('../../ai/gemini.client', () => ({ defaultLlm: { complete: vi.fn() } }));
vi.mock('../traversal', () => ({ traverseFolder: vi.fn() }));
vi.mock('../structure', () => ({ gatherFolders: vi.fn() }));
vi.mock('../extract', () => ({ extractText: vi.fn() }));
vi.mock('../idea-extraction', () => ({ extractIdeasFromFile: vi.fn() }));
// Matches by name, slowly (an LLM call).
vi.mock('../idea-matcher', () => ({
  matchAndMergeIdea: async ({
    newIdea,
    existingIdeas,
  }: {
    newIdea: { name: string; facets: string[] };
    existingIdeas: Array<{ id: string; name: string; facets: string[] }>;
  }) => {
    await new Promise((r) => setTimeout(r, 20));
    const hit = existingIdeas.find((k) => k.name === newIdea.name);
    return { matchId: hit?.id ?? null, mergedFacets: hit ? hit.facets : newIdea.facets };
  },
}));

import { createIdeaScanContext, mergeIdeaCandidates } from '../idea-scan';
import type { TraversedFile } from '../types';

const file = (id: string): TraversedFile => ({
  id,
  name: `deck ${id}`,
  mimeType: 'application/vnd.google-apps.presentation',
  path: 'Acme / deck',
  modifiedTime: null,
  modifiedByEmail: null,
  createdTime: null,
  size: null,
  isFolder: false,
});

const officeCtx = (root: string) =>
  createIdeaScanContext({
    accountExternalId: root,
    accountId: 'acc-1',
    accountName: 'Acme',
    apply: true,
  });

beforeEach(() => {
  db.ideas = [];
});

describe('mergeIdeaCandidates across two office scopes of one account', () => {
  it('creates the idea once when both merge it at the same time', async () => {
    const london = officeCtx('root-lon');
    const newYork = officeCtx('root-nyc');
    const ideas = [{ name: 'Night Owl Route', facets: ['after dark'] }];

    await Promise.all([
      mergeIdeaCandidates(london, { file: file('l1'), campaignExternalId: null, ideas }),
      mergeIdeaCandidates(newYork, { file: file('n1'), campaignExternalId: null, ideas }),
    ]);

    expect(db.ideas.map((i) => i.name)).toEqual(['Night Owl Route']);
    expect(london.stats.ideasCreated + newYork.stats.ideasCreated).toBe(1);
    expect(london.stats.ideasUnchanged + newYork.stats.ideasUnchanged).toBe(1);
  });

  it('a scope whose cache was loaded earlier reloads it after another scope wrote', async () => {
    const london = officeCtx('root-lon');
    const newYork = officeCtx('root-nyc');
    // New York loads its (empty) cache first.
    await mergeIdeaCandidates(newYork, {
      file: file('n0'),
      campaignExternalId: null,
      ideas: [{ name: 'Other', facets: ['x'] }],
    });
    await mergeIdeaCandidates(london, {
      file: file('l1'),
      campaignExternalId: null,
      ideas: [{ name: 'Night Owl Route', facets: ['after dark'] }],
    });
    await mergeIdeaCandidates(newYork, {
      file: file('n1'),
      campaignExternalId: null,
      ideas: [{ name: 'Night Owl Route', facets: ['after dark'] }],
    });
    expect(db.ideas.map((i) => i.name).sort()).toEqual(['Night Owl Route', 'Other']);
  });
});
