import { db } from '@/lib/db';
import { loadConfig, clusterCandidates, extractComponents } from '@/lib/services/entity-detector';
import { saveContext } from '@/lib/services/entity-context-service';
import { normalizePattern } from '@/lib/services/pattern-normalizer';
import { normalize } from '@/lib/services/rule-engine-adapter/conditions-normalizer';
import { logger } from '@/lib/logger';
import type { EntityCandidate } from '@/lib/services/entity-detector';
import { Prisma, type EntityContext, type ConfidenceLevel, type ObservedNameRole } from '@prisma/client';
import type { TransactionIntent } from '@/lib/constants/transaction-intent';
import type { EntityRole } from '@/lib/constants/entity-roles';
import { eligibleForClassificationWhere } from '@/lib/services/transaction-invariants';
import { ValidationError, ConflictError } from '@/lib/api-error';
import {
  createAdapter,
  recordEntityRoleKnowledge,
  lookupTreatment,
  resolveEntityBehaviorMeaning,
  type BehaviorMeaningResolution,
  type ResolvedBehaviorMeaning,
} from '@/memory/classification-knowledge';
import { resolveEntity } from '@/memory/entity-resolution';
import { validateDirectionProfile } from '@/lib/services/direction-validation';

type TxClient = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * Canonical signature of a conditions array: normalize, then sort by type,
 * value and range, then serialize. Rule dedupe (autoCreateRule) and the
 * reviewed-activation twin guard both compare through THIS function, so any
 * change to the semantics necessarily changes both callers together.
 */
export function conditionsSig(conds: unknown[]): string {
  if (conds.length === 0) return '[]';
  const normalizedConds = normalize(conds);
  const sorted = [...normalizedConds].sort((a, b) => {
    const byType = a.type.localeCompare(b.type);
    if (byType !== 0) return byType;
    const aVal = String(a.value);
    const bVal = String(b.value);
    if (aVal < bVal) return -1;
    if (aVal > bVal) return 1;
    if (a.range && b.range) return a.range[0] - b.range[0] || a.range[1] - b.range[1];
    if (a.range) return 1;
    if (b.range) return -1;
    return 0;
  });
  return JSON.stringify(sorted.map((c) => ({ type: c.type, value: c.value, range: c.range })));
}

/**
 * BR-03: outcome of the rule-memory step. It never activates implicitly:
 * `created-inactive` is the only state that creates a rule, `unchanged-*`
 * report an existing rule left exactly as it was, and `requires-decision`
 * reports a deduplicated rule whose stored intent differs from the request so
 * a human must decide (no silent reactivation, no silent GL rewrite).
 */
export type RuleState =
  | 'created-inactive'
  | 'unchanged-active'
  | 'unchanged-inactive'
  | 'requires-decision';

export interface RuleOutcome {
  warning?: string;
  ruleState?: RuleState;
  ruleId?: string;
  ruleMessage?: string;
}

export interface ClassifyEntityInput {
  companyId: string;
  pattern: string;
  entityId?: string;
  role?: string | null;
  roles?: string[];
  glAccountCode?: string;
  source?: 'user' | 'ai';
  userId?: string;
  transactionDirection?: string | null;
  userDescription?: string | null;
  intent?: TransactionIntent | null;
  autoAssign?: boolean;
  createRule?: boolean;
  observedNameRole?: ObservedNameRole | null;
}

/**
 * Infer transaction direction from historical transactions matching the pattern.
 * Queries up to 200 BankTransactions using pattern normalization for contains match.
 * Returns 'debit' if >80% are debits, 'credit' if >80% are credits, else 'any'.
 */
export async function computeDirectionProfile(
  companyId: string,
  pattern: string,
): Promise<'debit' | 'credit' | 'any'> {
  const transactions = await db.bankTransaction.findMany({
    where: {
      statement: { bankAccount: { companyId } },
      description: { contains: normalizePattern(pattern), mode: 'insensitive' },
    },
    select: { amount: true },
    take: 200,
  });

  if (transactions.length === 0) return 'any';

  let debitCount = 0;
  let validCount = 0;
  for (const t of transactions) {
    const amount = Number(t.amount);
    if (Math.abs(amount) < 0.00001) continue;
    validCount++;
    if (amount < 0) debitCount++;
  }
  if (validCount === 0) return 'any';
  const debitPct = debitCount / validCount;
  const creditPct = 1 - debitPct;

  if (debitPct >= 0.8) return 'debit';
  if (creditPct >= 0.8) return 'credit';
  return 'any';
}



/**
 * Auto-create a BankRule linked to the given EntityContext, always inactive.
 * Dedup logic compares entityContextId + intent + transactionDirection + conditions
 * + observedNameRole (absent is null, so a legacy null-role rule still matches a
 * caller that sends no role).
 * An existing matching rule is never reactivated and never mutated: activation
 * is a separate permission (BR-03).
 */
export async function autoCreateRule(
  companyId: string,
  /** DTO with explicit user-confirmed GL — NOT EntityContext DB authority */
  dto: { entityContextId: string; pattern: string; glAccountId: string | null; conditions?: any[] },
  direction: 'debit' | 'credit' | 'any',
  intent?: TransactionIntent | null,
  tx?: TxClient,
  observedNameRole?: ObservedNameRole | null,
): Promise<RuleOutcome> {
  if (!dto.glAccountId) {
    return { warning: 'No GL account linked — rule not created' };
  }

  const client = tx || db;
  const normalizedPattern = normalizePattern(dto.pattern);
  const newConditions = dto.conditions ?? [];

  const newSig = conditionsSig(newConditions);
  const incomingNameRole = observedNameRole ?? null;

  const existingRules = await client.bankRule.findMany({
    where: { entityContextId: dto.entityContextId },
  });

  const existingMatch = existingRules.find((rule: any) => {
    const isSameIntent = rule.intent === (intent || null);
    const isSameDirection = rule.transactionDirection === direction;
    const isSameConditions = rule.conditions
      ? conditionsSig(rule.conditions as unknown[]) === newSig
      : newSig === '[]';
    const isSameObservedNameRole = (rule.observedNameRole ?? null) === incomingNameRole;
    return isSameIntent && isSameDirection && isSameConditions && isSameObservedNameRole;
  });

  if (existingMatch) {
    if (existingMatch.isActive) {
      if (existingMatch.glAccountId !== dto.glAccountId) {
        throw new ConflictError('Rule already exists with a different GL Account');
      }
      logger.info('[ENTITY RULE UNCHANGED ACTIVE]', {
        companyId,
        ruleId: existingMatch.id,
        entityContextId: dto.entityContextId,
      });
      return {
        ruleState: 'unchanged-active',
        ruleId: existingMatch.id,
        ruleMessage: 'existing active rule unchanged',
      };
    }
    // BR-03: an inactive rule is a candidate, not a pending activation.
    // Reactivating it here would grant activation through the create path and
    // would also silently rewrite its GL accounts.
    if (existingMatch.glAccountId !== dto.glAccountId) {
      logger.warn('[ENTITY RULE DECISION REQUIRED]', {
        companyId,
        ruleId: existingMatch.id,
        entityContextId: dto.entityContextId,
        storedGlAccountId: existingMatch.glAccountId,
        requestedGlAccountId: dto.glAccountId,
      });
      return {
        warning: 'Rule not created: an existing inactive rule uses a different GL account',
        ruleState: 'requires-decision',
        ruleId: existingMatch.id,
        ruleMessage:
          'existing inactive rule has a different GL account; user decision required',
      };
    }
    logger.info('[ENTITY RULE UNCHANGED INACTIVE]', {
      companyId,
      ruleId: existingMatch.id,
      entityContextId: dto.entityContextId,
    });
    return {
      ruleState: 'unchanged-inactive',
      ruleId: existingMatch.id,
      ruleMessage: 'existing inactive rule unchanged; activation requires an explicit decision',
    };
  }

  const created = await client.bankRule.create({
    data: {
      companyId,
      name: `Auto: ${dto.pattern}${intent ? ` (${intent})` : ''}`,
      conditionType: 'contains',
      conditionValue: normalizedPattern,
      conditions: newConditions.length > 0 ? newConditions : undefined,
      glAccountId: dto.glAccountId,
      transactionDirection: direction,
      priority: 5,
      isActive: false,
      entityContextId: dto.entityContextId,
      intent: intent ?? null,
      ...(incomingNameRole !== null ? { observedNameRole: incomingNameRole } : {}),
      ...(direction === 'debit' ? { debitGlAccountId: dto.glAccountId } : {}),
      ...(direction === 'credit' ? { creditGlAccountId: dto.glAccountId } : {}),
    },
  });

  return {
    ruleState: 'created-inactive',
    ruleId: created.id,
    ruleMessage: 'Rule created inactive; activation is a separate permission.',
  };
}

export async function classifyEntity(
  input: ClassifyEntityInput,
): Promise<{
  context: EntityContext;
  warning?: string;
  ruleState?: RuleState;
  ruleId?: string;
  ruleMessage?: string;
}> {
  const { companyId, pattern, role, roles, glAccountCode, source, userId, transactionDirection, userDescription, intent, autoAssign, createRule, observedNameRole } = input;
  const decidedToCreate = createRule === true;
  // Match the downstream autoAssign truthiness boundary before any writes.
  const automaticOperation = decidedToCreate || Boolean(autoAssign);
  const direction = transactionDirection === 'debit' || transactionDirection === 'credit'
    ? transactionDirection : undefined;
  if (automaticOperation && !direction) {
    throw new ValidationError('Movement direction must be debit or credit.');
  }
  const finalRole = role ?? 'OTRO';
  const finalRoles = roles?.length ? roles : undefined;
  const trimmedUserDescription = typeof userDescription === 'string' ? userDescription.trim() : userDescription;

  if ((intent === 'OTHER' || finalRole === 'OTRO') && !trimmedUserDescription) {
    throw new ValidationError('userDescription is required when intent is OTHER or role is OTRO');
  }

  if (decidedToCreate && (!intent || !glAccountCode)) {
    throw new ValidationError('Intent and GL account are required when createRule is true');
  }

  let glAccountId: string | null = null;
  if (glAccountCode) {
    const acc = await db.glAccount.findFirst({
      where: { companyId, code: glAccountCode, isActive: true },
    });
    if (acc) glAccountId = acc.id;
  }

  if (decidedToCreate && glAccountCode && !glAccountId) {
    throw new ValidationError(`GL account not found: ${glAccountCode}`);
  }

  // Validate accounting direction only on the rule-creation path, before any
  // EntityContext / BankRule / role-memory writes occur. Relationship-only and
  // identity confirmation saves (BR-04) remain untouched.
  if (automaticOperation && direction && intent && glAccountId) {
    try {
      await validateDirectionProfile(
        companyId,
        direction === 'debit' ? glAccountId : null,
        direction === 'credit' ? glAccountId : null,
      );
    } catch (validationErr: unknown) {
      throw new ValidationError(
        validationErr instanceof Error
          ? validationErr.message
          : 'Direction profile validation failed',
      );
    }
  }

  async function projectRole(
    context: EntityContext,
    client: Parameters<typeof createAdapter>[0],
    runTransaction: Parameters<typeof createAdapter>[1],
    entityId: string | null,
  ) {
    try {
      const bridge = await recordEntityRoleKnowledge(
        createAdapter(client, runTransaction),
        companyId,
        {
          entityContextId: context.id,
          pattern: context.pattern,
          entityId,
          role: context.role,
          roles: context.roles
            ? (JSON.parse(context.roles) as string[])
            : null,
          source: source === 'ai' ? 'system_suggested' : 'user_confirmed',
          actor: userId,
        },
      );
      if (bridge.status === 'ERROR') {
        if (entityId !== null) throw new Error(bridge.error || 'Role memory unavailable');
        logger.info('[ROLE MEMORY BRIDGE FAILED]', {
          companyId,
          pattern,
          error: bridge.error,
        });
      }
    } catch (error) {
      logger.info('[ROLE MEMORY BRIDGE FAILED]', {
        companyId,
        pattern,
        error: error instanceof Error ? error.message : String(error),
      });
      if (entityId !== null) throw error;
    }
  }

  const txResult = await db.$transaction(async (tx) => {
    let canonicalPattern = pattern;
    if (input.entityId !== undefined) {
      if (typeof input.entityId !== 'string' || !input.entityId.trim() || typeof pattern !== 'string' || !pattern.trim()) throw new ValidationError('Invalid entity identity.');
      const locked = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM "Company" WHERE id = ${companyId} FOR UPDATE`);
      if (!locked.length) throw new ValidationError('Identity must be confirmed for this company');
      const records = await tx.companyKnowledge.findMany({ where: { companyId, status: 'active' } });
      const exact = (name: string) => name.trim().replace(/\s+/g, ' ').toUpperCase();
      const owners = records.filter(record => !record.mergedIntoId &&
        [record.canonicalName, ...record.aliases].some(name => exact(name) === exact(pattern)));
      const selected = owners.find(record => record.id === input.entityId);
      if (owners.length !== 1 || !selected || selected.companyId !== companyId || selected.status !== 'active' || !['user', 'company_knowledge'].includes(selected.source)) {
        throw new ValidationError('Identity must be confirmed for this company');
      }
      canonicalPattern = selected.canonicalName;
    }
    const context = await saveContext({
      companyId,
      pattern: canonicalPattern,
      role: finalRole,
      roles: finalRoles,
      glAccountId,
      source: source ?? 'user',
      userId,
      ...(transactionDirection !== undefined ? { transactionDirection } : {}),
      ...(trimmedUserDescription != null ? { userDescription: trimmedUserDescription } : {}),
      ...(autoAssign ? { autoAssignedAt: new Date() } : {}),
    }, tx);

    let warning: string | undefined;
    let ruleOutcome: RuleOutcome = {};
    if (automaticOperation && direction) {
      if (intent && glAccountId) {
        ruleOutcome = await autoCreateRule(companyId, { entityContextId: context.id, pattern, glAccountId }, direction, intent, tx, observedNameRole);
        warning = ruleOutcome.warning;
      } else {
        warning = 'No rule created: intent or GL account not specified';
      }
    }

    if (input.entityId !== undefined) {
      const client = tx as unknown as Parameters<typeof createAdapter>[0];
      await projectRole(context, client, (fn) => fn(client), input.entityId);
    }

    logger.info('[ENTITY CLASSIFIED]', { companyId, pattern, role: finalRole, roles: finalRoles, warning, ruleState: ruleOutcome.ruleState, ruleId: ruleOutcome.ruleId });

    return { context, warning, ...ruleOutcome };
  });

  // Preserve the existing best-effort, post-commit bridge for legacy name-only
  // callers. ID-bound calls project inside the lock-owning transaction instead.
  if (txResult.context && input.entityId === undefined) {
    await projectRole(txResult.context, db, (fn) => db.$transaction(fn), null);
  }

  return txResult;
}

export async function getEntityCandidates(companyId: string): Promise<EntityCandidate[]> {
  const bankAccounts = await db.bankAccount.findMany({
    where: { companyId, isActive: true },
    select: { id: true },
  });

  if (bankAccounts.length === 0) return [];

  const transactions = await db.bankTransaction.findMany({
    where: eligibleForClassificationWhere({
      statement: { bankAccountId: { in: bankAccounts.map((a) => a.id) } },
    }),
    select: { description: true, amount: true, date: true, id: true },
    take: 2000,
  });

  if (transactions.length === 0) return [];

  const config = loadConfig();
  const raw = transactions.map((t) => ({
    description: t.description,
    amount: t.amount,
    date: t.date instanceof Date ? t.date.toISOString() : String(t.date),
    id: t.id,
  }));

  const candidates = clusterCandidates(raw, config);

  const existingContexts = await db.entityContext.findMany({
    where: { companyId },
  });
  const contextByPattern = new Map(existingContexts.map((c) => [c.pattern.toLowerCase(), c]));

  const rules = await db.bankRule.findMany({
    where: { companyId, isActive: true },
    select: { conditionValue: true, conditions: true },
  });

  return candidates
    .map((c) => {
      const patternLower = c.canonicalName.toLowerCase();
      const ctx = contextByPattern.get(patternLower);

      if (ctx) return null;

      const hasRule = rules.some((rule) => {
        if (rule.conditionValue && String(rule.conditionValue).toLowerCase().includes(patternLower))
          return true;
        if (Array.isArray(rule.conditions)) {
          return (rule.conditions as Array<{ value: unknown }>).some((cond) =>
            String(cond.value).toLowerCase().includes(patternLower),
          );
        }
        return false;
      });

      if (hasRule) return null;

      c.hasContext = false;
      c.contextRole = '';
      c.suggestedAccountId = undefined;
      c.suggestedAccountCode = undefined;

      return c;
    })
    .filter((c): c is EntityCandidate => c !== null);
}

// ─── BR-04 part 1 — identity + remembered meaning (READ ONLY) ────────────
//
// One read path answers exactly four questions and nothing else:
//   1. Identity confirmed                      → identity.status CONFIRMED
//   2. Identity known, meaning never decided    → meaning.status PENDING
//   3. Meaning confirmed and remembered         → meaning.status CONFIRMED
//   4. Meaning contradictory / ambiguous        → meaning.status CONTRADICTORY
//
// TRUTH SOURCES (existing structures only):
//   - CompanyKnowledge (canonicalName + aliases, source 'user' |
//     'company_knowledge', status active, not merged) = identity. A rule name is
//     never an identity and AI provenance never confirms one.
//   - MemoryItem type 'classification' read through lookupTreatment = the
//     remembered treatment (0 → PENDING, 1 → CONFIRMED, >1 → CONTRADICTORY).
//   - EntityContext is NOT read here, and its glAccountId is never used as
//     meaning: a business-context account is not a confirmed treatment.
//
// This path writes nothing: no MemoryItem, no CompanyKnowledge, no BankRule, no
// EntityContext, and no journal. Confirming a meaning is a separate explicit
// human action that this order deliberately does not add.

export type IdentityEnvelopeStatus = 'CONFIRMED' | 'PENDING' | 'CONTRADICTORY';
export type MeaningEnvelopeStatus = 'PENDING' | 'CONFIRMED' | 'CONTRADICTORY';

export type MovementDirection = 'debit' | 'credit';

/** Business context (role/direction) is deliberately absent: not a meaning. */
export interface IdentityMeaningEnvelope {
  identity: {
    status: IdentityEnvelopeStatus;
    entityId: string | null;
    source: string | null;
  };
  meaning: {
    status: MeaningEnvelopeStatus;
    glAccountId: string | null;
    direction: 'debit' | 'credit' | 'any' | null;
    confidence: ConfidenceLevel | null;
    itemId: string | null;
  };
}

/** CompanyKnowledge provenance that counts as a confirmed identity. */
const CONFIRMED_IDENTITY_SOURCES: readonly string[] = ['user', 'company_knowledge'];

function emptyMeaning(status: MeaningEnvelopeStatus): IdentityMeaningEnvelope['meaning'] {
  return { status, glAccountId: null, direction: null, confidence: null, itemId: null };
}

function pendingEnvelope(): IdentityMeaningEnvelope {
  return {
    identity: { status: 'PENDING', entityId: null, source: null },
    meaning: emptyMeaning('PENDING'),
  };
}

function isMovementDirection(value: unknown): value is MovementDirection {
  return value === 'debit' || value === 'credit';
}

async function loadConfirmedIdentity(companyId: string, entityId: string) {
  const record = await db.companyKnowledge.findFirst({
    where: { id: entityId, companyId, status: 'active', mergedIntoId: null },
    select: { id: true, source: true },
  });
  if (!record || !CONFIRMED_IDENTITY_SOURCES.includes(record.source)) return null;
  return record;
}

async function isAccreditedLegacyHumanTreatment(
  companyId: string,
  memoryItemId: string,
): Promise<boolean> {
  const item = await db.memoryItem.findFirst({
    where: { id: memoryItemId, companyId, status: 'active' },
    select: { sourceAuthor: true, sourceName: true, content: true },
  });
  if (!item) return false;
  const author = typeof item.sourceAuthor === 'string' ? item.sourceAuthor.trim() : '';
  if (!author || author === 'system' || author === 'anonymous') return false;
  if (item.sourceName !== 'correction' && item.sourceName !== 'behavior_meaning_confirmation') {
    return false;
  }
  try {
    const parsed = JSON.parse(item.content) as { source?: unknown };
    return parsed.source === 'user_correction';
  } catch {
    return false;
  }
}

/** 0 active treatments → PENDING, accredited certain human → CONFIRMED, provisional/unaccredited → PENDING, >1 → CONTRADICTORY. */
async function readMeaningEnvelope(
  companyId: string,
  entityId: string,
  direction?: MovementDirection,
): Promise<IdentityMeaningEnvelope['meaning']> {
  const treatment = await lookupTreatment(
    createAdapter(db, (fn) => db.$transaction(fn)),
    companyId,
    entityId,
    direction,
  );
  if (treatment.status === 'FOUND') {
    const accredited =
      treatment.confidence === 'certain' &&
      (await isAccreditedLegacyHumanTreatment(companyId, treatment.memoryItemId));
    return {
      status: accredited ? 'CONFIRMED' : 'PENDING',
      glAccountId: treatment.glAccountId,
      direction: treatment.direction,
      confidence: treatment.confidence,
      itemId: treatment.memoryItemId,
    };
  }
  // Ambiguous treatment is a human decision, never a guess: expose no GL.
  if (treatment.status === 'ERROR') return emptyMeaning('CONTRADICTORY');
  return emptyMeaning('PENDING');
}

/**
 * Read the identity + meaning envelope for ONE subject.
 *
 * Identity is confirmed only by an active CompanyKnowledge record whose source
 * is 'user' or 'company_knowledge'; an approximate textual match never confirms
 * an identity (resolveEntity CANDIDATE) and an ambiguous exact match is
 * reported as CONTRADICTORY so a human decides.
 *
 * The meaning is only read when identity is CONFIRMED; otherwise it stays
 * PENDING with every field null — no treatment is invented from a pattern, a
 * rule name, or an EntityContext account.
 */
export async function readIdentityMeaningEnvelope(
  companyId: string,
  subject: { entityId?: string | null; description?: string | null; direction?: string | null },
): Promise<IdentityMeaningEnvelope> {
  if (!companyId || typeof companyId !== 'string') {
    throw new ValidationError('Invalid companyId');
  }
  const direction = isMovementDirection(subject.direction) ? subject.direction : undefined;

  if (typeof subject.entityId === 'string' && subject.entityId.trim()) {
    const record = await loadConfirmedIdentity(companyId, subject.entityId);
    if (!record) return pendingEnvelope();
    return {
      identity: { status: 'CONFIRMED', entityId: record.id, source: record.source },
      meaning: await readMeaningEnvelope(companyId, record.id, direction),
    };
  }

  if (typeof subject.description !== 'string' || !subject.description.trim()) {
    throw new ValidationError('entityId or description is required');
  }

  const resolution = await resolveEntity(companyId, subject.description);
  if (resolution.status === 'ERROR') {
    // Two distinct exact identities own this text: a human must decide.
    return {
      identity: { status: 'CONTRADICTORY', entityId: null, source: null },
      meaning: emptyMeaning('PENDING'),
    };
  }
  if (resolution.status !== 'KNOWN') return pendingEnvelope();

  // An exact textual match on unconfirmed provenance (e.g. AI) is not identity.
  const record = await loadConfirmedIdentity(companyId, resolution.entityId);
  if (!record) return pendingEnvelope();
  return {
    identity: { status: 'CONFIRMED', entityId: record.id, source: record.source },
    meaning: await readMeaningEnvelope(companyId, record.id, direction),
  };
}

export interface IdentityMeaningSubject {
  /** Only a resolved confirmed identity id; null means "not confirmed yet". */
  entityId?: string | null;
  direction?: string | null;
}

/**
 * Batch form of the same envelope, for advisory lists. Identity is verified with
 * ONE CompanyKnowledge read and the treatment of each distinct entity/direction
 * is resolved once through lookupTreatment — the treatment rules are never
 * re-implemented here.
 */
export async function readIdentityMeaningEnvelopes(
  companyId: string,
  subjects: IdentityMeaningSubject[],
): Promise<IdentityMeaningEnvelope[]> {
  if (!companyId || typeof companyId !== 'string') {
    throw new ValidationError('Invalid companyId');
  }

  const entityIds = [...new Set(subjects
    .map((subject) => subject.entityId)
    .filter((value): value is string => typeof value === 'string' && value.length > 0))];

  const confirmed = new Map<string, string>();
  if (entityIds.length > 0) {
    const records = await db.companyKnowledge.findMany({
      where: { companyId, status: 'active', mergedIntoId: null, id: { in: entityIds } },
      select: { id: true, source: true },
    });
    for (const record of records) {
      if (CONFIRMED_IDENTITY_SOURCES.includes(record.source)) confirmed.set(record.id, record.source);
    }
  }

  const meaningCache = new Map<string, IdentityMeaningEnvelope['meaning']>();
  const envelopes: IdentityMeaningEnvelope[] = [];
  for (const subject of subjects) {
    const entityId = typeof subject.entityId === 'string' && subject.entityId ? subject.entityId : null;
    const source = entityId ? confirmed.get(entityId) : undefined;
    if (!entityId || !source) {
      envelopes.push(pendingEnvelope());
      continue;
    }
    const direction = isMovementDirection(subject.direction) ? subject.direction : undefined;
    const cacheKey = `${entityId}|${direction ?? '*'}`;
    let meaning = meaningCache.get(cacheKey);
    if (!meaning) {
      meaning = await readMeaningEnvelope(companyId, entityId, direction);
      meaningCache.set(cacheKey, meaning);
    }
    envelopes.push({ identity: { status: 'CONFIRMED', entityId, source }, meaning });
  }
  return envelopes;
}

export interface BehaviorMeaningSubject {
  entityId?: string | null;
  direction?: string | null;
  bankAccountId?: string | null;
  description?: string | null;
  reference?: string | null;
  amount?: number | null;
}

function hasObservableBehaviorContext(subject: BehaviorMeaningSubject): boolean {
  const hasDesc = typeof subject.description === 'string' && subject.description.trim().length > 0;
  const hasRef = typeof subject.reference === 'string' && subject.reference.trim().length > 0;
  const hasAmount = typeof subject.amount === 'number' && Number.isFinite(subject.amount);
  return hasDesc || hasRef || hasAmount;
}

/**
 * Additive multi-behavior reader backed by resolveEntityBehaviorMeaning.
 * Requires confirmed identity + explicit direction + observable movement context;
 * returns NOT_FOUND rather than guessing when context is missing.
 */
export async function readEntityBehaviorMeaning(
  companyId: string,
  subject: BehaviorMeaningSubject,
): Promise<BehaviorMeaningResolution> {
  const results = await readEntityBehaviorMeanings(companyId, [subject]);
  return results[0] ?? { status: 'NOT_FOUND' };
}

export async function readEntityBehaviorMeanings(
  companyId: string,
  subjects: BehaviorMeaningSubject[],
): Promise<BehaviorMeaningResolution[]> {
  if (!companyId || typeof companyId !== 'string') {
    throw new ValidationError('Invalid companyId');
  }
  if (subjects.length === 0) return [];

  const entityIds = [
    ...new Set(
      subjects
        .map((s) => s.entityId)
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0),
    ),
  ];

  const confirmedIds = new Set<string>();
  if (entityIds.length > 0) {
    const records = await db.companyKnowledge.findMany({
      where: { companyId, status: 'active', mergedIntoId: null, id: { in: entityIds } },
      select: { id: true, source: true },
    });
    for (const record of records) {
      if (CONFIRMED_IDENTITY_SOURCES.includes(record.source)) {
        confirmedIds.add(record.id);
      }
    }
  }

  const adapter = createAdapter(db, (fn) => db.$transaction(fn));
  const cache = new Map<string, BehaviorMeaningResolution>();
  const results: BehaviorMeaningResolution[] = [];

  for (const subject of subjects) {
    const entityId = typeof subject.entityId === 'string' ? subject.entityId.trim() : '';
    const direction = isMovementDirection(subject.direction) ? subject.direction : undefined;
    if (!entityId || !confirmedIds.has(entityId) || !direction || !hasObservableBehaviorContext(subject)) {
      results.push({ status: 'NOT_FOUND' });
      continue;
    }

    const query = {
      companyId,
      entityId,
      direction,
      bankAccountId: subject.bankAccountId ?? null,
      description: subject.description ?? null,
      reference: subject.reference ?? null,
      amount: typeof subject.amount === 'number' && Number.isFinite(subject.amount) ? subject.amount : null,
    };
    const cacheKey = JSON.stringify(query);
    let resolved = cache.get(cacheKey);
    if (!resolved) {
      resolved = await resolveEntityBehaviorMeaning(adapter, query);
      cache.set(cacheKey, resolved);
    }
    results.push(resolved);
  }

  return results;
}

/**
 * Combine behavior resolutions across a candidate's movement groups without
 * arbitrarily picking a winner when distinct behaviors apply.
 */
export function combineBehaviorMeaningResolutions(
  resolutions: BehaviorMeaningResolution[],
): BehaviorMeaningResolution {
  for (const res of resolutions) {
    if (res.status === 'CONFLICT') return res;
  }

  const candidatesById = new Map<string, { meaning: ResolvedBehaviorMeaning; confirmed: boolean }>();
  for (const res of resolutions) {
    if (res.status === 'FOUND_CONFIRMED') {
      const prev = candidatesById.get(res.meaning.itemId);
      candidatesById.set(res.meaning.itemId, {
        meaning: res.meaning,
        confirmed: prev ? prev.confirmed : true,
      });
    } else if (res.status === 'FOUND_TENTATIVE') {
      candidatesById.set(res.meaning.itemId, { meaning: res.meaning, confirmed: false });
    } else if (res.status === 'MULTIPLE_CANDIDATES') {
      for (const candidate of res.candidates) {
        if (!candidatesById.has(candidate.itemId)) {
          candidatesById.set(candidate.itemId, {
            meaning: candidate,
            confirmed: candidate.confidence === 'certain',
          });
        }
      }
    }
  }

  if (candidatesById.size === 0) {
    return { status: 'NOT_FOUND' };
  }
  if (candidatesById.size === 1) {
    const only = [...candidatesById.values()][0]!;
    return only.confirmed
      ? { status: 'FOUND_CONFIRMED', meaning: only.meaning }
      : { status: 'FOUND_TENTATIVE', meaning: only.meaning };
  }
  return {
    status: 'MULTIPLE_CANDIDATES',
    candidates: [...candidatesById.values()].map((entry) => entry.meaning),
  };
}

export async function getKnownSocioPatterns(
  companyId: string,
  reader: Pick<typeof db, 'entityContext'> = db,
): Promise<string[]> {
  const contexts = await reader.entityContext.findMany({
    where: { companyId },
    select: { pattern: true, role: true, roles: true },
  });

  const patterns: string[] = [];
  for (const ctx of contexts) {
    const roles: string[] = ctx.roles ? JSON.parse(ctx.roles) : [ctx.role];
    if (roles.includes('SOCIO')) {
      patterns.push(ctx.pattern.toLowerCase());
    }
  }
  return patterns;
}
