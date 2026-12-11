/**
 * account-people.ts — people at the client, from the day's observations
 * (ub-drive-sync#149).
 *
 * Once per scanned day, after synthesis, one model call reads the day's
 * observations beside the account's current account_people rows and says
 * which people the documents state a role for, and what changed. Code then
 * writes account_people (current state) and account_people_changes (history).
 *
 *   - Direct attribution only: a document must state the person's role.
 *     Sending an email, authoring a file or being named is never enough.
 *   - Client people only: our own staff are in staff_accounts.
 *   - The title is kept as written. No normalised role yet.
 *   - No matching across accounts. Within the account the model may name an
 *     existing row it is sure of; otherwise code matches on the work email,
 *     then on the exact full name. Anything less makes a new row.
 *   - A change carries when it happened, from the document (a partial date
 *     as the end of its period), else the scan day. The current state
 *     follows the latest effective date per property, so a document read
 *     late never overwrites a newer fact.
 *
 * A failure is logged and skipped: people never fail a day.
 */

import type { Prisma } from '@prisma/client';
import { Type as SchemaType, type Schema } from '@google/genai';
import type { LlmDriver } from '../ai/ai.types';
import { endOfPeriod } from './lifespan';

export const ACCOUNT_PEOPLE_TAG = 'backfill.account-people-v1';

/** The properties a change can set, as account_people_changes.property. */
export const PEOPLE_PROPERTIES = [
  'name',
  'email',
  'title',
  'status',
  'is_primary_contact',
] as const;
export type PeopleProperty = (typeof PEOPLE_PROPERTIES)[number];

export interface PersonRow {
  id: string;
  name: string;
  email: string | null;
  title: string | null;
  status: string;
  isPrimaryContact: boolean;
  sourceFileIds: string[];
  lastSeenOn: string | null;
  /** Latest effective date per property, from account_people_changes. */
  effective: Partial<Record<PeopleProperty, string>>;
}

export interface PeopleObservation {
  text: string;
  sourceFileId: string;
}

export interface PersonChange {
  existingId: string | null;
  name: string;
  email: string | null;
  title: string | null;
  status: 'current' | 'former' | null;
  isPrimaryContact: boolean | null;
  /** As the document gives it: YYYY-MM-DD, YYYY-MM, YYYY-Qn, YYYY, or null. */
  effective: string | null;
  sourceFileIds: string[];
  confidence: number;
}

// ── Prompt ──────────────────────────────────────────────────────────────────

export function renderPeoplePrompt(args: {
  accountName: string;
  scanDay: string;
  people: ReadonlyArray<PersonRow>;
  observations: ReadonlyArray<PeopleObservation>;
}): string {
  const known = args.people.map((p) => ({
    id: p.id,
    name: p.name,
    email: p.email,
    title: p.title,
    status: p.status,
    is_primary_contact: p.isPrimaryContact,
  }));
  const obs = args.observations.map((o) => ({ text: o.text, source_file_id: o.sourceFileId }));
  return `You keep the list of people AT THE CLIENT for the account "${args.accountName}": the client's own employees we work with. Today's scan day is ${args.scanDay}.

Read today's observations and report every client person whose ROLE a document states, and every change to a known person.

Rules:
1. CLIENT PEOPLE ONLY. Skip the agency's own staff (Anomaly, anyone with an @anomaly.com email, anyone described as working at the agency) and third parties (production companies, talent, vendors, other agencies).
2. DIRECT ATTRIBUTION ONLY. Report a person only when an observation states their role or title at the client ("Lisa Wong is the Head of Integrated Proposition Marketing at Zalando", "per Sarah Kim, Chevy's brand lead"). A name that only appears as a sender, author, attendee or recipient is NOT enough. Never guess a role from a name, an email address or a file.
3. TITLE AS WRITTEN. Copy the title the way the observation gives it. Do not normalise or translate it.
4. FORMER. Set status "former" only when an observation says the person left, moved on, or was replaced in their role. A new person in a role does not by itself make the old one former unless the observation says so.
5. PRIMARY CONTACT. Set is_primary_contact true only when an observation says the person is the agency's main or day-to-day contact at the client.
6. MATCHING. If the person is one of the KNOWN PEOPLE, give their id in existing_id: the same work email, the same full name, or an observation that makes it unambiguous ("Sarah Kim (Sarah K.)"). If you are not sure, leave existing_id null. Never match on a first name alone.
7. EMAIL. Give a work email only when an observation states it. Never construct one.
8. EFFECTIVE. When the observation says when the role or change took effect, give it as precisely as stated: YYYY-MM-DD, YYYY-MM, YYYY-Qn or YYYY. Otherwise null.
9. Report only what changed or what the observations newly state. A known person restated with the same title still gets an entry, so their sources are kept, with the same values.
10. confidence: 0..1, how directly the observation states the role.

KNOWN PEOPLE (current rows for this account):
\`\`\`json
${JSON.stringify(known, null, 2)}
\`\`\`

TODAY'S OBSERVATIONS:
\`\`\`json
${JSON.stringify(obs, null, 2)}
\`\`\`

Return JSON matching the schema. An empty people array when no observation states a client person's role.`;
}

export function peopleResponseSchema(): Schema {
  return {
    type: SchemaType.OBJECT,
    properties: {
      people: {
        type: SchemaType.ARRAY,
        items: {
          type: SchemaType.OBJECT,
          properties: {
            existing_id: { type: SchemaType.STRING, nullable: true },
            name: { type: SchemaType.STRING, description: 'Full name as written.' },
            email: { type: SchemaType.STRING, nullable: true },
            title: {
              type: SchemaType.STRING,
              nullable: true,
              description: 'The title as written.',
            },
            status: {
              type: SchemaType.STRING,
              nullable: true,
              format: 'enum',
              enum: ['current', 'former'],
            },
            is_primary_contact: { type: SchemaType.BOOLEAN, nullable: true },
            effective: { type: SchemaType.STRING, nullable: true },
            source_file_ids: { type: SchemaType.ARRAY, items: { type: SchemaType.STRING } },
            confidence: { type: SchemaType.NUMBER },
          },
          required: ['name', 'source_file_ids', 'confidence'],
        },
      },
    },
    required: ['people'],
  };
}

/** The model's answer, cut down to entries code can trust. */
export function parsePeopleResponse(
  text: string,
  args: { knownIds: ReadonlySet<string>; sourceIds: ReadonlySet<string> },
): PersonChange[] {
  const raw = JSON.parse(text) as { people?: unknown };
  if (!Array.isArray(raw.people)) return [];
  const out: PersonChange[] = [];
  for (const p of raw.people as Array<Record<string, unknown>>) {
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    const ids = Array.isArray(p.source_file_ids)
      ? (p.source_file_ids as unknown[]).filter(
          (id): id is string => typeof id === 'string' && args.sourceIds.has(id),
        )
      : [];
    // No name, or no source from today: nothing to stand on.
    if (!name || ids.length === 0) continue;
    const existing = typeof p.existing_id === 'string' ? p.existing_id : null;
    const email = typeof p.email === 'string' && p.email.includes('@') ? p.email.trim() : null;
    if (email && /@anomaly\.com$/i.test(email)) continue;
    out.push({
      existingId: existing && args.knownIds.has(existing) ? existing : null,
      name,
      email,
      title: typeof p.title === 'string' && p.title.trim() ? p.title.trim() : null,
      status: p.status === 'current' || p.status === 'former' ? p.status : null,
      isPrimaryContact: typeof p.is_primary_contact === 'boolean' ? p.is_primary_contact : null,
      effective: typeof p.effective === 'string' ? p.effective : null,
      sourceFileIds: ids,
      confidence: typeof p.confidence === 'number' ? Math.min(1, Math.max(0, p.confidence)) : 0.5,
    });
  }
  return out;
}

// ── Planning (pure) ─────────────────────────────────────────────────────────

export interface ChangeRowPlan {
  property: PeopleProperty;
  previousValueText: string | null;
  valueText: string | null;
  effectiveOn: string;
  effectivePrecision: 'day' | 'month' | 'quarter' | 'year';
  sourceFileIds: string[];
}

export interface PersonPlan {
  /** null: create a new row. */
  id: string | null;
  /** The row's fields after this day. */
  row: {
    name: string;
    email: string | null;
    title: string | null;
    status: string;
    isPrimaryContact: boolean;
    confidence: number;
    sourceFileIds: string[];
    lastSeenOn: string;
  };
  changes: ChangeRowPlan[];
}

/** When a change happened, and how precisely the document said so. */
export function effectiveOf(
  given: string | null,
  scanDay: string,
): { on: string; precision: ChangeRowPlan['effectivePrecision'] } {
  const end = given ? endOfPeriod(given) : null;
  if (!given || !end) return { on: scanDay, precision: 'day' };
  const g = given.trim().toUpperCase();
  const precision = /^\d{4}$/.test(g)
    ? 'year'
    : /^\d{4}-Q[1-4]$/.test(g)
      ? 'quarter'
      : /^\d{4}-\d{2}$/.test(g)
        ? 'month'
        : 'day';
  return { on: end, precision };
}

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** Decide the rows and change rows for one day. */
export function planPeopleWrites(
  people: ReadonlyArray<PersonRow>,
  changes: ReadonlyArray<PersonChange>,
  scanDay: string,
): PersonPlan[] {
  const plans = new Map<string, PersonPlan>();
  const created: PersonPlan[] = [];
  const byEmail = new Map(people.filter((p) => p.email).map((p) => [norm(p.email!), p]));
  const byName = new Map(people.map((p) => [norm(p.name), p]));

  for (const c of changes) {
    const person =
      (c.existingId && people.find((p) => p.id === c.existingId)) ||
      (c.email && byEmail.get(norm(c.email))) ||
      byName.get(norm(c.name)) ||
      null;
    const { on, precision } = effectiveOf(c.effective, scanDay);
    let plan: PersonPlan | undefined = person
      ? plans.get(person.id)
      : created.find(
          (p) => norm(p.row.name) === norm(c.name) || (!!c.email && p.row.email === c.email),
        );
    if (!plan) {
      plan = {
        id: person?.id ?? null,
        row: {
          name: person?.name ?? c.name,
          email: person?.email ?? null,
          title: person?.title ?? null,
          status: person?.status ?? 'current',
          isPrimaryContact: person?.isPrimaryContact ?? false,
          confidence: c.confidence,
          sourceFileIds: [...(person?.sourceFileIds ?? [])],
          lastSeenOn:
            person?.lastSeenOn && person.lastSeenOn > scanDay ? person.lastSeenOn : scanDay,
        },
        changes: [],
      };
      if (person) plans.set(person.id, plan);
      else created.push(plan);
    }
    const effective = person?.effective ?? {};
    const set = (property: PeopleProperty, value: string | null) => {
      if (value === null) return;
      const current =
        property === 'name'
          ? plan!.row.name
          : property === 'email'
            ? plan!.row.email
            : property === 'title'
              ? plan!.row.title
              : property === 'status'
                ? plan!.row.status
                : String(plan!.row.isPrimaryContact);
      // A brand-new row's starting values are its first change rows too.
      if (person && current === value) return;
      plan!.changes.push({
        property,
        previousValueText: person ? current : null,
        valueText: value,
        effectiveOn: on,
        effectivePrecision: precision,
        sourceFileIds: c.sourceFileIds,
      });
      // The current state only moves forward in effective time.
      const latest = effective[property];
      if (latest && latest > on) return;
      if (property === 'name') plan!.row.name = value;
      else if (property === 'email') plan!.row.email = value;
      else if (property === 'title') plan!.row.title = value;
      else if (property === 'status') plan!.row.status = value;
      else plan!.row.isPrimaryContact = value === 'true';
    };
    set('email', c.email && (!plan.row.email || person === null) ? c.email : null);
    set('title', c.title);
    set('status', c.status);
    set('is_primary_contact', c.isPrimaryContact === null ? null : String(c.isPrimaryContact));
    if (!person && plan.changes.every((ch) => ch.property !== 'name'))
      plan.changes.unshift({
        property: 'name',
        previousValueText: null,
        valueText: plan.row.name,
        effectiveOn: on,
        effectivePrecision: precision,
        sourceFileIds: c.sourceFileIds,
      });
    for (const id of c.sourceFileIds)
      if (!plan.row.sourceFileIds.includes(id)) plan.row.sourceFileIds.push(id);
    plan.row.confidence = Math.max(plan.row.confidence, c.confidence);
  }
  return [...plans.values(), ...created];
}

// ── Database ────────────────────────────────────────────────────────────────

type Db = Prisma.TransactionClient;

export async function readAccountPeople(db: Db, accountId: string): Promise<PersonRow[]> {
  const rows = await db.accountPerson.findMany({
    where: { accountId },
    include: { changes: { select: { property: true, effectiveOn: true } } },
  });
  return rows.map((r) => {
    const effective: Partial<Record<PeopleProperty, string>> = {};
    for (const ch of r.changes) {
      const on = ch.effectiveOn.toISOString().slice(0, 10);
      const p = ch.property as PeopleProperty;
      if (!effective[p] || effective[p]! < on) effective[p] = on;
    }
    return {
      id: r.id,
      name: r.name,
      email: r.email,
      title: r.title,
      status: r.status,
      isPrimaryContact: r.isPrimaryContact,
      sourceFileIds: r.sourceFileIds,
      lastSeenOn: r.lastSeenOn ? r.lastSeenOn.toISOString().slice(0, 10) : null,
      effective,
    };
  });
}

export async function writePeoplePlans(
  db: Db,
  accountId: string,
  plans: ReadonlyArray<PersonPlan>,
): Promise<void> {
  for (const plan of plans) {
    const data = {
      name: plan.row.name,
      email: plan.row.email,
      title: plan.row.title,
      status: plan.row.status,
      isPrimaryContact: plan.row.isPrimaryContact,
      confidence: plan.row.confidence,
      sourceFileIds: plan.row.sourceFileIds,
      lastSeenOn: new Date(`${plan.row.lastSeenOn}T00:00:00Z`),
    };
    const id = plan.id
      ? (await db.accountPerson.update({ where: { id: plan.id }, data })).id
      : (await db.accountPerson.create({ data: { ...data, accountId, source: 'drive' } })).id;
    if (plan.changes.length > 0)
      await db.accountPersonChange.createMany({
        data: plan.changes.map((ch) => ({
          accountPersonId: id,
          property: ch.property,
          previousValueText: ch.previousValueText,
          valueText: ch.valueText,
          effectiveOn: new Date(`${ch.effectiveOn}T00:00:00Z`),
          effectivePrecision: ch.effectivePrecision,
          sourceFileIds: ch.sourceFileIds,
          source: 'drive',
        })),
      });
  }
}

/** The day's people step: read, ask, plan, write. Never throws. */
export async function runAccountPeople(args: {
  db: {
    $transaction: <T>(fn: (tx: Db) => Promise<T>, opts?: { timeout?: number }) => Promise<T>;
  } & Db;
  llm: LlmDriver;
  model: string;
  accountId: string;
  accountName: string;
  scanDay: string;
  observations: ReadonlyArray<PeopleObservation>;
  log: (line: string) => void;
}): Promise<void> {
  const observations = args.observations.filter((o) => !o.sourceFileId.startsWith('piece:'));
  if (observations.length === 0) return;
  try {
    const people = await readAccountPeople(args.db, args.accountId);
    const res = await args.llm.complete({
      model: args.model,
      temperature: 0,
      prompt: renderPeoplePrompt({
        accountName: args.accountName,
        scanDay: args.scanDay,
        people,
        observations,
      }),
      responseSchema: peopleResponseSchema(),
      tag: ACCOUNT_PEOPLE_TAG,
    });
    const changes = parsePeopleResponse(res.text, {
      knownIds: new Set(people.map((p) => p.id)),
      sourceIds: new Set(observations.map((o) => o.sourceFileId)),
    });
    if (changes.length === 0) return;
    const plans = planPeopleWrites(people, changes, args.scanDay);
    await args.db.$transaction((tx) => writePeoplePlans(tx, args.accountId, plans), {
      timeout: 60_000,
    });
    const created = plans.filter((p) => p.id === null).length;
    const changed = plans.reduce((n, p) => n + p.changes.length, 0);
    args.log(`  people: ${plans.length} person(s), ${created} new, ${changed} change row(s)`);
  } catch (err) {
    args.log(`  ⚠ people step failed: ${(err as Error).message.slice(0, 200)}`);
  }
}
