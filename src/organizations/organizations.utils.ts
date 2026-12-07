// ============================================
// OUI-CRM - Organizations utils: pure rules + reusable Prisma fragments
// ============================================

import {
  CustomerStatus,
  FileOwnerType,
  Organization,
  Prisma,
  PrismaClient,
  Priority,
  RelationshipStatus,
  SalesStatus,
} from '@prisma/client';
import { Db } from '@/prisma/prisma.types';
import { apiError } from '@/common/api-error';
import { PopulationBracket } from '@/pricing/pricing.types';
import { loadActiveGridContent } from '@/pricing/pricing.utils';
import { resolveDepartments } from '@/scopes/geo.constants';
import { ScopeContext, ScopeService } from '@/scopes/scope.service';
import { hydrateCampaignMembership } from '@/scopes/scopes.utils';
import {
  COMPLETENESS_FIELDS,
  CONTRACT_BLOCKING_FIELDS,
  CompletenessField,
  DEFAULT_ORGANIZATION_SORT,
  DUPLICATE_CHECK_LIMIT,
  OrganizationSortField,
  QUOTE_BLOCKING_FIELDS,
} from './organizations.constants';

// ---------------------------------------------------------------------------- completeness

/** The organization columns the completeness rule reads, plus its primary-contact flag. */
export interface CompletenessInput {
  siret: string | null;
  address: string | null;
  postalCode: string | null;
  population: number | null;
  email: string | null;
  hasPrimaryContact: boolean;
}

export interface Completeness {
  score: number;
  missing: CompletenessField[];
  blocks: { quote: boolean; contract: boolean };
}

/** Which criteria are satisfied — the single definition, reused by the score and the detail. */
function filled(input: CompletenessInput): Record<CompletenessField, boolean> {
  return {
    SIRET: Boolean(input.siret),
    ADDRESS: Boolean(input.address),
    POSTAL_CODE: Boolean(input.postalCode),
    POPULATION: input.population !== null && input.population !== undefined,
    PRIMARY_CONTACT: input.hasPrimaryContact,
    EMAIL: Boolean(input.email),
  };
}

/** Percentage of satisfied criteria, rounded — 0 to 100. */
export function completenessScore(input: CompletenessInput): number {
  const values = filled(input);
  const ok = COMPLETENESS_FIELDS.filter((f) => values[f]).length;
  return Math.round((ok / COMPLETENESS_FIELDS.length) * 100);
}

export function computeCompleteness(input: CompletenessInput): Completeness {
  const values = filled(input);
  const missing = COMPLETENESS_FIELDS.filter((f) => !values[f]);
  return {
    score: completenessScore(input),
    missing,
    blocks: {
      quote: QUOTE_BLOCKING_FIELDS.some((f) => missing.includes(f)),
      contract: CONTRACT_BLOCKING_FIELDS.some((f) => missing.includes(f)),
    },
  };
}

/**
 * Recomputes and stores `completenessScore`. Called by every write path that can change a
 * criterion: organization create/update AND contact create/update/delete (the primary-contact
 * criterion lives in another table) AND the import. Never duplicate the formula elsewhere.
 */
export async function recomputeCompleteness(db: Db, organizationId: string): Promise<number> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: {
      siret: true,
      address: true,
      postalCode: true,
      population: true,
      email: true,
      contacts: { where: { isPrimary: true }, select: { id: true }, take: 1 },
    },
  });
  if (!org) return 0;

  const score = completenessScore({ ...org, hasPrimaryContact: org.contacts.length > 0 });
  await db.organization.update({ where: { id: organizationId }, data: { completenessScore: score } });
  return score;
}

/**
 * La même règle, pour un lot de fiches — le rafraîchissement du recensement en touche des
 * milliers. Une lecture, un calcul en mémoire, puis un `updateMany` par score distinct : les
 * scores sont bornés, donc quelques écritures au lieu de deux par fiche.
 */
export async function recomputeCompletenessMany(db: Db, organizationIds: string[]): Promise<void> {
  if (!organizationIds.length) return;
  const rows = await db.organization.findMany({
    where: { id: { in: organizationIds } },
    select: {
      id: true,
      siret: true,
      address: true,
      postalCode: true,
      population: true,
      email: true,
      contacts: { where: { isPrimary: true }, select: { id: true }, take: 1 },
    },
  });

  const idsByScore = new Map<number, string[]>();
  for (const row of rows) {
    const score = completenessScore({ ...row, hasPrimaryContact: row.contacts.length > 0 });
    (idsByScore.get(score) ?? idsByScore.set(score, []).get(score)!).push(row.id);
  }
  await Promise.all(
    [...idsByScore].map(([score, ids]) =>
      db.organization.updateMany({ where: { id: { in: ids } }, data: { completenessScore: score } }),
    ),
  );
}

// ---------------------------------------------------------------------------- lookups

/** Active record of the current project, or 404. Never `findUnique`: projectId must be in the where. */
export async function getOrganizationOrThrow(
  db: Db,
  id: string,
  projectId: string,
): Promise<Organization> {
  const organization = await db.organization.findFirst({ where: { id, projectId } });
  if (!organization) throw apiError.notFound('ORGANIZATION_NOT_FOUND', id);
  return organization;
}

/** SIRET and INSEE code are unique per project among active records (partial unique indexes). */
export async function assertIdentifiersAvailable(
  db: Db,
  projectId: string,
  identifiers: { siret?: string | null; inseeCode?: string | null },
  excludeId?: string,
): Promise<void> {
  const base = { projectId, ...(excludeId && { id: { not: excludeId } }) };

  if (identifiers.siret) {
    const clash = await db.organization.findFirst({ where: { ...base, siret: identifiers.siret } });
    if (clash) throw apiError.conflict('ORGANIZATION_SIRET_EXISTS');
  }
  if (identifiers.inseeCode) {
    const clash = await db.organization.findFirst({ where: { ...base, inseeCode: identifiers.inseeCode } });
    if (clash) throw apiError.conflict('ORGANIZATION_INSEE_CODE_EXISTS');
  }
}

/**
 * Same name at the same postal code: a warning, not a rule — the caller may confirm with
 * `force: true` (US-01-02). Returns the candidates so the front can show them.
 */
export async function findPossibleDuplicates(
  db: Db,
  projectId: string,
  name: string,
  postalCode?: string | null,
): Promise<{ id: string; name: string; city: string | null }[]> {
  if (!postalCode) return [];
  return db.organization.findMany({
    where: {
      projectId,
      postalCode,
      name: { equals: name.trim(), mode: 'insensitive' },
    },
    select: { id: true, name: true, city: true },
    take: DUPLICATE_CHECK_LIMIT,
  });
}

// ---------------------------------------------------------------- engagements (SPEC-15 §3.1)

/** Ce qui retient une fiche : chaque nature porte son décompte, pour que le front dise quoi retirer. */
export interface OrganizationEngagements {
  quotes: number;
  contracts: number;
  opportunities: number;
  files: number;
}

/**
 * SPEC-15 §3.1 — les dépendances **engageantes** bloquent la suppression, contrairement aux
 * dépendances descriptives (contacts, activités, appartenances aux campagnes) que la base
 * emporte en cascade. Devis, contrats et opportunités sont numérotés ou porteurs d'un
 * historique ; les documents joints ne sont reliés par aucune clé étrangère, donc la cascade
 * ne les emporterait pas et un effacement implicite détruirait des pièces déposées à la main.
 *
 * Quatre `groupBy` pour un lot entier, jamais N requêtes (action groupée de US-01-05). Une
 * fiche absente de la Map n'a aucun engagement : elle est supprimable.
 */
export async function countEngagements(
  db: Db,
  projectId: string,
  organizationIds: string[],
): Promise<Map<string, OrganizationEngagements>> {
  if (!organizationIds.length) return new Map();
  const scope = { projectId, organizationId: { in: organizationIds } };
  const [quotes, contracts, opportunities, files] = await Promise.all([
    db.quote.groupBy({ by: ['organizationId'], where: scope, _count: { _all: true } }),
    db.contract.groupBy({ by: ['organizationId'], where: scope, _count: { _all: true } }),
    db.opportunity.groupBy({ by: ['organizationId'], where: scope, _count: { _all: true } }),
    db.file.groupBy({
      by: ['ownerId'],
      where: { projectId, ownerType: FileOwnerType.ORGANIZATION, ownerId: { in: organizationIds } },
      _count: { _all: true },
    }),
  ]);

  const engagements = new Map<string, OrganizationEngagements>();
  const add = (id: string, key: keyof OrganizationEngagements, n: number): void => {
    const current = engagements.get(id) ?? { quotes: 0, contracts: 0, opportunities: 0, files: 0 };
    current[key] = n;
    engagements.set(id, current);
  };
  for (const row of quotes) add(row.organizationId, 'quotes', row._count._all);
  for (const row of contracts) add(row.organizationId, 'contracts', row._count._all);
  for (const row of opportunities) add(row.organizationId, 'opportunities', row._count._all);
  for (const row of files) add(row.ownerId, 'files', row._count._all);
  return engagements;
}

// ---------------------------------------------------------------------------- list query

export interface OrganizationFilters {
  search?: string;
  type?: string;
  department?: string;
  region?: string;
  salesStatus?: SalesStatus;
  customerStatus?: CustomerStatus;
  priority?: Priority;
  tag?: string;
  solution?: string;
  salesRepId?: string;
  leadSource?: string;
  completenessMax?: number;
  /** Libellé d'une strate de la grille active (SPEC-16 §3). */
  bracket?: string;
  /** MONDAY..SUNDAY — la mairie déclare une ouverture ce jour-là (SPEC-16 §4). */
  openOn?: string;
  /** Organismes rattachés à cette campagne (SPEC-24). */
  campaignId?: string;
}

/**
 * SPEC-16 §3 — la strate n'est pas stockée : elle se déduit de la population par la grille
 * active. On traduit donc le libellé reçu en intervalle de population, poussé en SQL. Un
 * libellé inconnu est une demande fausse, pas un résultat vide : `400` plutôt qu'une liste
 * vide qui laisserait croire qu'aucune commune ne correspond (D2).
 */
export function bracketPopulationFilter(
  brackets: PopulationBracket[],
  label: string,
): Prisma.IntFilter {
  const bracket = brackets.find((b) => b.label === label);
  if (!bracket) throw apiError.badRequest('INVALID_DATA');
  return bracket.max === null ? { gte: bracket.min } : { gte: bracket.min, lte: bracket.max };
}

/** Below this many digits, a number would match thousands of phones (SPEC-26). */
export const PHONE_SEARCH_MIN_DIGITS = 4;
const PHONE_INPUT = /^\+?[0-9][0-9 .-]*$/;

/**
 * SPEC-26 D1 — phones are stored as typed, 99.8 % as "04 74 24 03 08": a phone-like input is
 * searched in two forms, its digits run together and grouped by pairs. `[]` when the input is not
 * a phone (letters) or too short.
 */
export function phoneSearchForms(rawSearch: string): string[] {
  const search = rawSearch.trim();
  if (!PHONE_INPUT.test(search)) return [];
  let digits = search.replace(/\D/g, '');
  if (search.startsWith('+33')) digits = `0${digits.slice(2)}`;
  if (digits.length < PHONE_SEARCH_MIN_DIGITS) return [];
  const pairs = digits.replace(/(\d{2})(?=\d)/g, '$1 ');
  return pairs === digits ? [digits] : [digits, pairs];
}

/**
 * The one definition of "search an organization by text" (US-01-01 list AND US-01-12 global
 * search — closure review L1): name, city, and SIRET when the input is numeric — on every visible
 * record. SPEC-26: email, phone and contacts (name, email, phones) too, but only on records the
 * caller fully accesses (`fullAccess`, from ScopeService.whereFullAccess): a RESTRICTED record is
 * never found by data it hides.
 */
export function organizationSearchOr(
  rawSearch: string,
  fullAccess: Prisma.OrganizationWhereInput,
): Prisma.OrganizationWhereInput[] {
  const search = rawSearch.trim();
  const digits = search.replace(/\s/g, '');
  const text = { contains: search, mode: 'insensitive' as const };
  const or: Prisma.OrganizationWhereInput[] = [{ name: text }, { city: text }];
  // A SIRET is 14 digits: only a numeric input can match one.
  if (/^[0-9]+$/.test(digits)) or.push({ siret: { startsWith: digits } });

  const phones = phoneSearchForms(search);
  const contactOr: Prisma.ContactWhereInput[] = [
    { firstName: text },
    { lastName: text },
    { email: text },
    ...phones.flatMap((form) => [{ phone: { contains: form } }, { mobile: { contains: form } }]),
  ];
  or.push({
    AND: [
      fullAccess,
      {
        OR: [
          { email: text },
          ...phones.map((form) => ({ phone: { contains: form } })),
          { contacts: { some: { OR: contactOr } } },
        ],
      },
    ],
  });
  return or;
}

/**
 * Filters of the list, ANDed with the scope fragment by the service. The search covers name,
 * city and SIRET — trigram indexes back the first two (US-01-01).
 */
export function buildOrganizationWhere(
  projectId: string,
  filters: OrganizationFilters,
  /** ScopeService.whereFullAccess(ctx) — bounds the SPEC-26 search criteria. Required on purpose. */
  fullAccess: Prisma.OrganizationWhereInput,
  /** Strates de la grille active — requises seulement si `filters.bracket` est posé. */
  brackets: PopulationBracket[] = [],
): Prisma.OrganizationWhereInput {
  const where: Prisma.OrganizationWhereInput = { projectId };
  const and: Prisma.OrganizationWhereInput[] = [];

  // Une commune sans population ne relève d'aucune strate : le filtre l'écarte (D3).
  if (filters.bracket) where.population = bracketPopulationFilter(brackets, filters.bracket);

  // Une commune sans horaires n'est jamais retenue : on ignore si elle ouvre ce jour-là (D4).
  if (filters.openOn) {
    where.openingHours = { path: ['days'], array_contains: [{ day: filters.openOn }] };
  }

  if (filters.search) {
    and.push({ OR: organizationSearchOr(filters.search, fullAccess) });
  }

  // A region is a set of departments: pushed down to SQL, never filtered in memory.
  if (filters.region) {
    const departments = resolveDepartments([filters.region], []);
    and.push({ department: { in: departments.length ? departments : ['__none__'] } });
  }
  if (filters.department) and.push({ department: filters.department });
  if (filters.type) and.push({ type: filters.type });
  if (filters.solution) and.push({ solution: filters.solution });
  if (filters.leadSource) and.push({ leadSource: filters.leadSource });
  if (filters.tag) and.push({ tags: { has: filters.tag } });
  if (filters.salesRepId) and.push({ salesRepId: filters.salesRepId });
  // Une campagne inconnue ou d'un autre projet ne rattache aucun organisme : liste vide (SPEC-24).
  if (filters.campaignId) and.push({ campaigns: { some: { campaignId: filters.campaignId } } });
  if (filters.salesStatus) and.push({ salesStatus: filters.salesStatus });
  if (filters.customerStatus) and.push({ customerStatus: filters.customerStatus });
  if (filters.priority) and.push({ priority: filters.priority });
  if (filters.completenessMax !== undefined) {
    and.push({ completenessScore: { lte: filters.completenessMax } });
  }

  if (and.length) where.AND = and;
  return where;
}

/** Sortable columns that accept NULL — they must never come first, whatever the direction. */
const NULLABLE_SORT_FIELDS: OrganizationSortField[] = [
  'city',
  'population',
  'lastActivityAt',
  'nextActivityAt',
];

/**
 * Postgres places NULLs first on a DESC sort: sorting by population descending would open
 * with the records that have no population at all. Empty values always go last instead.
 *
 * Ties on the sorted column are broken by id, ascending whatever the direction (SPEC-22 §3):
 * without it Postgres may order them differently from one query to the next, and walking the
 * list page by page would skip or repeat a record.
 */
export function buildOrganizationOrderBy(
  sort: OrganizationSortField = DEFAULT_ORGANIZATION_SORT,
  order: 'asc' | 'desc' = 'asc',
): Prisma.OrganizationOrderByWithRelationInput[] {
  const column: Prisma.OrganizationOrderByWithRelationInput = NULLABLE_SORT_FIELDS.includes(sort)
    ? { [sort]: { sort: order, nulls: 'last' } }
    : { [sort]: order };
  return [column, { id: 'asc' }];
}

// ---- payload validators (US-01-02/03 — promised by the handoff, enforced here) -----------

type ValidatorDb = Pick<PrismaClient, 'referenceItem' | 'userRoleProject'> | Prisma.TransactionClient;

/** Reference-list fields of the payload → their ReferenceItem category (SPEC-13 §2.3). */
const REFERENCE_FIELD_CATEGORIES = {
  type: 'STRUCTURE_TYPE',
  solution: 'SOLUTION',
  leadSource: 'LEAD_SOURCE',
  lossReason: 'LOSS_REASON',
} as const;
const REFERENCE_ARRAY_CATEGORIES = { tags: 'TAG', services: 'SERVICE' } as const;

/** Champs pointant vers une liste administrable : la table ci-dessus dit laquelle. */
export interface ReferenceInput {
  type?: string | null;
  solution?: string | null;
  leadSource?: string | null;
  /** Motif de perte d'une opportunité (US-02-09) — même validation, autre catégorie. */
  lossReason?: string | null;
  tags?: string[] | null;
  services?: string[] | null;
}

/** Every reference key must exist in the project's lists → 400 INVALID_REFERENCE_VALUE. */
export async function assertReferencesKnown(db: ValidatorDb, projectId: string, input: ReferenceInput): Promise<void> {
  const checks: { category: string; key: string }[] = [];
  for (const [field, category] of Object.entries(REFERENCE_FIELD_CATEGORIES)) {
    const key = input[field as keyof ReferenceInput] as string | null | undefined;
    if (key) checks.push({ category, key });
  }
  for (const [field, category] of Object.entries(REFERENCE_ARRAY_CATEGORIES)) {
    for (const key of (input[field as keyof ReferenceInput] as string[] | null | undefined) ?? []) checks.push({ category, key });
  }
  if (!checks.length) return;
  const rows = await db.referenceItem.findMany({
    where: { projectId, OR: checks.map((c) => ({ category: c.category, key: c.key })) },
    select: { category: true, key: true },
  });
  const known = new Set(rows.map((r) => `${r.category}:${r.key}`));
  const unknown = checks.find((c) => !known.has(`${c.category}:${c.key}`));
  if (unknown) throw apiError.badRequest('INVALID_REFERENCE_VALUE', unknown.category, unknown.key);
}

export interface AssigneeInput {
  salesRepId?: string | null;
  consultantId?: string | null;
  trainerId?: string | null;
}

/** salesRep / consultant / trainer must be ACTIVE members of the project → 404 USER_NOT_FOUND. */
export async function assertAssigneesAreMembers(db: ValidatorDb, projectId: string, input: AssigneeInput): Promise<void> {
  const ids = [...new Set([input.salesRepId, input.consultantId, input.trainerId].filter((id): id is string => !!id))];
  if (!ids.length) return;
  const members = await db.userRoleProject.findMany({
    where: { projectId, userId: { in: ids }, status: RelationshipStatus.ACTIVE },
    select: { userId: true },
  });
  const active = new Set(members.map((m) => m.userId));
  if (ids.some((id) => !active.has(id))) throw apiError.notFound('USER_NOT_FOUND');
}

/**
 * Writing (and reading the details) of a record requires FULL access. The status differs on
 * purpose: a NONE caller must not learn that the record exists (404), while a RESTRICTED
 * caller already sees it in its list and deserves a real answer (403). Shared with contacts.
 */
export async function assertFullOrganizationAccess(
  db: Db,
  scopeService: ScopeService,
  ctx: ScopeContext,
  organization: Organization,
  id: string,
): Promise<void> {
  // Campaign-scoped contexts judge membership the row does not carry (closure review L1)
  const scoped = organization as Organization & { campaignIds?: string[] };
  await hydrateCampaignMembership(db as never, ctx, [scoped]);
  const access = scopeService.access(ctx, scoped);
  if (access === 'FULL') return;
  if (access === 'RESTRICTED') throw apiError.forbidden('ACCESS_DENIED');
  throw apiError.notFound('ORGANIZATION_NOT_FOUND', id);
}

/**
 * The single writer of Organization.salesStatus (activities automatisms now, kanban in
 * phase E): both paths converge here so the transition stays observable and idempotent.
 * Returns the change, or null when the status already holds.
 */
export async function applySalesStatus(
  tx: Prisma.TransactionClient,
  projectId: string,
  organization: Pick<Organization, 'id' | 'salesStatus'>,
  to: SalesStatus,
): Promise<{ from: SalesStatus; to: SalesStatus } | null> {
  if (organization.salesStatus === to) return null;
  // `updateMany` plutôt qu'`update` : le projet reste dans le `where`, y compris pour les
  // appelants qui partent d'un devis plutôt que d'une lecture scopée (writer partagé).
  const { count } = await tx.organization.updateMany({
    where: { id: organization.id, projectId },
    data: { salesStatus: to },
  });
  if (count === 0) throw apiError.notFound('ORGANIZATION_NOT_FOUND', organization.id);
  return { from: organization.salesStatus, to };
}

/**
 * Mass version of the same writer: one `updateMany` per starting status - a handful at most -
 * instead of one per record. Une fiche deja au statut vise est ignoree, et une fiche disparue
 * entre la lecture et l'ecriture aussi : une action groupee n'echoue jamais en bloc
 * (SPEC-15 section 5.2). Renvoie les transitions reelles, pour le journal.
 */
export async function applySalesStatusMany(
  tx: Prisma.TransactionClient,
  projectId: string,
  organizations: Pick<Organization, 'id' | 'salesStatus'>[],
  to: SalesStatus,
): Promise<{ id: string; from: SalesStatus; to: SalesStatus }[]> {
  const changing = organizations.filter((org) => org.salesStatus !== to);
  const byFrom = new Map<SalesStatus, string[]>();
  for (const org of changing) {
    byFrom.set(org.salesStatus, [...(byFrom.get(org.salesStatus) ?? []), org.id]);
  }
  for (const [, ids] of byFrom) {
    await tx.organization.updateMany({ where: { projectId, id: { in: ids } }, data: { salesStatus: to } });
  }
  return changing.map((org) => ({ id: org.id, from: org.salesStatus, to }));
}

/**
 * The single writer of Organization.customerStatus. Nothing wrote it before the L2: the update
 * DTO excludes it on purpose — the customer status follows the contract, never a manual edit.
 * Signing a quote is its first writer (SPEC-14 D14); the L3 lifecycle will join here.
 */
export async function applyCustomerStatus(
  tx: Prisma.TransactionClient,
  projectId: string,
  organization: Pick<Organization, 'id' | 'customerStatus'>,
  to: CustomerStatus,
): Promise<{ from: CustomerStatus; to: CustomerStatus } | null> {
  if (organization.customerStatus === to) return null;
  const { count } = await tx.organization.updateMany({
    where: { id: organization.id, projectId },
    data: { customerStatus: to },
  });
  if (count === 0) throw apiError.notFound('ORGANIZATION_NOT_FOUND', organization.id);
  return { from: organization.customerStatus, to };
}

/** Brackets of the project's ACTIVE grid; empty when no grid is active. The bracket rule
 *  itself belongs to the pricing engine (`@/pricing/pricing.utils`, SPEC-04 §3 règle 1). */
export async function loadActiveBrackets(
  db: Pick<PrismaClient, 'pricingGrid'>,
  projectId: string,
): Promise<PopulationBracket[]> {
  return (await loadActiveGridContent(db, projectId))?.brackets ?? [];
}
