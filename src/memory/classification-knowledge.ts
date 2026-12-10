// Knowledge Engine — Classification Knowledge
// Read/write layer for transaction classification patterns.
// Uses existing MemoryService (C1-C11) without modifying PR2.
// Pattern: description normalization → glAccountId mapping per company.

import { createHash } from 'crypto';
import type { ConfidenceLevel } from '@prisma/client';
import { MemoryAdapter } from './adapter';
import type { MemoryPrismaClient, TransactionRunner } from './prisma-types';
import { EXPECTED_DIRECTION } from '@/lib/constants/entity-roles';
import { TRANSACTION_INTENT_VALUES, type TransactionIntent } from '@/lib/constants/transaction-intent';
import * as requestContextStorage from '@/lib/context-storage';

// ─── Content format ─────────────────────────────────────────────

/**
 * Provenance of the human correction that produced this knowledge.
 * §GAP8-2A: single named union for every correction-originated write —
 * the UI/API only propagate it; the learning authority never invents it.
 */
export type CorrectionSource = 'user_correction' | 'import_correction';

export interface ClassificationContent {
  /** Normalized bank description pattern */
  pattern: string;
  /** GL account to assign when matched */
  glAccountId: string;
  /** Transaction direction hint */
  direction: 'debit' | 'credit' | 'any';
  /** What produced this knowledge */
  source: CorrectionSource;
  /** Original transaction ID for traceability */
  transactionId?: string;
  /** Entity identity reference (CompanyKnowledge.id) — Phase 2: entity→treatment */
  entityId?: string;
}

const TYPE = 'classification';

// ─── G1 — authority monotonicity (BR-04 risk item 3) ────────────
// A HUMAN-CONFIRMED treatment — an ACTIVE classification item whose stored
// provenance is 'user_correction' — is never silently overwritten by an
// ordinary import / AI / reclassification write. No schema change, no actor
// column, no new endpoint (all deferred): the authority dimension available
// today is the authenticated server request context (context-storage
// AsyncLocalStorage, written by the HTTP boundary from the session — never by
// a request body) combined with the declared provenance.
//
// Moving a human treatment therefore requires a NEW HUMAN DECISION through the
// deferred explicit confirm-meaning path. Until it exists, the refusal is
// explicit (ERROR + this exact reason), never a silent pass.
export const HUMAN_CONFIRMED_TREATMENT_REQUIRES_NEW_DECISION =
  'Human-confirmed treatment requires a new human decision';

/**
 * Read the ambient request context defensively.
 *
 * Some suites replace '@/lib/context-storage' with a PARTIAL mock, so the
 * reader is looked up at call time instead of being destructured at import
 * time: a missing export degrades to "no context" (default deny), it never
 * throws inside a write path.
 */
function currentRequestContext(): { userId?: string; companyId?: string } | undefined {
  const read = (requestContextStorage as { getRequestContext?: unknown }).getRequestContext;
  if (typeof read !== 'function') return undefined;
  try {
    return (read as () => { userId?: string; companyId?: string } | undefined)();
  } catch {
    return undefined;
  }
}

/**
 * Is this write executing inside an AUTHENTICATED server request context for
 * the same company?
 *
 * The context is populated only by the HTTP boundary from the session; the
 * 'anonymous' sentinel apiHandler writes for unauthenticated requests is NOT a
 * human session. No context at all (in-process caller) is NOT human authority
 * either: the guard defaults to deny.
 */
export function hasHumanSessionAuthority(companyId: string): boolean {
  const context = currentRequestContext();
  if (!context) return false;
  return Boolean(context.userId) && context.userId !== 'anonymous' && context.companyId === companyId;
}

// ─── Adapter factory (type-safe boundary) ───────────────────────

/**
 * Create a MemoryAdapter from the project's Prisma client.
 * Accepts any client that satisfies the MemoryPrismaClient contract,
 * including the extended client returned by $extends().
 *
 * @param client - The Prisma client (satisfies MemoryPrismaClient)
 * @param runTx - Transaction runner, typically `(fn) => db.$transaction(fn)`
 */
export function createAdapter(client: MemoryPrismaClient, runTx: TransactionRunner): MemoryAdapter {
  return new MemoryAdapter(client, runTx);
}

// ─── Normalization ──────────────────────────────────────────────

/** Normalize a bank description for matching. */
export function normalizeDescription(raw: string): string {
  return raw
    .toUpperCase()
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[^\w\s]/g, '')
    .substring(0, 200);
}

// ─── Result types ───────────────────────────────────────────────

export interface LearnSuccess {
  ok: true;
  action: 'recorded' | 'updated' | 'no_op';
  itemId: string;
}

export interface LearnFailure {
  ok: false;
  error: string;
}

export type LearnResult = LearnSuccess | LearnFailure;

// ─── Write ──────────────────────────────────────────────────────

/**
 * Learn from a confirmed user correction.
 *
 * Identity: companyId + type + normalized pattern = one logical item.
 *
 * First correction: record() → new MemoryItem (C1).
 * Same classification again: no-op.
 * Different classification for same pattern: update() → C4/C5
 *   (preserves previous version in append-only version history).
 *
 * Returns a result indicating what happened. Never throws.
 * Caller decides policy on failure.
 */
export async function learnFromCorrection(
  adapter: MemoryAdapter,
  companyId: string,
  description: string,
  glAccountId: string,
  direction: 'debit' | 'credit' | 'any',
  transactionId: string,
): Promise<LearnResult> {
  try {
    const pattern = normalizeDescription(description);
    if (!pattern) {
      return { ok: false, error: 'empty_pattern' };
    }

    const content: ClassificationContent = {
      pattern,
      glAccountId,
      direction,
      source: 'user_correction',
      transactionId,
    };
    const contentStr = JSON.stringify(content);

    // C2: Check if exact content already exists (same pattern + same GL)
    const existing = await adapter.getExactContentByType(companyId, TYPE, contentStr);
    if (existing) {
      return { ok: true, action: 'no_op', itemId: existing.id };
    }

    // C2: Find existing item with same pattern (deterministic via getByType)
    const allClassifications = await adapter.getByType(companyId, TYPE);
    const samePattern = allClassifications.find((item) => {
      if (item.status !== 'active') return false;
      try {
        const parsed = JSON.parse(item.content) as ClassificationContent;
        return parsed.pattern === pattern;
      } catch {
        return false;
      }
    });

    if (samePattern) {
      const existingContent = JSON.parse(samePattern.content) as ClassificationContent;

      if (existingContent.glAccountId === glAccountId) {
        // Same classification — no-op
        return { ok: true, action: 'no_op', itemId: samePattern.id };
      }

      // Different classification for same pattern — C4/C5: update + version
      // The previous content is preserved in MemoryVersion (append-only)
      await adapter.update(samePattern.id, contentStr, companyId);
      return { ok: true, action: 'updated', itemId: samePattern.id };
    }

    // New pattern — C1: record
    const item = await adapter.record({
      content: contentStr,
      type: TYPE,
      companyId,
      sourceAuthor: 'user',
      sourceName: 'correction',
      sourceObservedAt: new Date(),
      confidence: 'tentative',
    });
    return { ok: true, action: 'recorded', itemId: item.id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ─── Entity-Aware Learning (Phase 3) ────────────────────────────

export interface EntityLearnCreated {
  status: 'CREATED';
  itemId: string;
}

export interface EntityLearnUnchanged {
  status: 'UNCHANGED';
  itemId: string;
}

export interface EntityLearnUpdated {
  status: 'UPDATED';
  itemId: string;
}

export interface EntityLearnAmbiguous {
  status: 'ERROR';
  reason: string;
}

export type EntityLearnResult = EntityLearnCreated | EntityLearnUnchanged | EntityLearnUpdated | EntityLearnAmbiguous;

/**
 * Learn or correct the accounting treatment for a known entity.
 *
 * Identity: companyId + entityId = one logical treatment.
 *
 * Behavior:
 *   0 active treatments → CREATED (C1: new MemoryItem with entityId)
 *   1 active, same GL + direction → UNCHANGED (no-op)
 *   1 active, different GL or direction → UPDATED (C4/C5: update + version)
 *   1 active, HUMAN-CONFIRMED (content.source 'user_correction') and the
 *     incoming write is not human-authorized → ERROR, nothing modified (G1)
 *   >1 active → ERROR (ambiguous, nothing modified)
 *
 * Treatment equality: glAccountId + direction.
 * source and transactionId are metadata, not part of treatment identity.
 *
 * Does NOT call AI, read EntityContext, or invoke the rule engine.
 * Does NOT require a pattern/description for identity.
 *
 * @param adapter - MemoryAdapter for data access
 * @param companyId - Tenant scope (mandatory)
 * @param entityId - Entity identity from CompanyKnowledge (mandatory)
 * @param glAccountId - GL account to assign (mandatory)
 * @param direction - Transaction direction (mandatory)
 * @param source - What produced this knowledge
 * @param transactionId - Optional original transaction ID
 * @returns EntityLearnResult: CREATED, UNCHANGED, UPDATED, or ERROR
 */
export async function learnEntityTreatment(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  glAccountId: string,
  direction: 'debit' | 'credit' | 'any',
  source: CorrectionSource,
  transactionId?: string,
): Promise<EntityLearnResult> {
  if (!companyId || typeof companyId !== 'string') {
    return { status: 'ERROR', reason: 'Invalid companyId' };
  }

  if (!entityId || typeof entityId !== 'string') {
    return { status: 'ERROR', reason: 'Invalid entityId' };
  }

  if (!glAccountId || typeof glAccountId !== 'string') {
    return { status: 'ERROR', reason: 'Invalid glAccountId' };
  }

  if (!direction || !['debit', 'credit', 'any'].includes(direction)) {
    return { status: 'ERROR', reason: 'Invalid direction' };
  }

  try {
    // C2: deterministic lookup — all classification items for this company
    const allClassifications = await adapter.getByType(companyId, TYPE);

    // Collect ALL active items matching this entityId
    const matches: Array<{ id: string; content: ClassificationContent }> = [];

    for (const item of allClassifications) {
      if (item.status !== 'active') continue;

      try {
        const content = JSON.parse(item.content) as ClassificationContent;
        if (content.entityId === entityId) {
          matches.push({ id: item.id, content });
        }
      } catch {
        // Malformed content — skip
      }
    }

    // Multiple active treatments → ambiguous, don't touch
    if (matches.length > 1) {
      return {
        status: 'ERROR',
        reason: `Ambiguous active treatment for entity ${entityId}: ${matches.length} active treatments found`,
      };
    }

    const newContent: ClassificationContent = {
      pattern: '',
      glAccountId,
      direction,
      source,
      transactionId,
      entityId,
    };
    const newContentStr = JSON.stringify(newContent);

    // Zero matches → CREATED
    if (matches.length === 0) {
      const item = await adapter.record({
        content: newContentStr,
        type: TYPE,
        companyId,
        sourceAuthor: 'user',
        sourceName: source === 'user_correction' ? 'correction' : 'import',
        sourceObservedAt: new Date(),
        confidence: 'tentative',
      });
      return { status: 'CREATED', itemId: item.id };
    }

    // Exactly one match — check treatment equality
    const current = matches[0];

    if (current.content.glAccountId === glAccountId && current.content.direction === direction) {
      // Same treatment → UNCHANGED
      return { status: 'UNCHANGED', itemId: current.id };
    }

    // G1 — authority monotonicity: an import / AI / ordinary reclassification
    // write must never silently replace a human-confirmed treatment. No
    // content write, no version row, no confidence raise, no journal effect:
    // the human decision stands until a NEW human decision replaces it.
    if (
      current.content.source === 'user_correction'
      && !(source === 'user_correction' && hasHumanSessionAuthority(companyId))
    ) {
      return { status: 'ERROR', reason: HUMAN_CONFIRMED_TREATMENT_REQUIRES_NEW_DECISION };
    }

    // Different treatment → UPDATED (C4/C5)
    await adapter.update(current.id, newContentStr, companyId);
    return { status: 'UPDATED', itemId: current.id };
  } catch (error) {
    return {
      status: 'ERROR',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

// ─── Read ───────────────────────────────────────────────────────

export interface KEHit {
  kind: 'hit';
  glAccountId: string;
  direction: 'debit' | 'credit' | 'any';
  confidence: ConfidenceLevel;
  itemId: string;
}

export interface KEMiss {
  kind: 'miss';
}

export type KEHitOrMiss = KEHit | KEMiss;

/**
 * Look up classification knowledge before the rule engine.
 *
 * Deterministic lookup: getByType (C2) → in-memory pattern filter.
 * Does NOT depend on pg_trgm similarity ranking.
 *
 * Returns KEHit if a known pattern matches, KEMiss otherwise.
 */
export async function lookupClassification(
  adapter: MemoryAdapter,
  companyId: string,
  description: string,
): Promise<KEHit | KEMiss> {
  const pattern = normalizeDescription(description);
  if (!pattern) return { kind: 'miss' };

  // C2: deterministic lookup — all classification items for this company
  const allClassifications = await adapter.getByType(companyId, TYPE);

  for (const item of allClassifications) {
    if (item.status !== 'active') continue;

    try {
      const content = JSON.parse(item.content) as ClassificationContent;
      if (content.pattern === pattern) {
        return {
          kind: 'hit',
          glAccountId: content.glAccountId,
          direction: content.direction,
          confidence: item.confidence as ConfidenceLevel,
          itemId: item.id,
        };
      }
    } catch {
      // Malformed content — skip
    }
  }

  return { kind: 'miss' };
}

// ─── Classification Observations (GENERALIZACIÓN-002) ─────────────

export const OBSERVATION_TYPE = 'classification_observation';

/**
 * Observation content stored in MemoryItem.content JSON.
 * Represents one confirmed classification observation for an entity.
 */
export interface ClassificationObservation {
  /** Entity identity reference (CompanyKnowledge.id) */
  entityId: string;
  /** Original bank transaction description — preserved, not normalized */
  originalDescription: string;
  /** GL account confirmed for this observation */
  glAccountId: string;
  /** Transaction direction confirmed for this observation */
  direction: 'debit' | 'credit' | 'any';
  /** What produced this observation */
  source: CorrectionSource;
  /** Original transaction ID for traceability */
  transactionId?: string;
}

/**
 * Result of recording a classification observation.
 */
export interface ObservationRecordResult {
  ok: true;
  observationId: string;
}

export interface ObservationRecordFailure {
  ok: false;
  error: string;
}

export type ObservationRecordOutput = ObservationRecordResult | ObservationRecordFailure;

/**
 * Record a classification observation independently of treatment learning.
 *
 * A new observation is recorded even when the treatment is UNCHANGED,
 * because an additional observation constitutes new evidence.
 *
 * Identity: MemoryItem.id is unique per observation.
 * Two transactions with identical descriptions produce two separate observations.
 * Idempotency: same transactionId + same companyId → returns existing observation.
 *
 * @param adapter - MemoryAdapter for data access
 * @param companyId - Tenant scope (mandatory)
 * @param observation - The observation data to persist
 * @returns ObservationRecordResult with the observation's MemoryItem ID
 */
export async function recordClassificationObservation(
  adapter: MemoryAdapter,
  companyId: string,
  observation: ClassificationObservation,
): Promise<ObservationRecordOutput> {
  try {
    if (!companyId || typeof companyId !== 'string') {
      return { ok: false, error: 'Invalid companyId' };
    }
    if (!observation.entityId || typeof observation.entityId !== 'string') {
      return { ok: false, error: 'Invalid entityId' };
    }
    if (!observation.originalDescription || typeof observation.originalDescription !== 'string') {
      return { ok: false, error: 'Invalid originalDescription' };
    }
    if (!observation.glAccountId || typeof observation.glAccountId !== 'string') {
      return { ok: false, error: 'Invalid glAccountId' };
    }

    const contentStr = JSON.stringify(observation);

    // Idempotency: if same transactionId already recorded for this company, return existing
    if (observation.transactionId) {
      const existing = await adapter.getExactContentByType(companyId, OBSERVATION_TYPE, contentStr);
      if (existing) {
        return { ok: true, observationId: existing.id };
      }
    }

    // C1: record new observation
    const item = await adapter.record({
      content: contentStr,
      type: OBSERVATION_TYPE,
      companyId,
      sourceAuthor: observation.source === 'user_correction' ? 'user' : 'system',
      sourceName: observation.source,
      sourceObservedAt: new Date(),
      confidence: 'tentative',
    });

    return { ok: true, observationId: item.id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

// ─── §GAP8-2B — Rule execution evidence (advisory / statistical) ─────────
/**
 * Statistical evidence produced by REAL rule executions, reusing the
 * MemoryItem infrastructure (C6 free-form type label — no schema change).
 *
 * Advisory contract (§GAP8-2B):
 *  - Evidence can be aggregated and consulted as future decision context.
 *  - It NEVER auto-promotes confidence (always recorded as `tentative`).
 *  - It NEVER changes glAccountId, NEVER creates CompanyKnowledge, NEVER
 *    turns a rule into permanent business truth.
 *  - Human corrections keep flowing through reclassifyTransaction and the
 *    normal C11 authority; this channel only observes.
 */

/** MemoryItem type label for rule execution evidence. */
export const RULE_EVIDENCE_TYPE = 'rule_execution_evidence';

/** Evidence kinds the rule engine can honestly attest. */
export type RuleFeedbackKind = 'RULE_MATCHED' | 'RULE_NOT_MATCHED' | 'RULE_OVERRIDDEN';

/**
 * One rule execution event. `transactionId` is the import hash or bank
 * transaction id (traceability anchor); `ruleId` anchors rule identity.
 */
export interface RuleExecutionEvidence {
  kind: RuleFeedbackKind;
  /** Winning rule identity — required for MATCHED and OVERRIDDEN. */
  ruleId?: string;
  /** GL account the rule proposed (MATCHED) or the human target (OVERRIDDEN). */
  glAccountId?: string | null;
  /** Prior GL account — OVERRIDDEN only. */
  previousGlAccountId?: string | null;
  /** Original bank description — preserved, not normalized. */
  originalDescription: string;
  direction: 'debit' | 'credit' | 'any';
  /** Import hash / bank transaction id for traceability. */
  transactionId?: string;
}

export interface RuleEvidenceRecord {
  /** MemoryItem id of the evidence (provenance anchor) */
  itemId: string;
  evidence: RuleExecutionEvidence;
}

function isValidRuleExecutionEvidence(content: unknown): content is RuleExecutionEvidence {
  if (!isRecord(content)) return false;
  if (content.kind !== 'RULE_MATCHED' && content.kind !== 'RULE_NOT_MATCHED' && content.kind !== 'RULE_OVERRIDDEN') return false;
  if (typeof content.originalDescription !== 'string' || content.originalDescription === '') return false;
  if (content.direction !== 'debit' && content.direction !== 'credit' && content.direction !== 'any') return false;
  if (content.ruleId !== undefined && content.ruleId !== null && typeof content.ruleId !== 'string') return false;
  if (content.glAccountId !== undefined && content.glAccountId !== null && typeof content.glAccountId !== 'string') return false;
  if (content.previousGlAccountId !== undefined && content.previousGlAccountId !== null && typeof content.previousGlAccountId !== 'string') return false;
  if (content.transactionId !== undefined && content.transactionId !== null && typeof content.transactionId !== 'string') return false;
  return true;
}

/** Semantic preconditions per kind — no insufficient-context records. */
function validateRuleEvidence(e: RuleExecutionEvidence): string | null {
  if (e.kind === 'RULE_MATCHED') {
    if (!e.ruleId) return 'RULE_MATCHED requires ruleId';
    if (!e.glAccountId) return 'RULE_MATCHED requires glAccountId';
  }
  if (e.kind === 'RULE_OVERRIDDEN') {
    if (!e.ruleId) return 'RULE_OVERRIDDEN requires ruleId';
    if (!e.previousGlAccountId) return 'RULE_OVERRIDDEN requires previousGlAccountId';
    if (!e.glAccountId) return 'RULE_OVERRIDDEN requires glAccountId';
    if (e.previousGlAccountId === e.glAccountId) return 'RULE_OVERRIDDEN requires an actual GL change';
  }
  return null;
}

/**
 * Persist one rule execution event as statistical evidence (tenant-scoped).
 *
 * Best-effort: never throws — evidence loss never blocks accounting or the
 * import pipeline (mirrors persistRuleExecutionAudit). Recorded with
 * confidence `tentative`; no ConfidenceLog, no treatment, no observation.
 *
 * @param adapter - MemoryAdapter for data access
 * @param companyId - Tenant scope (mandatory)
 * @param evidence - The rule execution event to persist
 */
export async function recordRuleExecutionEvidence(
  adapter: MemoryAdapter,
  companyId: string,
  evidence: RuleExecutionEvidence,
): Promise<ObservationRecordOutput> {
  try {
    if (!companyId || typeof companyId !== 'string') {
      return { ok: false, error: 'Invalid companyId' };
    }
    if (!evidence || typeof evidence !== 'object') {
      return { ok: false, error: 'Invalid evidence' };
    }
    const semanticError = validateRuleEvidence(evidence);
    if (semanticError) {
      return { ok: false, error: semanticError };
    }

    const contentStr = JSON.stringify(evidence);

    // Idempotency: same anchored event (transactionId present) is recorded once.
    if (evidence.transactionId) {
      const existing = await adapter.getExactContentByType(companyId, RULE_EVIDENCE_TYPE, contentStr);
      if (existing) {
        return { ok: true, observationId: existing.id };
      }
    }

    const item = await adapter.record({
      content: contentStr,
      type: RULE_EVIDENCE_TYPE,
      companyId,
      sourceAuthor: 'system',
      sourceName: 'rule_execution_feedback',
      sourceObservedAt: new Date(),
      confidence: 'tentative',
    });

    return { ok: true, observationId: item.id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Retrieve rule execution evidence for a tenant (future decision context).
 * Tenant-isolated: companyId is mandatory and enforced by the adapter.
 * Optional filters narrow by rule identity and/or evidence kind.
 */
export async function getRuleExecutionEvidence(
  adapter: MemoryAdapter,
  companyId: string,
  filter?: { ruleId?: string; kind?: RuleFeedbackKind },
): Promise<RuleEvidenceRecord[]> {
  if (!companyId || typeof companyId !== 'string') return [];

  try {
    const items = await adapter.getByType(companyId, RULE_EVIDENCE_TYPE);
    const results: RuleEvidenceRecord[] = [];

    for (const item of items) {
      if (item.status !== 'active') continue;
      if (filter?.ruleId) {
        // Isolation: an evidence row only ever matches its own company scope.
        try {
          const probe = JSON.parse(item.content) as RuleExecutionEvidence;
          if (probe.ruleId !== filter.ruleId) continue;
        } catch {
          continue;
        }
      }

      try {
        const content = JSON.parse(item.content);
        if (!isValidRuleExecutionEvidence(content)) continue;
        if (filter?.kind && content.kind !== filter.kind) continue;
        results.push({ itemId: item.id, evidence: content });
      } catch {
        continue;
      }
    }

    return results;
  } catch {
    return [];
  }
}

// ─── §GAP8-2C: Entity Role <-> Treatment Memory Bridge ─────────────
//
// ROLE <-> treatment unification under the SHARED memory policy: human role
// confirmations flow into the SAME KE MemoryItem lifecycle used by
// treatments (provenance, C11 confidence, contradiction, reuse) while
// EntityContext remains the operational projection.
//
// PASO 8 authority split (SPLIT_WITH_DEFINED_AUTHORITY):
//   - MemoryItem  = lifecycle authority (provenance/confidence/conflict/history)
//   - EntityContext = reader-facing projection (enrichment/rules/UI), unchanged
// Every human confirmation writes BOTH (projection first, bridge after).
//
// C11 is UNCHANGED: confidence moves only via human_confirmation |
// deterministic_conflict | human_rehabilitation. Repetition never promotes.

export const ROLE_KNOWLEDGE_TYPE = 'entity_role_knowledge';

/** Provenance of what produced a role claim. */
export type EntityRoleKnowledgeSource = 'user_confirmed' | 'correction' | 'system_suggested';

/** Persisted claim content (MemoryItem.content JSON). */
export interface EntityRoleKnowledgeContent {
  companyId: string;
  /** EntityContext.id the claim is anchored to (projection row may later be deleted). */
  entityContextId: string;
  pattern: string;
  /** CompanyKnowledge.id when known (advisory reference, never required). */
  entityId: string | null;
  role: string;
  roles: string[] | null;
  source: EntityRoleKnowledgeSource;
  actor?: string;
  reason?: string;
  transactionId?: string;
  detectedAt: string;
}

export interface EntityRoleKnowledgeRecord {
  itemId: string;
  content: EntityRoleKnowledgeContent;
  confidence: ConfidenceLevel;
  status: string;
  sourceObservedAt: Date | null;
}

export interface RecordRoleKnowledgeInput {
  entityContextId: string;
  pattern: string;
  entityId?: string | null;
  role: string;
  roles?: string[] | null;
  source: EntityRoleKnowledgeSource;
  actor?: string;
  reason?: string;
  transactionId?: string;
}

export type RecordRoleKnowledgeResult =
  | {
      status: 'CREATED' | 'PROMOTED' | 'UNCHANGED';
      claimId: string;
      confidence: ConfidenceLevel;
      conflictId?: string;
      conflictResolved: boolean;
    }
  | { status: 'ERROR'; error: string };

export const ROLE_CONFLICT_TYPE = 'entity_role_conflict';

/** Persisted role conflict evidence (MemoryItem.content JSON). */
export interface EntityRoleConflictContent {
  companyId: string;
  kind: 'ROLE_DIRECTION_CONFLICT';
  entityContextId: string;
  pattern: string;
  priorClaimId: string;
  priorRole: string;
  priorDirection: 'credit' | 'debit' | 'mixed' | null;
  newClaimId: string;
  newRole: string;
  newDirection: 'credit' | 'debit' | 'mixed' | null;
  source: EntityRoleKnowledgeSource;
  actor?: string;
  reason?: string;
  detectedAt: string;
}

export interface RoleConflictRecord {
  itemId: string;
  content: EntityRoleConflictContent;
}

/** Deterministic domain direction for a role (null for custom/unknown roles). */
function roleExpectedDirection(role: string): 'credit' | 'debit' | 'mixed' | null {
  const map = EXPECTED_DIRECTION as Record<
    string,
    'credit' | 'debit' | 'mixed' | null | undefined
  >;
  return map[role.toUpperCase()] ?? null;
}

/**
 * PASO 10 contradiction semantics (deterministic, domain-map based):
 * two roles conflict only when BOTH map to concrete, DIFFERENT directions
 * ('credit' vs 'debit'). 'mixed' (SOCIO), null (OTRO/IGNORADA/custom) and
 * coexisting roles never conflict.
 */
function rolesConflict(roleA: string, roleB: string): boolean {
  const dirA = roleExpectedDirection(roleA);
  const dirB = roleExpectedDirection(roleB);
  if (!dirA || !dirB) return false;
  if (dirA === 'mixed' || dirB === 'mixed') return false;
  return dirA !== dirB;
}

function isValidEntityRoleKnowledgeContent(
  content: unknown,
): content is EntityRoleKnowledgeContent {
  if (!isRecord(content)) return false;
  return (
    typeof content.companyId === 'string' &&
    content.companyId !== '' &&
    typeof content.entityContextId === 'string' &&
    content.entityContextId !== '' &&
    typeof content.pattern === 'string' &&
    content.pattern !== '' &&
    (content.entityId === null || typeof content.entityId === 'string') &&
    typeof content.role === 'string' &&
    content.role !== '' &&
    (content.roles === null || Array.isArray(content.roles)) &&
    (content.source === 'user_confirmed' ||
      content.source === 'correction' ||
      content.source === 'system_suggested') &&
    typeof content.detectedAt === 'string'
  );
}

function isValidEntityRoleConflictContent(
  content: unknown,
): content is EntityRoleConflictContent {
  if (!isRecord(content)) return false;
  return (
    content.kind === 'ROLE_DIRECTION_CONFLICT' &&
    typeof content.companyId === 'string' &&
    content.companyId !== '' &&
    typeof content.entityContextId === 'string' &&
    content.entityContextId !== '' &&
    typeof content.pattern === 'string' &&
    content.pattern !== '' &&
    typeof content.priorClaimId === 'string' &&
    content.priorClaimId !== '' &&
    typeof content.priorRole === 'string' &&
    content.priorRole !== '' &&
    typeof content.newClaimId === 'string' &&
    content.newClaimId !== '' &&
    typeof content.newRole === 'string' &&
    content.newRole !== '' &&
    typeof content.source === 'string' &&
    typeof content.detectedAt === 'string'
  );
}

/**
 * Record (or transition) an entity role claim through the shared KE memory
 * lifecycle. Called by the MINIMAL_ROLE_MEMORY_BRIDGE (human projection
 * writes) — never throws; failures return { status: 'ERROR' } so the
 * already-committed EntityContext projection is never blocked.
 *
 * Policy:
 *   - human source  → claim recorded at 'tentative' then evolved to
 *     'certain' via human_confirmation (C11), EXCEPT when a conflicting
 *     transition cannot be resolved in this call (missing actor).
 *   - system source → claim stays 'tentative'; repetition NEVER promotes.
 *   - transition    → prior claim preserved: on deterministic direction
 *     conflict it is degraded (uncertain/deterministic_conflict, with C11
 *     logs) first; for human transitions it is then forgotten with reason
 *     `superseded_by_role_change:<NEW_ROLE>` (row + content intact).
 *   - conflict      → recorded as ROLE_CONFLICT_TYPE evidence; human
 *     confirmations also record a CONFLICT_RESOLUTION_TYPE item in the
 *     SAME call (human authority), system conflicts stay pending.
 */
export async function recordEntityRoleKnowledge(
  adapter: MemoryAdapter,
  companyId: string,
  input: RecordRoleKnowledgeInput,
): Promise<RecordRoleKnowledgeResult> {
  try {
    if (!companyId || typeof companyId !== 'string') {
      return { status: 'ERROR', error: 'Invalid companyId' };
    }
    if (!input || typeof input !== 'object') {
      return { status: 'ERROR', error: 'Invalid input' };
    }
    if (!input.entityContextId || typeof input.entityContextId !== 'string') {
      return { status: 'ERROR', error: 'Invalid entityContextId' };
    }
    if (!input.pattern || typeof input.pattern !== 'string') {
      return { status: 'ERROR', error: 'Invalid pattern' };
    }
    if (!input.role || typeof input.role !== 'string') {
      return { status: 'ERROR', error: 'Invalid role' };
    }
    if (
      input.source !== 'user_confirmed' &&
      input.source !== 'correction' &&
      input.source !== 'system_suggested'
    ) {
      return { status: 'ERROR', error: 'Invalid source' };
    }

    const human = input.source !== 'system_suggested';
    const role = input.role.toUpperCase();
    const roles = Array.isArray(input.roles)
      ? input.roles.map((r) => String(r).toUpperCase())
      : null;
    const detectedAt = new Date().toISOString();

    // Tenant-scoped active claims anchored to this EntityContext row.
    // Selection prefers human-authored claims, then newest (getByType rows
    // are not assumed ordered).
    const items = await adapter.getByType(companyId, ROLE_KNOWLEDGE_TYPE);
    let priorId: string | null = null;
    let priorContent: EntityRoleKnowledgeContent | null = null;
    let priorConfidence: ConfidenceLevel = 'tentative';
    let best: { human: boolean; at: number } | null = null;

    for (const item of items) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidEntityRoleKnowledgeContent(parsed)) continue;
        if (parsed.companyId !== companyId) continue;
        if (parsed.entityContextId !== input.entityContextId) continue;
        const at = item.sourceObservedAt
          ? new Date(item.sourceObservedAt).getTime()
          : 0;
        const rank = { human: parsed.source !== 'system_suggested', at };
        if (
          !best ||
          (rank.human && !best.human) ||
          (rank.human === best.human && rank.at >= best.at)
        ) {
          best = rank;
          priorId = item.id;
          priorContent = parsed;
          priorConfidence = item.confidence;
        }
      } catch {
        continue;
      }
    }

    const buildContent = (
      source: EntityRoleKnowledgeSource,
    ): EntityRoleKnowledgeContent => ({
      companyId,
      entityContextId: input.entityContextId,
      pattern: input.pattern,
      entityId: input.entityId ?? null,
      role,
      roles,
      source,
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.transactionId ? { transactionId: input.transactionId } : {}),
      detectedAt,
    });

    // No prior claim → record; human claims are promoted via C11.
    if (!priorId || !priorContent) {
      const created = await adapter.record({
        content: JSON.stringify(buildContent(input.source)),
        type: ROLE_KNOWLEDGE_TYPE,
        companyId,
        sourceAuthor: input.actor ?? (human ? 'human' : 'system'),
        sourceName: input.source,
        sourceObservedAt: new Date(),
        confidence: 'tentative',
      });
      if (human) {
        const promoted = await evolveClassificationConfidence(
          adapter,
          companyId,
          created.id,
          'certain',
          'human_confirmation',
        );
        if (promoted.status === 'ERROR') {
          return { status: 'ERROR', error: promoted.error };
        }
      }
      const after = await adapter.getById(created.id, companyId);
      return {
        status: 'CREATED',
        claimId: created.id,
        confidence: after?.confidence ?? 'tentative',
        conflictResolved: false,
      };
    }

    // Same primary role → no transition (repetition never promotes).
    if (priorContent.role === role) {
      if (!human || priorConfidence === 'certain') {
        return {
          status: 'UNCHANGED',
          claimId: priorId,
          confidence: priorConfidence,
          conflictResolved: false,
        };
      }
      // KE-EVOL-005 mirror: a claim implicated by a pending role conflict
      // must NOT be promoted while the conflict is unresolved.
      const pending = await getPendingRoleConflicts(adapter, companyId);
      const implicated = pending.some(
        (c) => c.content.priorClaimId === priorId || c.content.newClaimId === priorId,
      );
      if (implicated) {
        return {
          status: 'UNCHANGED',
          claimId: priorId,
          confidence: priorConfidence,
          conflictResolved: false,
        };
      }
      const promoted = await evolveClassificationConfidence(
        adapter,
        companyId,
        priorId,
        'certain',
        'human_confirmation',
      );
      if (promoted.status === 'ERROR') {
        return { status: 'ERROR', error: promoted.error };
      }
      return {
        status: 'PROMOTED',
        claimId: priorId,
        confidence: 'certain',
        conflictResolved: false,
      };
    }

    // Role transition.
    const conflict = rolesConflict(priorContent.role, role);
    // A human write that changes a prior claim is recorded as a correction
    // (provenance accuracy; computed here because the prior claim is only
    // visible inside this function).
    const effectiveSource: EntityRoleKnowledgeSource =
      human && input.source === 'user_confirmed' ? 'correction' : input.source;

    // Preserve the prior claim: degrade first (C11 logs), then forget.
    // System writes never degrade/forget human claims.
    if (human) {
      if (conflict) {
        const degraded = await evolveClassificationConfidence(
          adapter,
          companyId,
          priorId,
          'uncertain',
          'deterministic_conflict',
        );
        if (degraded.status === 'ERROR') {
          return { status: 'ERROR', error: degraded.error };
        }
      }
      // forget() throws MemoryError when the item is missing/foreign —
      // caught by the outer best-effort handler as { status: 'ERROR' }.
      await adapter.forget(priorId, `superseded_by_role_change:${role}`, companyId);
    }

    const created = await adapter.record({
      content: JSON.stringify(buildContent(effectiveSource)),
      type: ROLE_KNOWLEDGE_TYPE,
      companyId,
      sourceAuthor: input.actor ?? (human ? 'human' : 'system'),
      sourceName: effectiveSource,
      sourceObservedAt: new Date(),
      confidence: 'tentative',
    });

    let conflictId: string | undefined;
    let conflictResolved = false;

    if (conflict) {
      const conflictContent: EntityRoleConflictContent = {
        companyId,
        kind: 'ROLE_DIRECTION_CONFLICT',
        entityContextId: input.entityContextId,
        pattern: input.pattern,
        priorClaimId: priorId,
        priorRole: priorContent.role,
        priorDirection: roleExpectedDirection(priorContent.role),
        newClaimId: created.id,
        newRole: role,
        newDirection: roleExpectedDirection(role),
        source: effectiveSource,
        ...(input.actor ? { actor: input.actor } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        detectedAt,
      };
      const conflictItem = await adapter.record({
        content: JSON.stringify(conflictContent),
        type: ROLE_CONFLICT_TYPE,
        companyId,
        sourceAuthor: input.actor ?? (human ? 'human' : 'system'),
        sourceName: 'role_conflict_detection',
        sourceObservedAt: new Date(),
        confidence: 'certain',
      });
      conflictId = conflictItem.id;

      // Human authority resolves the conflict in the same confirmation;
      // system-suggested conflicts stay pending by design.
      if (human) {
        const resolvedBy = input.actor ?? 'human';
        const resolutionContent: ConflictResolutionContent = {
          companyId,
          conflictItemId: conflictItem.id,
          resolvedBy,
          resolutionReason:
            input.reason && input.reason.trim() !== ''
              ? input.reason
              : `human role confirmation: ${priorContent.role} -> ${role}`,
          resolvedAt: new Date().toISOString(),
        };
        await adapter.record({
          content: JSON.stringify(resolutionContent),
          type: CONFLICT_RESOLUTION_TYPE,
          companyId,
          sourceAuthor: resolvedBy,
          sourceName: 'conflict_resolution',
          sourceObservedAt: new Date(),
          confidence: 'certain',
        });
        conflictResolved = true;
      }
    }

    if (human && (!conflict || conflictResolved)) {
      const promoted = await evolveClassificationConfidence(
        adapter,
        companyId,
        created.id,
        'certain',
        'human_confirmation',
      );
      if (promoted.status === 'ERROR') {
        return { status: 'ERROR', error: promoted.error };
      }
    }

    const after = await adapter.getById(created.id, companyId);
    return {
      status: 'CREATED',
      claimId: created.id,
      confidence: after?.confidence ?? 'tentative',
      ...(conflictId ? { conflictId } : {}),
      conflictResolved,
    };
  } catch (error) {
    return {
      status: 'ERROR',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Retrieve ACTIVE role claims for a tenant (optionally filtered by
 * EntityContext anchor or exact pattern). Tenant-scoped; malformed content
 * is skipped; newest first.
 */
export async function getEntityRoleKnowledge(
  adapter: MemoryAdapter,
  companyId: string,
  filter?: { entityContextId?: string; pattern?: string },
): Promise<EntityRoleKnowledgeRecord[]> {
  if (!companyId || typeof companyId !== 'string') return [];
  try {
    const items = await adapter.getByType(companyId, ROLE_KNOWLEDGE_TYPE);
    const results: EntityRoleKnowledgeRecord[] = [];
    for (const item of items) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidEntityRoleKnowledgeContent(parsed)) continue;
        if (parsed.companyId !== companyId) continue;
        if (filter?.entityContextId && parsed.entityContextId !== filter.entityContextId) {
          continue;
        }
        if (filter?.pattern && parsed.pattern !== filter.pattern) continue;
        results.push({
          itemId: item.id,
          content: parsed,
          confidence: item.confidence,
          status: item.status,
          sourceObservedAt: item.sourceObservedAt ?? null,
        });
      } catch {
        continue;
      }
    }
    results.sort(
      (a, b) => (b.sourceObservedAt?.getTime() ?? 0) - (a.sourceObservedAt?.getTime() ?? 0),
    );
    return results;
  } catch {
    return [];
  }
}

/**
 * Role conflicts that are recorded but NOT yet resolved: active
 * ROLE_CONFLICT_TYPE items with no active CONFLICT_RESOLUTION_TYPE item
 * referencing them (same resolution primitive as classification conflicts).
 */
export async function getPendingRoleConflicts(
  adapter: MemoryAdapter,
  companyId: string,
): Promise<RoleConflictRecord[]> {
  if (!companyId || typeof companyId !== 'string') return [];
  try {
    const conflicts = await adapter.getByType(companyId, ROLE_CONFLICT_TYPE);
    const resolutions = await adapter.getByType(companyId, CONFLICT_RESOLUTION_TYPE);

    const resolvedIds = new Set<string>();
    for (const resolution of resolutions) {
      if (resolution.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(resolution.content);
        if (
          isRecord(parsed) &&
          typeof parsed.conflictItemId === 'string' &&
          typeof parsed.companyId === 'string' &&
          parsed.companyId === companyId
        ) {
          resolvedIds.add(parsed.conflictItemId);
        }
      } catch {
        continue;
      }
    }

    const results: RoleConflictRecord[] = [];
    for (const item of conflicts) {
      if (item.status !== 'active') continue;
      if (resolvedIds.has(item.id)) continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidEntityRoleConflictContent(parsed)) continue;
        if (parsed.companyId !== companyId) continue;
        results.push({ itemId: item.id, content: parsed });
      } catch {
        continue;
      }
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Retrieve all classification observations for a specific entity within a tenant.
 *
 * Returns observations in order of creation (oldest first).
 * Respects tenant isolation - only returns observations for the given companyId.
 * Preserves original descriptions (not normalized).
 *
 * @param adapter - MemoryAdapter for data access
 * @param companyId - Tenant scope (mandatory)
 * @param entityId - Entity identity to retrieve observations for (mandatory)
 * @returns Array of ClassificationObservation with metadata
 */
export async function getClassificationObservations(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
): Promise<ClassificationObservation[]> {
  if (!companyId || typeof companyId !== 'string') {
    return [];
  }
  if (!entityId || typeof entityId !== 'string') {
    return [];
  }

  try {
    // C2: deterministic lookup — all observation items for this company
    const allObservations = await adapter.getByType(companyId, OBSERVATION_TYPE);

    const results: ClassificationObservation[] = [];

    for (const item of allObservations) {
      if (item.status !== 'active') continue;

      try {
        const content = JSON.parse(item.content) as ClassificationObservation;
        if (content.entityId === entityId) {
          results.push(content);
        }
      } catch {
        // Malformed content — skip
      }
    }

    return results;
  } catch {
    return [];
  }
}

// ─── Cumulative Evidence Stats (GAP3-2) ─────────────────────────
//
// Canonical, deterministic, tenant-scoped statistics derived from the
// already-persisted classification_observation collection.
//
// READ-ONLY: this function never writes any MemoryItem, MemoryVersion,
// ConfidenceLog, or TraceabilityLog. It stores no counters — the source
// of truth remains the persisted observation collection, so every new
// observation alters a subsequent result automatically.
//
// NO POLICY: it does not classify, authorize, promote confidence,
// create rules, or call any AI. It only returns accumulated evidence.
// Compatible repetition NEVER changes MemoryItem.confidence by itself.

/** Cumulative evidence statistics for one exact observation group. */
export interface ClassificationEvidenceStats {
  /** All active observations for entityId within companyId. */
  totalObservations: number;
  /** Observations whose glAccountId AND direction exactly match the request. */
  matchingTreatmentObservations: number;
  /** totalObservations - matchingTreatmentObservations. */
  conflictingTreatmentObservations: number;
  /** matchingTreatmentObservations / totalObservations; 0 when total is 0. Never rounded. */
  supportRatio: number;
}

/**
 * Compute cumulative evidence statistics over persisted classification
 * observations.
 *
 * Group identity is an exact tuple: companyId + entityId + glAccountId +
 * direction. No fuzzy matching, no equivalences, no inference.
 *
 * Tenant isolation: observations of another company never participate.
 * Entity isolation: observations of another entityId never participate.
 * Active-only: superseded observations are excluded (existing MemoryAdapter
 * getByType semantics).
 *
 * @param adapter   Memory adapter (real or test adapter).
 * @param companyId Owning company.
 * @param entityId  Entity whose evidence is measured.
 * @param glAccountId  Requested treatment GL account (exact match).
 * @param direction Requested treatment direction (exact match: 'debit' | 'credit' | 'any').
 */
export async function getClassificationEvidenceStats(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  glAccountId: string,
  direction: 'debit' | 'credit' | 'any'
): Promise<ClassificationEvidenceStats> {
  const empty: ClassificationEvidenceStats = {
    totalObservations: 0,
    matchingTreatmentObservations: 0,
    conflictingTreatmentObservations: 0,
    supportRatio: 0,
  };

  if (!companyId || !entityId || !glAccountId) return empty;
  if (direction !== 'debit' && direction !== 'credit' && direction !== 'any') return empty;

  // Tenant + entity scoped, active-only (existing read path).
  const observations = await getClassificationObservations(adapter, companyId, entityId);

  let matching = 0;
  for (const observation of observations) {
    if (observation.glAccountId === glAccountId && observation.direction === direction) {
      matching += 1;
    }
  }

  const total = observations.length;
  return {
    totalObservations: total,
    matchingTreatmentObservations: matching,
    conflictingTreatmentObservations: total - matching,
    supportRatio: total > 0 ? matching / total : 0,
  };
}

// ─── Structural Candidates (GENERALIZACIÓN-003) ──────────────────
//
// Engine logic, NOT business knowledge. The algorithm below discovers
// deterministic structural segments (stable / variable) from confirmed
// classification observations. It never assigns meaning to a segment;
// it only reports what stayed equal and what changed across observations
// of the same company + entity + treatment (glAccountId + direction).
//
// No candidate produces classification authority: nothing in this file
// writes to the 'classification' type, and no operational flow calls it.
//
// Provenance chain: StructuralCandidate → observationIds
//   → getClassificationObservations / records → original descriptions
//   → confirmed treatments.

export const STRUCTURAL_CANDIDATE_TYPE = 'classification_structural_candidate';

/** Group key — observations compared by this exact treatment identity. */
export interface StructuralGroupKey {
  companyId: string;
  entityId: string;
  glAccountId: string;
  direction: 'debit' | 'credit' | 'any';
}

export type StructuralSegment =
  | { kind: 'stable'; value: string }
  | { kind: 'variable'; evidence: string[] };

/** Persisted candidate content (MemoryItem.content JSON, fixed field order). */
export interface StructuralCandidateContent {
  companyId: string;
  entityId: string;
  glAccountId: string;
  direction: 'debit' | 'credit' | 'any';
  segments: StructuralSegment[];
  observationIds: string[];
}

/** Generic normalization: trim + collapse whitespace + case folding ONLY. */
function normalizeTokensForStructure(description: string): string[] {
  const normalized = description.trim().replace(/\s+/g, ' ').toLowerCase();
  if (normalized === '') return [];
  return normalized.split(' ');
}

export interface ObservationEvidenceInput {
  observationId: string;
  originalDescription: string;
}

export type StructuralDiscoveryOutput =
  | { kind: 'candidate'; segments: StructuralSegment[]; observationIds: string[] }
  | { kind: 'none'; reason: string };

/**
 * Pure structural discovery — deterministic, no DB, no business semantics.
 *
 * Conservative rules:
 * - Needs >= 2 observations to compare (with 1 there is nothing to differ).
 * - All descriptions must have the same token count; otherwise NO candidate.
 * - A position is STABLE when every observation has the same token there;
 *   otherwise VARIABLE with distinct observed tokens as evidence (first
 *   appearance order).
 * - Zero STABLE positions → NO candidate: there is no reusable anchor.
 * - The output never assigns meaning to any segment.
 */
export function discoverStructuralCandidate(
  observations: ObservationEvidenceInput[],
): StructuralDiscoveryOutput {
  if (!Array.isArray(observations) || observations.length === 0) {
    return { kind: 'none', reason: 'no_observations' };
  }
  if (observations.length === 1) {
    return { kind: 'none', reason: 'single_observation' };
  }

  const tokenizations = observations.map((o) => normalizeTokensForStructure(o.originalDescription));
  const length = tokenizations[0].length;
  for (let i = 1; i < tokenizations.length; i++) {
    if (tokenizations[i].length !== length) {
      return { kind: 'none', reason: 'inconsistent_token_length' };
    }
  }

  const segments: StructuralSegment[] = [];
  let hasStableSegment = false;

  for (let position = 0; position < length; position++) {
    const distinctValues: string[] = [];
    for (const tokens of tokenizations) {
      if (!distinctValues.includes(tokens[position])) {
        distinctValues.push(tokens[position]);
      }
    }
    if (distinctValues.length === 1) {
      hasStableSegment = true;
      segments.push({ kind: 'stable', value: distinctValues[0] });
    } else {
      segments.push({ kind: 'variable', evidence: distinctValues });
    }
  }

  if (!hasStableSegment) {
    return { kind: 'none', reason: 'no_stable_segments' };
  }

  return {
    kind: 'candidate',
    segments,
    observationIds: observations.map((o) => o.observationId),
  };
}

export interface ClassificationObservationRecord {
  /** MemoryItem id of the observation (provenance anchor) */
  id: string;
  observation: ClassificationObservation;
}

function isValidClassificationObservation(content: unknown): content is ClassificationObservation {
  if (!isRecord(content)) return false;
  if (typeof content.entityId !== 'string' || content.entityId === '') return false;
  if (typeof content.originalDescription !== 'string' || content.originalDescription === '') return false;
  if (typeof content.glAccountId !== 'string' || content.glAccountId === '') return false;
  if (content.direction !== 'debit' && content.direction !== 'credit' && content.direction !== 'any') return false;
  if (content.source !== 'user_correction' && content.source !== 'import_correction') return false;
  if (content.transactionId !== undefined && content.transactionId !== null && typeof content.transactionId !== 'string') return false;
  return true;
}

/**
 * Retrieve active classification observations WITH their MemoryItem ids,
 * so discovery can preserve exact provenance (candidate → observation ids).
 * Tenant-isolated: companyId is mandatory and enforced by the adapter.
 */
export async function getClassificationObservationRecords(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
): Promise<ClassificationObservationRecord[]> {
  if (!companyId || typeof companyId !== 'string') return [];
  if (!entityId || typeof entityId !== 'string') return [];

  try {
    const items = await adapter.getByType(companyId, OBSERVATION_TYPE);
    const results: ClassificationObservationRecord[] = [];
    for (const item of items) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidClassificationObservation(parsed)) continue;
        if (parsed.entityId === entityId) {
          results.push({ id: item.id, observation: parsed });
        }
      } catch {
        // Malformed content — skip
      }
    }
    return results;
  } catch {
    return [];
  }
}

export type GroupDiscoveryOutput =
  | { kind: 'candidate'; candidate: StructuralCandidateContent }
  | { kind: 'none'; reason: string };

/**
 * Discover a structural candidate over one compatible observation group.
 * Group key: companyId (tenant) + entityId + glAccountId + direction.
 * Observations outside the group (different entity / treatment / company)
 * never participate — mixed-treatment groups are preserved separately.
 */
export async function discoverStructuralCandidateForGroup(
  adapter: MemoryAdapter,
  key: StructuralGroupKey,
): Promise<GroupDiscoveryOutput> {
  try {
    const records = await getClassificationObservationRecords(
      adapter,
      key.companyId,
      key.entityId,
    );
    const group = records.filter(
      (r) => r.observation.glAccountId === key.glAccountId && r.observation.direction === key.direction,
    );

    const discovery = discoverStructuralCandidate(
      group.map((g) => ({
        observationId: g.id,
        originalDescription: g.observation.originalDescription,
      })),
    );

    if (discovery.kind === 'none') {
      return { kind: 'none', reason: discovery.reason };
    }

    return {
      kind: 'candidate',
      candidate: {
        companyId: key.companyId,
        entityId: key.entityId,
        glAccountId: key.glAccountId,
        direction: key.direction,
        segments: discovery.segments,
        observationIds: discovery.observationIds,
      },
    };
  } catch (error) {
    return {
      kind: 'none',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export type CandidateRecordResult =
  | { ok: true; candidateId: string }
  | { ok: false; error: string };

/**
 * Persist a structural candidate as MemoryItem type
 * 'classification_structural_candidate'. Candidate carries NO authority:
 * it is stored as diagnostic evidence only.
 *
 * Idempotency: same deterministic content (same group key, same segments,
 * same observationIds) → returns the existing candidate id.
 */
export async function recordStructuralCandidate(
  adapter: MemoryAdapter,
  candidate: StructuralCandidateContent,
): Promise<CandidateRecordResult> {
  try {
    if (!candidate.companyId || typeof candidate.companyId !== 'string') {
      return { ok: false, error: 'Invalid companyId' };
    }
    if (!candidate.entityId || typeof candidate.entityId !== 'string') {
      return { ok: false, error: 'Invalid entityId' };
    }
    if (!candidate.glAccountId || typeof candidate.glAccountId !== 'string') {
      return { ok: false, error: 'Invalid glAccountId' };
    }
    if (!candidate.direction || typeof candidate.direction !== 'string') {
      return { ok: false, error: 'Invalid direction' };
    }
    if (!Array.isArray(candidate.segments) || candidate.segments.length === 0) {
      return { ok: false, error: 'Invalid segments' };
    }
    if (!Array.isArray(candidate.observationIds) || candidate.observationIds.length === 0) {
      return { ok: false, error: 'Invalid observationIds' };
    }

    // Fixed field order → deterministic content string for idempotency
    const contentStr = JSON.stringify({
      companyId: candidate.companyId,
      entityId: candidate.entityId,
      glAccountId: candidate.glAccountId,
      direction: candidate.direction,
      segments: candidate.segments,
      observationIds: candidate.observationIds,
    });

    const existing = await adapter.getExactContentByType(candidate.companyId, STRUCTURAL_CANDIDATE_TYPE, contentStr);
    if (existing) {
      return { ok: true, candidateId: existing.id };
    }

    const item = await adapter.record({
      content: contentStr,
      type: STRUCTURAL_CANDIDATE_TYPE,
      companyId: candidate.companyId,
      sourceAuthor: 'system',
      sourceName: 'structural_discovery',
      sourceObservedAt: new Date(),
      confidence: 'tentative',
    });

    return { ok: true, candidateId: item.id };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Retrieve structural candidates for an entity within a tenant.
 * Tenant isolation and entity isolation are enforced here.
 * Candidates are diagnostic evidence only — they are NOT consulted by
 * any classification/production flow.
 */
export async function getStructuralCandidates(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
): Promise<StructuralCandidateContent[]> {
  if (!companyId || typeof companyId !== 'string') return [];
  if (!entityId || typeof entityId !== 'string') return [];

  try {
    const items = await adapter.getByType(companyId, STRUCTURAL_CANDIDATE_TYPE);
    const results: StructuralCandidateContent[] = [];
    for (const item of items) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidStructuralCandidateContent(parsed)) continue;
        if (parsed.entityId === entityId) {
          results.push(parsed);
        }
      } catch {
        // Malformed content — skip
      }
    }
    return results;
  } catch {
    return [];
  }
}

// ─── Authorized Patterns (GENERALIZACIÓN-004) ────────────────────
//
// STRUCTURAL_DISCOVERY ≠ BUSINESS_AUTHORIZATION.
// The engine discovers structure (GENERALIZACIÓN-003); a human explicitly
// authorizes that structure as reusable knowledge for one company + entity
// + treatment. Authorization NEVER arises from observation counts,
// confidence, similarity, AI, rule engine, or frequency — only from an
// explicit confirmation action carrying a concrete authorizedBy identity.
//
// The authorized pattern is PERSISTED AUTHORITY, not yet CONSUMED
// authority: no operational flow (import, classification, rule engine,
// AI, entity resolution) reads it in this slice, and no
// matchesAuthorizedPattern(...) exists yet.

export const AUTHORIZED_PATTERN_TYPE = 'classification_authorized_pattern';

/** Persisted authorization content (MemoryItem.content JSON, fixed field order). */
export interface AuthorizedPatternContent {
  companyId: string;
  entityId: string;
  glAccountId: string;
  direction: 'debit' | 'credit' | 'any';
  segments: StructuralSegment[];
  /** MemoryItem id of the structural candidate this authorization came from */
  sourceCandidateId: string;
  observationIds: string[];
  authorizedBy: string;
  /** ISO-8601 timestamp generated by the system at authorization time */
  authorizedAt: string;
}

export type AuthorizationStatus = 'AUTHORIZED' | 'ALREADY_AUTHORIZED' | 'NOT_FOUND' | 'ERROR' | 'CONFLICT';

export type AuthorizationResult =
  | { status: 'AUTHORIZED'; authorizedPatternId: string }
  | { status: 'ALREADY_AUTHORIZED'; authorizedPatternId: string }
  | { status: 'NOT_FOUND' }
  | { status: 'CONFLICT'; conflictingPatternIds: string[] }
  | { status: 'ERROR'; error: string };

function isValidStructuralCandidateContent(content: unknown): content is StructuralCandidateContent {
  if (!isRecord(content)) return false;
  if (typeof content.companyId !== 'string' || content.companyId === '') return false;
  if (typeof content.entityId !== 'string' || content.entityId === '') return false;
  if (typeof content.glAccountId !== 'string' || content.glAccountId === '') return false;
  if (content.direction !== 'debit' && content.direction !== 'credit' && content.direction !== 'any') return false;
  if (!Array.isArray(content.segments) || content.segments.length === 0) return false;
  for (const segment of content.segments) {
    if (!isRecord(segment)) return false;
    if (segment.kind === 'stable') {
      if (typeof segment.value !== 'string') return false;
    } else if (segment.kind === 'variable') {
      if (!Array.isArray(segment.evidence)) return false;
    } else {
      return false;
    }
  }
  if (!Array.isArray(content.observationIds) || content.observationIds.length === 0) return false;
  if (!content.observationIds.every((id) => typeof id === 'string')) return false;
  return true;
}

/**
 * Authorize a PERSISTED structural candidate explicitly (human action).
 *
 * Validation before authorization: candidate exists (NOT_FOUND otherwise);
 * belongs to the tenant (cross-tenant id → NOT_FOUND, no existence leak);
 * has the candidate MemoryItem type (wrong type → NOT_FOUND); content is a
 * well-formed candidate (malformed → ERROR); authorizedBy must be a
 * non-empty user identity (anonymous → ERROR, nothing persisted).
 *
 * Idempotency: re-authorizing the same candidate returns the existing
 * authorized pattern id (no duplicate, no new version).
 *
 * Conflict policy: if an authorized pattern already exists for the same
 * companyId + entityId + direction with a DIFFERENT glAccountId, the
 * operation returns CONFLICT without persisting anything. Neither pattern
 * is selected, revoked, or modified — resolution is out of scope.
 */
export async function authorizeStructuralCandidate(
  adapter: MemoryAdapter,
  companyId: string,
  candidateId: string,
  authorizedBy: string,
): Promise<AuthorizationResult> {
  const invalidInput = !companyId || typeof companyId !== 'string'
    || !candidateId || typeof candidateId !== 'string'
    || !authorizedBy || typeof authorizedBy !== 'string' || authorizedBy.trim() === '';
  if (invalidInput) {
    return { status: 'ERROR', error: 'companyId, candidateId and authorizedBy are required' };
  }

  try {
    // Tenant-safe retrieval: returns null for missing OR other-company items
    const item = await adapter.getById(candidateId, companyId);
    if (!item || item.type !== STRUCTURAL_CANDIDATE_TYPE) {
      return { status: 'NOT_FOUND' };
    }

    let candidateContent: StructuralCandidateContent;
    try {
      const parsed: unknown = JSON.parse(item.content);
      if (!isValidStructuralCandidateContent(parsed)) {
        return { status: 'ERROR', error: 'Malformed candidate content' };
      }
      candidateContent = parsed;
    } catch {
      return { status: 'ERROR', error: 'Malformed candidate content' };
    }
    if (candidateContent.companyId !== companyId) {
      return { status: 'ERROR', error: 'Malformed candidate content' };
    }

    // Idempotency — idempotent on the authorization event, not on content
    const existingAuthorizations = await adapter.getByType(companyId, AUTHORIZED_PATTERN_TYPE);
    for (const authorization of existingAuthorizations) {
      if (authorization.status !== 'active') continue;
      try {
        const existing: unknown = JSON.parse(authorization.content);
        if (isRecord(existing) && typeof existing.sourceCandidateId === 'string' && existing.sourceCandidateId === candidateId) {
          return { status: 'ALREADY_AUTHORIZED', authorizedPatternId: authorization.id };
        }
      } catch {
        // Malformed authorization — not a duplicate of ours
      }
    }

    // Conflict detection: same entity+direction must keep ONE treatment.
    // Never auto-select, never revoke, never use confidence.
    const conflictingPatternIds: string[] = [];
    for (const authorization of existingAuthorizations) {
      if (authorization.status !== 'active') continue;
      try {
        const existing: unknown = JSON.parse(authorization.content);
        if (
          isRecord(existing)
          && typeof existing.entityId === 'string'
          && typeof existing.direction === 'string'
          && typeof existing.glAccountId === 'string'
          && existing.entityId === candidateContent.entityId
          && existing.direction === candidateContent.direction
          && existing.glAccountId !== candidateContent.glAccountId
        ) {
          conflictingPatternIds.push(authorization.id);
        }
      } catch {
        // Malformed authorization — ignore for conflict purposes
      }
    }
    if (conflictingPatternIds.length > 0) {
      return { status: 'CONFLICT', conflictingPatternIds };
    }

    const authorizedPatternContent: AuthorizedPatternContent = {
      companyId,
      entityId: candidateContent.entityId,
      glAccountId: candidateContent.glAccountId,
      direction: candidateContent.direction,
      segments: candidateContent.segments,
      sourceCandidateId: candidateId,
      observationIds: candidateContent.observationIds,
      authorizedBy,
      authorizedAt: new Date().toISOString(),
    };

    const created = await adapter.record({
      content: JSON.stringify(authorizedPatternContent),
      type: AUTHORIZED_PATTERN_TYPE,
      companyId,
      sourceAuthor: authorizedBy,
      sourceName: 'pattern_authorization',
      sourceObservedAt: new Date(),
      confidence: 'certain',
    });

    return { status: 'AUTHORIZED', authorizedPatternId: created.id };
  } catch (error) {
    return { status: 'ERROR', error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Retrieve authorized patterns for an entity within a tenant.
 * Authorization metadata (authorizedBy, authorizedAt) travels inside the
 * content. Full provenance: sourceCandidateId → structural candidate
 * (getStructuralCandidates / getClassificationObservationRecords)
 * → observationIds → original descriptions → confirmed treatment.
 */
export async function getAuthorizedPatterns(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
): Promise<AuthorizedPatternContent[]> {
  if (!companyId || typeof companyId !== 'string') return [];
  if (!entityId || typeof entityId !== 'string') return [];

  try {
    const items = await adapter.getByType(companyId, AUTHORIZED_PATTERN_TYPE);
    const results: AuthorizedPatternContent[] = [];
    for (const item of items) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidAuthorizedPatternContent(parsed)) continue;
        if (parsed.entityId === entityId) {
          results.push(parsed);
        }
      } catch {
        // Malformed content — skip
      }
    }
    return results;
  } catch {
    return [];
  }
}

// ─── Productive Structural Matching (GENERALIZACIÓN-005) ─────────
//
// Executes PERSISTED, HUMAN-AUTHORIZED structural knowledge. The matcher
// invents nothing: STABLE positions must equal exactly, VARIABLE positions
// accept any single token (including never-before-seen values). Token
// count must match exactly the authorized segment count. The very same
// normalization/tokenization used at discovery time is reused here.
//
// No fuzzy, no distance metrics, no embeddings, no AI, no lists, no
// confidence scoring, no auto-authorization, no pattern mutation.

export type AuthorizedPatternMatch =
  | {
      kind: 'match';
      /** Deterministic primary pattern id (first in creation order) */
      authorizedPatternId: string;
      /** All authorized patterns that matched (traceability) */
      matchedPatternIds: string[];
      entityId: string;
      glAccountId: string;
      direction: 'debit' | 'credit' | 'any';
      sourceCandidateId: string;
      observationIds: string[];
      /**
       * Real MemoryItem.confidence of the matched authorized pattern item
       * (KE-EVOL-003). Exposed verbatim; the matcher never converts an
       * uncertain match into no_match — authority is decided by the consumer.
       */
      confidence?: ConfidenceLevel;
    }
  | { kind: 'no_match' }
  | { kind: 'ambiguous'; matchedPatternIds: string[] }
  | { kind: 'error'; reason: string };

export interface AuthorizedPatternAuthorityResult {
  match: AuthorizedPatternMatch;
  /**
   * Multi-factor check proving every matched pattern item carries
   * `confidence === 'certain'`, `sourceName === 'pattern_authorization'`,
   * and a non-system actor matching `content.authorizedBy`.
   */
  verifiedAuthorization: boolean;
}

/**
 * Direction compatibility follows existing system semantics: 'any' on
 * either side is compatible; otherwise both must be identical.
 */
function directionsCompatible(requested: 'debit' | 'credit' | 'any', pattern: 'debit' | 'credit' | 'any'): boolean {
  return requested === 'any' || pattern === 'any' || requested === pattern;
}

function structuralMatch(tokens: string[], segments: StructuralSegment[]): boolean {
  if (tokens.length !== segments.length) return false;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment.kind === 'stable' && tokens[i] !== segment.value) return false;
    // VARIABLE accepts any token at this position (including unseen values)
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isValidAuthorizedPatternContent(content: unknown): content is AuthorizedPatternContent {
  if (!isRecord(content)) return false;
  const companyId = content.companyId;
  const entityId = content.entityId;
  const glAccountId = content.glAccountId;
  const direction = content.direction;
  const segments = content.segments;
  const observationIds = content.observationIds;
  const sourceCandidateId = content.sourceCandidateId;
  const authorizedBy = content.authorizedBy;
  const authorizedAt = content.authorizedAt;

  const nonEmptyString = (value: unknown): boolean => typeof value === 'string' && value !== '';

  if (!nonEmptyString(companyId) || !nonEmptyString(entityId) || !nonEmptyString(glAccountId)) {
    return false;
  }
  if (direction !== 'debit' && direction !== 'credit' && direction !== 'any') return false;

  if (!Array.isArray(segments) || segments.length === 0) return false;
  for (const segment of segments) {
    if (!isRecord(segment)) return false;
    if (segment.kind === 'stable') {
      if (typeof segment.value !== 'string') return false;
    } else if (segment.kind === 'variable') {
      if (!Array.isArray(segment.evidence)) return false;
    } else {
      return false;
    }
  }

  if (!Array.isArray(observationIds) || observationIds.length === 0) return false;
  if (!observationIds.every((id) => typeof id === 'string')) return false;

  if (!nonEmptyString(sourceCandidateId) || !nonEmptyString(authorizedBy) || !nonEmptyString(authorizedAt)) {
    return false;
  }
  return true;
}

/**
 * Productive structural matching of AUTHORIZED patterns only.
 *
 * Scope: companyId (tenant) + entityId + direction compatibility.
 * Exact treatment lookup (lookupTreatment) is NOT replaced — the matcher
 * runs only where the exact knowledge did not resolve. It does not call
 * the rule engine or AI, does not mutate any stored item, does not
 * authorize anything, and never invents a decision on multiple
 * incompatible matches (AMBIGUOUS).
 *
 * Multiple compatible matches (same glAccountId AND same direction)
 * resolve deterministically to that single treatment while preserving
 * every matched pattern id for traceability.
 *
 * ERROR is explicit and distinct from NO_MATCH: a DB/adapter failure or a
 * malformed authorized pattern item NEVER degrades to "no knowledge".
 */
async function matchAuthorizedPatternInternal(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  description: string,
  direction: 'debit' | 'credit' | 'any',
): Promise<AuthorizedPatternAuthorityResult> {
  if (!companyId || typeof companyId !== 'string') {
    return { match: { kind: 'error', reason: 'Invalid companyId' }, verifiedAuthorization: false };
  }
  if (!entityId || typeof entityId !== 'string') {
    return { match: { kind: 'error', reason: 'Invalid entityId' }, verifiedAuthorization: false };
  }
  if (direction !== 'debit' && direction !== 'credit' && direction !== 'any') {
    return { match: { kind: 'error', reason: 'Invalid direction' }, verifiedAuthorization: false };
  }

  let items: Array<{
    id: string;
    content: string;
    status: string;
    confidence?: ConfidenceLevel;
    sourceAuthor?: string;
    sourceName?: string;
  }>;
  try {
    items = await adapter.getByType(companyId, AUTHORIZED_PATTERN_TYPE);
  } catch (error) {
    return {
      match: {
        kind: 'error',
        reason: error instanceof Error ? error.message : String(error),
      },
      verifiedAuthorization: false,
    };
  }

  const tokens = normalizeTokensForStructure(description);
  const matched: Array<{
    id: string;
    content: AuthorizedPatternContent;
    confidence?: ConfidenceLevel;
    sourceAuthor?: string;
    sourceName?: string;
  }> = [];

  for (const item of items) {
    if (item.status !== 'active') continue;

    let content: AuthorizedPatternContent;
    try {
      const parsed: unknown = JSON.parse(item.content);
      if (!isValidAuthorizedPatternContent(parsed)) {
        return {
          match: { kind: 'error', reason: 'Malformed authorized pattern content' },
          verifiedAuthorization: false,
        };
      }
      content = parsed;
    } catch {
      return {
        match: { kind: 'error', reason: 'Malformed authorized pattern content' },
        verifiedAuthorization: false,
      };
    }

    // Scope filters — valid patterns outside the scope are simply skipped
    if (content.entityId !== entityId) continue;
    if (!directionsCompatible(direction, content.direction)) continue;
    if (structuralMatch(tokens, content.segments)) {
      matched.push({
        id: item.id,
        content,
        confidence: item.confidence,
        sourceAuthor: item.sourceAuthor,
        sourceName: item.sourceName,
      });
    }
  }

  if (matched.length === 0) {
    return { match: { kind: 'no_match' }, verifiedAuthorization: false };
  }

  const primary = matched[0].content;
  const compatible = matched.every(
    (m) => m.content.glAccountId === primary.glAccountId && m.content.direction === primary.direction,
  );
  if (!compatible) {
    return {
      match: { kind: 'ambiguous', matchedPatternIds: matched.map((m) => m.id) },
      verifiedAuthorization: false,
    };
  }

  const verifiedAuthorization = matched.every((m) => isVerifiedAuthorizedPatternItem(m, m.content));

  return {
    match: {
      kind: 'match',
      authorizedPatternId: matched[0].id,
      matchedPatternIds: matched.map((m) => m.id),
      entityId,
      glAccountId: primary.glAccountId,
      direction: primary.direction,
      sourceCandidateId: primary.sourceCandidateId,
      observationIds: primary.observationIds,
      confidence: matched[0].confidence,
    },
    verifiedAuthorization,
  };
}

export async function matchAuthorizedPattern(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  description: string,
  direction: 'debit' | 'credit' | 'any',
): Promise<AuthorizedPatternMatch> {
  const { match } = await matchAuthorizedPatternInternal(adapter, companyId, entityId, description, direction);
  return match;
}

export async function matchAuthorizedPatternWithAuthority(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  description: string,
  direction: 'debit' | 'credit' | 'any',
): Promise<AuthorizedPatternAuthorityResult> {
  return matchAuthorizedPatternInternal(adapter, companyId, entityId, description, direction);
}

function isVerifiedAuthorizedPatternItem(
  item: { confidence?: unknown; sourceAuthor?: unknown; sourceName?: unknown },
  content: AuthorizedPatternContent,
): boolean {
  if (item.confidence !== 'certain') return false;
  if (item.sourceName !== 'pattern_authorization') return false;
  const author = typeof item.sourceAuthor === 'string' ? item.sourceAuthor.trim() : '';
  if (!author || author === 'system' || author === 'anonymous') return false;
  const authorizedBy = typeof content.authorizedBy === 'string' ? content.authorizedBy.trim() : '';
  if (!authorizedBy || authorizedBy !== author) return false;
  if (typeof content.authorizedAt !== 'string' || content.authorizedAt.trim().length === 0) return false;
  if (typeof content.sourceCandidateId !== 'string' || content.sourceCandidateId.trim().length === 0) return false;
  return true;
}

// ─── Conflicting Pattern Detection (KE-EVOL-001) ────────────────
//
// Detects and persists evidence that authorized structural knowledge
// has been contradicted by subsequent evidence. Does NOT resolve,
// invalidate, supersede, or modify any existing knowledge.
//
// Three deterministic conflict kinds:
//   OBSERVATION_VS_AUTHORIZED  — new observation contradicts authorized pattern
//   AUTHORIZED_VS_EXACT       — exact treatment evolved away from authorized pattern
//   AUTHORIZED_VS_AUTHORIZED  — two authorized patterns propose different treatments

export const CONFLICTING_PATTERN_TYPE = 'classification_conflicting_pattern';

export type ConflictKind =
  | 'OBSERVATION_VS_AUTHORIZED'
  | 'AUTHORIZED_VS_EXACT'
  | 'AUTHORIZED_VS_AUTHORIZED';

/** Persisted conflict content (MemoryItem.content JSON, fixed field order). */
export interface ConflictingPatternContent {
  companyId: string;
  entityId: string;
  direction: 'debit' | 'credit' | 'any';
  kind: ConflictKind;
  authorizedPatternIds: string[];
  conflictingGlAccountId: string;
  observationIds: string[];
  detectedAt: string;
  sourceCandidateId?: string;
  /**
   * Exact-treatment MemoryItem ids implicated by an AUTHORIZED_VS_EXACT
   * conflict, captured at detection time so degradation hits exactly the
   * implicated item and not other treatments of the same entity.
   * Legacy conflicts (pre KE-EVOL-002) omit this field.
   */
  exactTreatmentItemIds?: string[];
}

export type ConflictDetectionResult =
  | { status: 'RECORDED'; conflictId: string; kind: ConflictKind }
  | { status: 'ALREADY_RECORDED'; conflictId: string; kind: ConflictKind }
  | { status: 'NO_CONFLICT' }
  | { status: 'ERROR'; error: string };

function isDirection(value: unknown): value is 'debit' | 'credit' | 'any' {
  return value === 'debit' || value === 'credit' || value === 'any';
}

function isConflictKind(value: unknown): value is ConflictKind {
  return value === 'OBSERVATION_VS_AUTHORIZED'
    || value === 'AUTHORIZED_VS_EXACT'
    || value === 'AUTHORIZED_VS_AUTHORIZED';
}

function isValidConflictingPatternContent(content: unknown): content is ConflictingPatternContent {
  if (!isRecord(content)) return false;
  if (typeof content.companyId !== 'string' || content.companyId === '') return false;
  if (typeof content.entityId !== 'string' || content.entityId === '') return false;
  if (!isDirection(content.direction)) return false;
  if (!isConflictKind(content.kind)) return false;
  if (!Array.isArray(content.authorizedPatternIds)) return false;
  if (typeof content.conflictingGlAccountId !== 'string' || content.conflictingGlAccountId === '') return false;
  if (!Array.isArray(content.observationIds)) return false;
  if (typeof content.detectedAt !== 'string' || content.detectedAt === '') return false;
  if (content.exactTreatmentItemIds !== undefined) {
    if (!Array.isArray(content.exactTreatmentItemIds)) return false;
    if (!content.exactTreatmentItemIds.every((id) => typeof id === 'string')) return false;
  }
  return true;
}

/**
 * Build a deterministic identity key for idempotency comparison.
 * Fixed field order ensures identical logical conflicts produce identical strings.
 * Does NOT include detectedAt or sourceCandidateId — these are metadata, not identity.
 */
function buildConflictIdentityKey(content: ConflictingPatternContent): string {
  return JSON.stringify({
    companyId: content.companyId,
    entityId: content.entityId,
    direction: content.direction,
    kind: content.kind,
    authorizedPatternIds: [...content.authorizedPatternIds].sort(),
    conflictingGlAccountId: content.conflictingGlAccountId,
    observationIds: [...content.observationIds].sort(),
  });
}

/**
 * Check if an existing conflict has the same logical identity as the candidate.
 * Identity excludes detectedAt (timestamp) and sourceCandidateId (metadata).
 */
function hasSameConflictIdentity(existing: ConflictingPatternContent, candidate: ConflictingPatternContent): boolean {
  return buildConflictIdentityKey(existing) === buildConflictIdentityKey(candidate);
}

/**
 * Structural, valid classification item for an entity (exact treatment side).
 */
function isValidEntityClassificationContent(content: unknown): content is ClassificationContent {
  if (!isRecord(content)) return false;
  const entityId = content.entityId;
  if (typeof entityId !== 'string' || entityId === '') return false;
  const glAccountId = content.glAccountId;
  if (typeof glAccountId !== 'string' || glAccountId === '') return false;
  if (!isDirection(content.direction)) return false;
  return true;
}

/**
 * Two structural patterns are applicable to at least one common input iff
 * they have the same token count and no stable position demands two
 * different fixed values. VARIABLE positions accept any token, so a
 * stable/variable pair at the same position is always compatible.
 * Same semantics as the matcher: shared structuralMatch rules, no new matcher.
 */
function structuralSegmentsOverlap(a: StructuralSegment[], b: StructuralSegment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (sa.kind === 'stable' && sb.kind === 'stable' && sa.value !== sb.value) return false;
  }
  return true;
}

/**
 * Idempotency check + persistence of one conflict.
 * Deterministic identity scan first (ALREADY_RECORDED), then C1 record.
 */
async function persistConflict(
  adapter: MemoryAdapter,
  companyId: string,
  conflictContent: ConflictingPatternContent,
): Promise<ConflictDetectionResult> {
  const existingConflicts = await adapter.getByType(companyId, CONFLICTING_PATTERN_TYPE);
  for (const item of existingConflicts) {
    if (item.status !== 'active') continue;
    try {
      const parsed: unknown = JSON.parse(item.content);
      if (isValidConflictingPatternContent(parsed) && hasSameConflictIdentity(parsed, conflictContent)) {
        return { status: 'ALREADY_RECORDED', conflictId: item.id, kind: conflictContent.kind };
      }
    } catch {
      // Malformed existing conflict — not a duplicate of ours
    }
  }

  const created = await adapter.record({
    content: JSON.stringify(conflictContent),
    type: CONFLICTING_PATTERN_TYPE,
    companyId,
    sourceAuthor: 'system',
    sourceName: 'conflict_detection',
    sourceObservedAt: new Date(),
    confidence: 'tentative',
  });
  return { status: 'RECORDED', conflictId: created.id, kind: conflictContent.kind };
}

/**
 * Detect and persist conflicts between authorized structural knowledge
 * and subsequent evidence. Deterministic, no AI, no fuzzy.
 *
 * Three conflict kinds:
 *   OBSERVATION_VS_AUTHORIZED — observation GL differs from authorized pattern GL
 *   AUTHORIZED_VS_EXACT — exact treatment GL differs from authorized pattern GL
 *   AUTHORIZED_VS_AUTHORIZED — two authorized patterns with different GL accounts
 *
 * Identity: kind + companyId + entityId + direction + sorted authorizedPatternIds
 *           + sorted observationIds + conflictingGlAccountId.
 * Same logical evidence → ALREADY_RECORDED. New evidence → RECORDED.
 *
 * Does NOT modify authorized patterns, exact treatment, or create candidates.
 */
export async function detectConflictingPattern(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  direction: 'debit' | 'credit' | 'any',
): Promise<ConflictDetectionResult> {
  if (!companyId || typeof companyId !== 'string') {
    return { status: 'ERROR', error: 'Invalid companyId' };
  }
  if (!entityId || typeof entityId !== 'string') {
    return { status: 'ERROR', error: 'Invalid entityId' };
  }
  if (direction !== 'debit' && direction !== 'credit' && direction !== 'any') {
    return { status: 'ERROR', error: 'Invalid direction' };
  }

  try {
    // Gather authorized patterns for this entity+direction
    const allAuthorized = await adapter.getByType(companyId, AUTHORIZED_PATTERN_TYPE);
    const patterns: Array<{ id: string; content: AuthorizedPatternContent }> = [];
    for (const item of allAuthorized) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidAuthorizedPatternContent(parsed)) continue;
        if (parsed.entityId === entityId && directionsCompatible(direction, parsed.direction)) {
          patterns.push({ id: item.id, content: parsed });
        }
      } catch {
        // Malformed — skip
      }
    }

    if (patterns.length === 0) {
      return { status: 'NO_CONFLICT' };
    }

    // Gather observations for this entity (validated observation content only)
    const allObservations = await adapter.getByType(companyId, OBSERVATION_TYPE);
    const observations: Array<{ id: string; glAccountId: string; direction: 'debit' | 'credit' | 'any'; originalDescription: string }> = [];
    for (const item of allObservations) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidClassificationObservation(parsed)) continue;
        if (parsed.entityId === entityId) {
          observations.push({
            id: item.id,
            glAccountId: parsed.glAccountId,
            direction: parsed.direction,
            originalDescription: parsed.originalDescription,
          });
        }
      } catch {
        // Malformed — skip
      }
    }

    // Gather exact treatment for this entity (validated classification content only)
    const allClassifications = await adapter.getByType(companyId, TYPE);
    const exactMatches: Array<{ id: string; glAccountId: string; direction: 'debit' | 'credit' | 'any' }> = [];
    for (const item of allClassifications) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidEntityClassificationContent(parsed)) continue;
        if (parsed.entityId === entityId) {
          exactMatches.push({
            id: item.id,
            glAccountId: parsed.glAccountId,
            direction: parsed.direction,
          });
        }
      } catch {
        // Malformed — skip
      }
    }

    // ── AUTHORIZED_VS_AUTHORIZED ──────────────────────────────────
    // Two patterns that are BOTH applicable to a common structural input
    // (real segment overlap, not merely same entity) propose different GL.
    if (patterns.length >= 2) {
      const overlapPatternIds: string[] = [];
      let overlapConflictingGlAccountId = '';
      for (let i = 0; i < patterns.length - 1; i++) {
        for (let j = i + 1; j < patterns.length; j++) {
          const a = patterns[i].content;
          const b = patterns[j].content;
          if (a.glAccountId === b.glAccountId) continue;
          if (!directionsCompatible(a.direction, b.direction)) continue;
          if (!structuralSegmentsOverlap(a.segments, b.segments)) continue;
          overlapPatternIds.push(...[patterns[i].id, patterns[j].id].sort());
          overlapConflictingGlAccountId = b.glAccountId;
          i = patterns.length; // break outer loop — first real overlap wins
          break;
        }
      }

      if (overlapPatternIds.length === 2 && overlapConflictingGlAccountId !== '') {
        const conflictContent: ConflictingPatternContent = {
          companyId,
          entityId,
          direction,
          kind: 'AUTHORIZED_VS_AUTHORIZED',
          authorizedPatternIds: overlapPatternIds,
          conflictingGlAccountId: overlapConflictingGlAccountId,
          observationIds: [],
          detectedAt: new Date().toISOString(),
        };
        return await persistConflict(adapter, companyId, conflictContent);
      }
    }

    // ── OBSERVATION_VS_AUTHORIZED ─────────────────────────────────
    // Observation STRUCTURALLY MATCHES the authorized pattern (same rules
    // as the matcher: structuralMatch on the same normalization) AND its
    // confirmed GL differs from the authorized GL.
    for (const pattern of patterns) {
      const conflictingObs = observations.filter(
        (obs) => obs.glAccountId !== pattern.content.glAccountId
          && directionsCompatible(obs.direction, pattern.content.direction)
          && structuralMatch(normalizeTokensForStructure(obs.originalDescription), pattern.content.segments),
      );

      if (conflictingObs.length > 0) {
        const conflictContent: ConflictingPatternContent = {
          companyId,
          entityId,
          direction,
          kind: 'OBSERVATION_VS_AUTHORIZED',
          authorizedPatternIds: [pattern.id],
          conflictingGlAccountId: conflictingObs[0].glAccountId,
          observationIds: conflictingObs.map((o) => o.id).sort(),
          detectedAt: new Date().toISOString(),
          sourceCandidateId: pattern.content.sourceCandidateId,
        };
        return await persistConflict(adapter, companyId, conflictContent);
      }
    }

    // ── AUTHORIZED_VS_EXACT ───────────────────────────────────────
    // Exact treatment GL differs from authorized pattern GL
    if (exactMatches.length === 1) {
      for (const pattern of patterns) {
        if (exactMatches[0].glAccountId !== pattern.content.glAccountId) {
          const conflictContent: ConflictingPatternContent = {
            companyId,
            entityId,
            direction,
            kind: 'AUTHORIZED_VS_EXACT',
            authorizedPatternIds: [pattern.id],
            conflictingGlAccountId: exactMatches[0].glAccountId,
            observationIds: [],
            detectedAt: new Date().toISOString(),
            sourceCandidateId: pattern.content.sourceCandidateId,
            exactTreatmentItemIds: [exactMatches[0].id],
          };
          return await persistConflict(adapter, companyId, conflictContent);
        }
      }
    }

    return { status: 'NO_CONFLICT' };
  } catch (error) {
    return { status: 'ERROR', error: error instanceof Error ? error.message : String(error) };
  }
}

// ─── Treatment Lookup (Phase 2: entity→treatment) ────────────────

export interface TreatmentFound {
  status: 'FOUND';
  glAccountId: string;
  direction: 'debit' | 'credit' | 'any';
  confidence: ConfidenceLevel;
  memoryItemId: string;
}

export interface TreatmentAuthorityResult {
  treatment: TreatmentLookup;
  /**
   * Multi-factor human accreditation check (Alternative 1 integrity guard).
   * Requires confidence === 'certain' combined with non-system sourceAuthor,
   * accredited sourceName ('correction' | 'behavior_meaning_confirmation'),
   * and content.source === 'user_correction'.
   */
  accreditedHumanProvenance: boolean;
}

export interface TreatmentNotFound {
  status: 'NOT_FOUND';
}

export interface TreatmentError {
  status: 'ERROR';
  reason: string;
}

export type TreatmentLookup = TreatmentFound | TreatmentNotFound | TreatmentError;

/**
 * Look up accounting treatment for a known entity within a tenant.
 *
 * Without direction, preserves the legacy companyId + entityId lookup,
 * including old content and ambiguity. With an explicit direction, first
 * filters active items to valid stored debit/credit/any directions compatible
 * via directionsCompatible. Intentional 'any' is compatible with either side;
 * missing/null/invalid stored directions are not an implicit 'any'.
 *
 * Reads ALL active classification items for the given entityId.
 *   0 matches → NOT_FOUND
 *   1 match   → FOUND (complete: glAccountId, direction, confidence, memoryItemId)
 *   >1 matches → ERROR (multiple active treatments = ambiguous, order-independent)
 *
 * The write path (learnFromCorrection) enforces identity on
 * companyId + type + pattern, NOT companyId + entityId. Therefore
 * multiple active MemoryItems per entity IS a valid write state.
 * Any >1 eligible active match is inherently ambiguous — even with identical GL —
 * because direction, confidence, or identity may differ.
 *
 * Does NOT call AI, read EntityContext, or invoke the rule engine.
 * Does NOT modify any data.
 *
 * @param adapter - MemoryAdapter for data access
 * @param companyId - Tenant scope (mandatory)
 * @param entityId - Entity identity from CompanyKnowledge (mandatory)
 * @param direction - Optional explicit movement direction; omitted retains legacy behavior
 * @returns TreatmentLookup: FOUND, NOT_FOUND, or ERROR
 */
function isAccreditedLegacyClassificationItem(
  item: { confidence?: unknown; sourceAuthor?: unknown; sourceName?: unknown },
  content: ClassificationContent,
): boolean {
  if (item.confidence !== 'certain') return false;
  const author = typeof item.sourceAuthor === 'string' ? item.sourceAuthor.trim() : '';
  if (!author || author === 'system' || author === 'anonymous') return false;
  if (item.sourceName !== 'correction' && item.sourceName !== 'behavior_meaning_confirmation') {
    return false;
  }
  return content.source === 'user_correction';
}

async function lookupTreatmentInternal(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  direction?: 'debit' | 'credit',
): Promise<TreatmentAuthorityResult> {
  if (!companyId || typeof companyId !== 'string') {
    return {
      treatment: { status: 'ERROR', reason: 'Invalid companyId' },
      accreditedHumanProvenance: false,
    };
  }

  if (!entityId || typeof entityId !== 'string') {
    return {
      treatment: { status: 'ERROR', reason: 'Invalid entityId' },
      accreditedHumanProvenance: false,
    };
  }

  try {
    // C2: deterministic lookup — all classification items for this company
    const allClassifications = await adapter.getByType(companyId, TYPE);

    // Collect ALL active items matching this entityId
    const matches: Array<{
      content: ClassificationContent;
      confidence: ConfidenceLevel;
      itemId: string;
      sourceAuthor?: string;
      sourceName?: string;
    }> = [];

    for (const item of allClassifications) {
      if (item.status !== 'active') continue;

      try {
        const content = JSON.parse(item.content) as ClassificationContent;
        if (content.entityId === entityId) {
          if (direction !== undefined) {
            // Validate before compatibility: absent/invalid legacy data is not 'any'.
            const storedDirection = content.direction;
            if (storedDirection !== 'debit' && storedDirection !== 'credit' && storedDirection !== 'any') continue;
            if (!directionsCompatible(direction, storedDirection)) continue;
          }
          matches.push({
            content,
            confidence: item.confidence as ConfidenceLevel,
            itemId: item.id,
            sourceAuthor: item.sourceAuthor,
            sourceName: item.sourceName,
          });
        }
      } catch {
        // Malformed content — skip
      }
    }

    if (matches.length === 0) {
      return { treatment: { status: 'NOT_FOUND' }, accreditedHumanProvenance: false };
    }

    if (matches.length === 1) {
      const only = matches[0];
      return {
        treatment: {
          status: 'FOUND',
          glAccountId: only.content.glAccountId,
          direction: only.content.direction,
          confidence: only.confidence,
          memoryItemId: only.itemId,
        },
        accreditedHumanProvenance: isAccreditedLegacyClassificationItem(
          { confidence: only.confidence, sourceAuthor: only.sourceAuthor, sourceName: only.sourceName },
          only.content,
        ),
      };
    }

    // Multiple active matches — ambiguous regardless of content
    // The write path does not enforce entityId-level uniqueness,
    // so >1 active match means the treatment identity is undefined.
    return {
      treatment: {
        status: 'ERROR',
        reason: `Ambiguous active treatment for entity ${entityId}: ${matches.length} active treatments found`,
      },
      accreditedHumanProvenance: false,
    };
  } catch (error) {
    return {
      treatment: {
        status: 'ERROR',
        reason: error instanceof Error ? error.message : String(error),
      },
      accreditedHumanProvenance: false,
    };
  }
}

export async function lookupTreatment(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  direction?: 'debit' | 'credit',
): Promise<TreatmentLookup> {
  const { treatment } = await lookupTreatmentInternal(adapter, companyId, entityId, direction);
  return treatment;
}

export async function lookupTreatmentWithAuthority(
  adapter: MemoryAdapter,
  companyId: string,
  entityId: string,
  direction?: 'debit' | 'credit',
): Promise<TreatmentAuthorityResult> {
  return lookupTreatmentInternal(adapter, companyId, entityId, direction);
}

// ─── Confidence Evolution (KE-EVOL-002) ─────────────────────────
//
// Activates the EXISTING C11 infrastructure (updateConfidence →
// ConfidenceLog + TraceabilityLog) with deterministic signals only:
//   human_confirmation     → certain (explicit user correction authority)
//   deterministic_conflict → uncertain (persisted conflict evidence)
//
// No scoring, no percentages, no thresholds, no counts, no decay,
// no probabilities, no automatic rehabilitation. Compatible evidence
// NEVER changes confidence by itself.

export type ConfidenceEvolutionReason =
  | 'human_confirmation'
  | 'deterministic_conflict'
  | 'human_rehabilitation';

export type ConfidenceEvolutionResult =
  | {
      status: 'UPDATED';
      itemId: string;
      previousConfidence: ConfidenceLevel;
      newConfidence: ConfidenceLevel;
    }
  | { status: 'UNCHANGED'; itemId: string; confidence: ConfidenceLevel }
  | { status: 'NOT_FOUND' }
  | { status: 'ERROR'; error: string };

/**
 * Evolve the confidence of ONE knowledge item through the existing C11
 * infrastructure (adapter.updateConfidence, which writes ConfidenceLog +
 * TraceabilityLog action=confidence_changed).
 *
 * Idempotent by refusal: if the item's current confidence already equals
 * the requested level, returns UNCHANGED WITHOUT writing any log row —
 * no fake ConfidenceLog for a non-change.
 *
 * ERROR is explicit and distinct from UNCHANGED: a read/write failure
 * never degrades into "nothing to do".
 */
export async function evolveClassificationConfidence(
  adapter: MemoryAdapter,
  companyId: string,
  itemId: string,
  newConfidence: ConfidenceLevel,
  reason: ConfidenceEvolutionReason,
): Promise<ConfidenceEvolutionResult> {
  if (!companyId || typeof companyId !== 'string') {
    return { status: 'ERROR', error: 'Invalid companyId' };
  }
  if (!itemId || typeof itemId !== 'string') {
    return { status: 'ERROR', error: 'Invalid itemId' };
  }
  if (newConfidence !== 'certain' && newConfidence !== 'tentative' && newConfidence !== 'uncertain') {
    return { status: 'ERROR', error: 'Invalid newConfidence' };
  }
  if (
    reason !== 'human_confirmation'
    && reason !== 'deterministic_conflict'
    && reason !== 'human_rehabilitation'
  ) {
    return { status: 'ERROR', error: 'Invalid reason' };
  }

  try {
    const item = await adapter.getById(itemId, companyId);
    if (!item) {
      return { status: 'NOT_FOUND' };
    }

    if (item.confidence === newConfidence) {
      return {
        status: 'UNCHANGED',
        itemId,
        confidence: item.confidence,
      };
    }

    // Snapshot BEFORE the mutation: practitioners may hand back
    // shared-reference objects that updateConfidence mutates in place.
    const previousConfidence = item.confidence;

    await adapter.updateConfidence(itemId, newConfidence, reason, companyId);
    return {
      status: 'UPDATED',
      itemId,
      previousConfidence,
      newConfidence,
    };
  } catch (error) {
    return {
      status: 'ERROR',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export type ConflictDegradationResult =
  | { status: 'UPDATED'; degradedItemIds: string[] }
  | { status: 'UNCHANGED' }
  | { status: 'NOT_FOUND' }
  | { status: 'ERROR'; error: string };

/**
 * Degrade to 'uncertain' every ACTIVE knowledge item really questioned by
 * a persisted deterministic conflict:
 *   OBSERVATION_VS_AUTHORIZED → the contradicted authorized pattern(s)
 *   AUTHORIZED_VS_EXACT       → the authorized pattern AND the exact treatment
 *   AUTHORIZED_VS_AUTHORIZED  → every participating authorized pattern
 *
 * The conflict item itself is NEVER degraded or promoted: the certainty
 * that a divergence was DETECTED is different from trust in WHICH
 * treatment is correct.
 *
 * Deterministic: if any target is missing or foreign to the tenant →
 * NOT_FOUND and NOTHING is modified. Idempotent: re-running after a
 * first degradation returns UNCHANGED without writing new log rows.
 *
 * All real changes flow through evolveClassificationConfidence → existing
 * C11 infrastructure (ConfidenceLog + TraceabilityLog) with reason
 * 'deterministic_conflict'.
 */
export async function degradeKnowledgeOnConflict(
  adapter: MemoryAdapter,
  companyId: string,
  conflictId: string,
): Promise<ConflictDegradationResult> {
  if (!companyId || typeof companyId !== 'string') {
    return { status: 'ERROR', error: 'Invalid companyId' };
  }
  if (!conflictId || typeof conflictId !== 'string') {
    return { status: 'ERROR', error: 'Invalid conflictId' };
  }

  try {
    const conflictItem = await adapter.getById(conflictId, companyId);
    if (!conflictItem || conflictItem.type !== CONFLICTING_PATTERN_TYPE) {
      return { status: 'NOT_FOUND' };
    }

    let conflictContent: ConflictingPatternContent;
    try {
      const parsed: unknown = JSON.parse(conflictItem.content);
      if (!isValidConflictingPatternContent(parsed)) {
        return { status: 'ERROR', error: 'Malformed conflict content' };
      }
      if (parsed.companyId !== companyId) {
        return { status: 'ERROR', error: 'Malformed conflict content' };
      }
      conflictContent = parsed;
    } catch {
      return { status: 'ERROR', error: 'Malformed conflict content' };
    }

    // Target set from REAL persisted conflict data
    const targetIds: string[] = [];
    for (const patternId of conflictContent.authorizedPatternIds) {
      if (!targetIds.includes(patternId)) {
        targetIds.push(patternId);
      }
    }

    if (conflictContent.kind === 'AUTHORIZED_VS_EXACT') {
      // Degrade EXACTLY the implicated exact treatment item(s) captured at
      // detection time — never other treatments of the same entity.
      if (Array.isArray(conflictContent.exactTreatmentItemIds)
          && conflictContent.exactTreatmentItemIds.length > 0) {
        for (const exactId of conflictContent.exactTreatmentItemIds) {
          if (!targetIds.includes(exactId)) {
            targetIds.push(exactId);
          }
        }
      } else {
        // Legacy conflicts (pre KE-EVOL-002): fall back to the CURRENT
        // active exact treatment for the same entity+direction. A working
        // detection state for this kind can only have had ONE exact match.
        const allClassifications = await adapter.getByType(companyId, TYPE);
        const legacyExactIds: Array<{ id: string; glAccountId: string }> = [];
        for (const item of allClassifications) {
          if (item.status !== 'active') continue;
          try {
            const parsed: unknown = JSON.parse(item.content);
            if (!isValidEntityClassificationContent(parsed)) continue;
            if (parsed.entityId === conflictContent.entityId
                && directionsCompatible(conflictContent.direction, parsed.direction)) {
              legacyExactIds.push({ id: item.id, glAccountId: parsed.glAccountId });
            }
          } catch {
            // Malformed — skip
          }
        }
        // Only degrade when the state still matches the persisted conflict
        // (exactly one exact treatment AND its GL is the conflicting one)
        if (legacyExactIds.length === 1
            && legacyExactIds[0].glAccountId === conflictContent.conflictingGlAccountId) {
          if (!targetIds.includes(legacyExactIds[0].id)) {
            targetIds.push(legacyExactIds[0].id);
          }
        }
      }
    }

    // Verify ALL targets exist within this tenant BEFORE touching anything
    const targets: Array<{ id: string; item: NonNullable<Awaited<ReturnType<typeof adapter.getById>>> }> = [];
    for (const id of targetIds) {
      const item = await adapter.getById(id, companyId);
      if (!item) {
        return { status: 'NOT_FOUND' };
      }
      targets.push({ id, item });
    }

    // Idempotent ordering: only evolve items whose confidence differs
    const degradedItemIds: string[] = [];
    for (const { id, item } of targets) {
      if (item.confidence === 'uncertain') continue;
      const evolved = await evolveClassificationConfidence(
        adapter,
        companyId,
        id,
        'uncertain',
        'deterministic_conflict',
      );
      if (evolved.status === 'ERROR') {
        return { status: 'ERROR', error: evolved.error };
      }
      if (evolved.status === 'UPDATED') {
        degradedItemIds.push(id);
      }
    }

    if (degradedItemIds.length > 0) {
      return { status: 'UPDATED', degradedItemIds };
    }
    return { status: 'UNCHANGED' };
  } catch (error) {
    return {
      status: 'ERROR',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ─── Pending Conflicts Read (KE-EVOL-001, KE-EVOL-004) ───────────

/**
 * One pending conflict as exposed by getPendingConflicts.
 * conflictItemId is the REAL MemoryItem id of the
 * classification_conflicting_pattern item (no derived id, no index,
 * no substitute hash) — required for later explicit resolution.
 */
export interface PendingConflictEntry {
  conflictItemId: string;
  content: ConflictingPatternContent;
}

export type PendingConflictsResult =
  | { status: 'FOUND'; conflicts: PendingConflictEntry[] }
  | { status: 'EMPTY' }
  | { status: 'ERROR'; error: string };

/**
 * Retrieve PENDING (unresolved) conflict records for a company, optionally
 * filtered by entity.
 *
 * Pending = the persisted conflict has NO recorded human resolution yet.
 * Resolved conflicts are excluded here but remain historically observable
 * via the persisted conflict resolution items (getConflictResolutions).
 *
 * Deterministic contract: an adapter/read failure is an explicit ERROR and
 * is NEVER converted into an empty result.
 *
 * @param adapter - MemoryAdapter for data access
 * @param companyId - Tenant scope (mandatory)
 * @param entityId - Optional entity filter
 * @returns FOUND (1+ unresolved conflicts), EMPTY (0 unresolved conflicts), or ERROR
 */
export async function getPendingConflicts(
  adapter: MemoryAdapter,
  companyId: string,
  entityId?: string,
): Promise<PendingConflictsResult> {
  if (!companyId || typeof companyId !== 'string') {
    return { status: 'ERROR', error: 'Invalid companyId' };
  }

  try {
    // Conflicts explicitly resolved by a human are no longer pending.
    const resolutionItems = await adapter.getByType(companyId, CONFLICT_RESOLUTION_TYPE);
    const resolvedConflictItemIds = new Set<string>();
    for (const item of resolutionItems) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (
          isRecord(parsed)
          && typeof parsed.conflictItemId === 'string'
          && parsed.conflictItemId !== ''
          && parsed.companyId === companyId
        ) {
          resolvedConflictItemIds.add(parsed.conflictItemId);
        }
      } catch {
        // Malformed resolution content — cannot prove resolution; skip
      }
    }

    const items = await adapter.getByType(companyId, CONFLICTING_PATTERN_TYPE);
    const results: PendingConflictEntry[] = [];
    for (const item of items) {
      if (item.status !== 'active') continue;
      if (resolvedConflictItemIds.has(item.id)) continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidConflictingPatternContent(parsed)) continue;
        if (entityId && parsed.entityId !== entityId) continue;
        results.push({ conflictItemId: item.id, content: parsed });
      } catch {
        // Malformed content — skip
      }
    }
    if (results.length === 0) {
      return { status: 'EMPTY' };
    }
    return { status: 'FOUND', conflicts: results };
  } catch (error) {
    return {
      status: 'ERROR',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ─── Explicit Conflict Resolution (KE-EVOL-004) ─────────────────
//
// A deterministic conflict is a verdict ("this divergence was detected"),
// NOT an accounting truth. Which treatment is correct is a HUMAN
// decision. This layer records that human decision explicitly and
// traceably WITHOUT:
//   - rehabilitating, promoting, or downgrading any knowledge item
//   - changing any confidence (pattern, exact treatment, or conflict)
//   - selecting a winner or modifying any GL account
//   - deleting the conflict or rewriting its original evidence
//
// Storage: a SEPARATE MemoryItem of type 'classification_conflict_resolution'
// referencing the conflict by its REAL MemoryItem id. The original conflict
// item is never mutated (append-only evidence preservation); the conflict's
// own status field is never repurposed (read filters treat status !==
// 'active' as excluded everywhere, so a status transition would silently
// hide the conflict from ALL queries, not only from "pending").

export const CONFLICT_RESOLUTION_TYPE = 'classification_conflict_resolution';

/** Persisted resolution content (MemoryItem.content JSON, fixed field order). */
export interface ConflictResolutionContent {
  companyId: string;
  /** Real MemoryItem id of the resolved classification_conflicting_pattern */
  conflictItemId: string;
  /** Non-empty human identity who made the resolution decision */
  resolvedBy: string;
  /** Non-free human record of WHY (mandatory, audited verbatim) */
  resolutionReason: string;
  /** ISO-8601 timestamp generated by the system at resolution time */
  resolvedAt: string;
}

export type ConflictResolutionResult =
  | { status: 'RESOLVED'; conflictItemId: string; resolutionId: string }
  | { status: 'ALREADY_RESOLVED'; conflictItemId: string; resolutionId: string }
  | { status: 'NOT_FOUND' }
  | { status: 'ERROR'; error: string };

function isValidConflictResolutionContent(content: unknown): content is ConflictResolutionContent {
  if (!isRecord(content)) return false;
  const nonEmptyString = (value: unknown): boolean => typeof value === 'string' && value !== '';
  if (!nonEmptyString(content.companyId)) return false;
  if (!nonEmptyString(content.conflictItemId)) return false;
  if (!nonEmptyString(content.resolvedBy)) return false;
  if (!nonEmptyString(content.resolutionReason)) return false;
  if (!nonEmptyString(content.resolvedAt)) return false;
  return true;
}

/**
 * Explicitly resolve one persisted deterministic conflict (HUMAN action).
 *
 * Validation: conflictId must exist within the tenant (missing or foreign
 * → NOT_FOUND, no existence leak); must be of type
 * classification_conflicting_pattern (wrong type → NOT_FOUND); content
 * must be well-formed and match the tenant (else ERROR); resolvedBy and
 * resolutionReason must be non-empty human-provided strings (else ERROR,
 * nothing persisted).
 *
 * Explicit human resolution: nothing in this operation derives the
 * decision from observations, counts, time, similarity, confidence,
 * absence of new conflicts, or any automatic signal.
 *
 * Idempotent: resolving the same conflict again returns ALREADY_RESOLVED
 * with the existing resolution id — no duplicate record, no second
 * decision event for the same conflict.
 *
 * Traceability: the resolution preserves conflictItemId, companyId,
 * resolvedBy, resolutionReason, and resolvedAt. The original conflict
 * item is NEVER modified, never deleted, and its evidence
 * (detectedAt, observationIds, authorizedPatternIds,
 * exactTreatmentItemIds, conflictingGlAccountId) stays untouched.
 *
 * Does NOT rehabilitate any knowledge item, does NOT change any
 * confidence, does NOT choose a winner, does NOT modify GL accounts,
 * and does NOT invoke any other engine.
 */
export async function resolveClassificationConflict(
  adapter: MemoryAdapter,
  companyId: string,
  conflictItemId: string,
  resolvedBy: string,
  resolutionReason: string,
): Promise<ConflictResolutionResult> {
  const invalidInput = !companyId || typeof companyId !== 'string'
    || !conflictItemId || typeof conflictItemId !== 'string'
    || !resolvedBy || typeof resolvedBy !== 'string' || resolvedBy.trim() === ''
    || !resolutionReason || typeof resolutionReason !== 'string' || resolutionReason.trim() === '';
  if (invalidInput) {
    return { status: 'ERROR', error: 'companyId, conflictItemId, resolvedBy and resolutionReason are required' };
  }

  try {
    // Tenant-safe retrieval: returns null for missing OR other-company items
    const item = await adapter.getById(conflictItemId, companyId);
    if (!item || item.type !== CONFLICTING_PATTERN_TYPE) {
      return { status: 'NOT_FOUND' };
    }

    try {
      const parsed: unknown = JSON.parse(item.content);
      if (!isValidConflictingPatternContent(parsed)) {
        return { status: 'ERROR', error: 'Malformed conflict content' };
      }
      if (parsed.companyId !== companyId) {
        return { status: 'ERROR', error: 'Malformed conflict content' };
      }
    } catch {
      return { status: 'ERROR', error: 'Malformed conflict content' };
    }

    // Idempotency: one resolution event per conflict
    const existingResolutions = await adapter.getByType(companyId, CONFLICT_RESOLUTION_TYPE);
    for (const existing of existingResolutions) {
      if (existing.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(existing.content);
        if (
          isRecord(parsed)
          && typeof parsed.conflictItemId === 'string'
          && parsed.conflictItemId === conflictItemId
          && typeof parsed.companyId === 'string'
          && parsed.companyId === companyId
        ) {
          return {
            status: 'ALREADY_RESOLVED',
            conflictItemId,
            resolutionId: existing.id,
          };
        }
      } catch {
        // Malformed existing resolution — not a duplicate of ours
      }
    }

    const resolutionContent: ConflictResolutionContent = {
      companyId,
      conflictItemId,
      resolvedBy,
      resolutionReason,
      resolvedAt: new Date().toISOString(),
    };

    const created = await adapter.record({
      content: JSON.stringify(resolutionContent),
      type: CONFLICT_RESOLUTION_TYPE,
      companyId,
      sourceAuthor: resolvedBy,
      sourceName: 'conflict_resolution',
      sourceObservedAt: new Date(),
      confidence: 'certain',
    });

    return {
      status: 'RESOLVED',
      conflictItemId,
      resolutionId: created.id,
    };
  } catch (error) {
    return {
      status: 'ERROR',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Retrieve ALL persisted conflict resolutions for a company (tenant-scoped).
 * Historical observability surface: resolutions of already-resolved
 * conflicts stay readable here even though those conflicts no longer
 * appear in getPendingConflicts.
 */
export async function getConflictResolutions(
  adapter: MemoryAdapter,
  companyId: string,
): Promise<ConflictResolutionContent[]> {
  if (!companyId || typeof companyId !== 'string') return [];

  try {
    const items = await adapter.getByType(companyId, CONFLICT_RESOLUTION_TYPE);
    const results: ConflictResolutionContent[] = [];
    for (const item of items) {
      if (item.status !== 'active') continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidConflictResolutionContent(parsed)) continue;
        if (parsed.companyId !== companyId) continue;
        results.push(parsed);
      } catch {
        // Malformed content — skip
      }
    }
    return results;
  } catch {
    return [];
  }
}

// ─── Human Rehabilitation (KE-EVOL-005) ─────────────────────────
//
// Explicit HUMAN rehabilitation of knowledge that was degraded by a
// persisted deterministic conflict and whose enabling conflict has since
// been EXPLICITLY RESOLVED by a human.
//
// Immutable rules:
//   AUTOMATIC_REHABILITATION = FORBIDDEN (no thresholds, counts, time
//   windows, scores, decay, or probabilities).
//   REHABILITATION_ACTOR = HUMAN_EXPLICIT (rehabilitatedBy is mandatory).
//   REHABILITATION_TARGET_CONFIDENCE = 'certain'.
//   REHABILITATION_REASON = 'human_rehabilitation'.
//   CONFLICT_RESOLUTION_REQUIRED = YES.
//   ALL_PENDING_CONFLICTS_FOR_ITEM_MUST_BE_CLEAR = YES.
//   FORWARD_CONFLICT_LINKAGE_IS_AUTHORITY = YES (the implicated item ids
//   travel INSIDE the persisted conflict content — no reverse linkage is
//   required, no inference by GL/entityId/description/timestamp/logs).
//   ORPHAN_UNCERTAIN_REHABILITATION = FORBIDDEN (uncertain → certain only
//   with a demonstrable link to a persisted, resolved conflict).
//   LEGACY exact targets are NOT guessed: an AUTHORIZED_VS_EXACT conflict
//   without exactTreatmentItemIds leaves the exact item non-derivable.
//
// Storage decision for traceability (§6): ConfidenceLog + TraceabilityLog
// capture the confidence transition and its reason but do NOT carry the
// enabling conflictItemId, and the resolution record links conflict →
// resolution only. To persist the knowledge item → enabling conflict link
// durably and honestly, the rehabilitation event is stored as a SEPARATE
// MemoryItem of type 'classification_rehabilitation_event' — the same
// append-only type-constant pattern used by
// 'classification_conflict_resolution' (KE-EVOL-004). This is a type
// constant, NOT a schema change.

export const REHABILITATION_EVENT_TYPE = 'classification_rehabilitation_event';

/** Persisted rehabilitation event content (MemoryItem.content JSON, fixed field order). */
export interface RehabilitationEventContent {
  companyId: string;
  /** MemoryItem id of the rehabilitated knowledge item (pattern or exact treatment) */
  knowledgeItemId: string;
  /** Real MemoryItem id of the resolved conflict that enables the rehabilitation */
  conflictItemId: string;
  /** Non-empty human identity who rehabilitated the knowledge */
  rehabilitatedBy: string;
  /** ISO-8601 timestamp generated by the system at rehabilitation time */
  rehabilitatedAt: string;
}

function isValidRehabilitationEventContent(content: unknown): content is RehabilitationEventContent {
  if (!isRecord(content)) return false;
  const nonEmptyString = (value: unknown): boolean => typeof value === 'string' && value !== '';
  return (
    nonEmptyString(content.companyId)
    && nonEmptyString(content.knowledgeItemId)
    && nonEmptyString(content.conflictItemId)
    && nonEmptyString(content.rehabilitatedBy)
    && nonEmptyString(content.rehabilitatedAt)
  );
}

/**
 * Tenant-scoped set of conflict MemoryItem ids that have a valid persisted
 * resolution record. Throws on adapter failure — callers must surface
 * ERROR, never silently treat an unknown state as resolved or pending.
 */
async function getResolvedConflictItemIds(adapter: MemoryAdapter, companyId: string): Promise<Set<string>> {
  const resolutionItems = await adapter.getByType(companyId, CONFLICT_RESOLUTION_TYPE);
  const resolved = new Set<string>();
  for (const item of resolutionItems) {
    if (item.status !== 'active') continue;
    try {
      const parsed: unknown = JSON.parse(item.content);
      if (
        isValidConflictResolutionContent(parsed)
        && parsed.companyId === companyId
      ) {
        resolved.add(parsed.conflictItemId);
      }
    } catch {
      // Malformed resolution content — cannot prove resolution; skip
    }
  }
  return resolved;
}

export type ConflictResolvedCheck = { resolved: boolean };

/**
 * Read-only check: does the given conflict MemoryItem already have a
 * valid persisted resolution record within the tenant?
 *
 * Throws (propagates adapter errors) so call sites never guess on an
 * unknown state — a read failure is an explicit error, not "not resolved".
 */
export async function isConflictResolved(
  adapter: MemoryAdapter,
  companyId: string,
  conflictItemId: string,
): Promise<ConflictResolvedCheck> {
  if (!companyId || typeof companyId !== 'string') {
    throw new Error('Invalid companyId');
  }
  if (!conflictItemId || typeof conflictItemId !== 'string') {
    throw new Error('Invalid conflictItemId');
  }
  const resolved = await getResolvedConflictItemIds(adapter, companyId);
  return { resolved: resolved.has(conflictItemId) };
}

export type PendingConflictImplicationCheck = { implicated: boolean };

/**
 * Read-only check: is this knowledge item implicated by ANY pending
 * (unresolved) classification_conflicting_pattern, company-wide?
 *
 * Implication is the FORWARD linkage written into the conflict content
 * itself: membership in authorizedPatternIds, or — for AUTHORIZED_VS_EXACT
 * conflicts — membership in exactTreatmentItemIds (legacy conflicts that
 * omit the field cannot implicate an exact item and are not guessed).
 * No classification/type-driven lookup, no entityId inference.
 *
 * Throws on adapter failure so callers never promote/degrade on unknown.
 */
export async function isKnowledgeImplicatedByPendingConflict(
  adapter: MemoryAdapter,
  companyId: string,
  knowledgeItemId: string,
): Promise<PendingConflictImplicationCheck> {
  if (!companyId || typeof companyId !== 'string') {
    throw new Error('Invalid companyId');
  }
  if (!knowledgeItemId || typeof knowledgeItemId !== 'string') {
    throw new Error('Invalid knowledgeItemId');
  }

  const resolvedIds = await getResolvedConflictItemIds(adapter, companyId);
  const items = await adapter.getByType(companyId, CONFLICTING_PATTERN_TYPE);
  for (const item of items) {
    if (item.status !== 'active') continue;
    if (resolvedIds.has(item.id)) continue;
    try {
      const parsed: unknown = JSON.parse(item.content);
      if (!isValidConflictingPatternContent(parsed)) continue;
      if (parsed.authorizedPatternIds.includes(knowledgeItemId)) {
        return { implicated: true };
      }
      if (
        parsed.kind === 'AUTHORIZED_VS_EXACT'
        && Array.isArray(parsed.exactTreatmentItemIds)
        && parsed.exactTreatmentItemIds.includes(knowledgeItemId)
      ) {
        return { implicated: true };
      }
    } catch {
      // Malformed content — cannot prove implication; skip
    }
  }
  return { implicated: false };
}

export type RehabilitationResult =
  | { status: 'REHABILITATED'; knowledgeItemId: string; conflictItemId: string; rehabilitationEventId: string }
  | { status: 'ALREADY_CERTAIN'; knowledgeItemId: string }
  | { status: 'CONFLICT_NOT_RESOLVED'; conflictItemId: string }
  | { status: 'OTHER_PENDING_CONFLICT'; conflictItemId: string; blockingConflictItemIds: string[] }
  | { status: 'NOT_IMPLICATED'; conflictItemId: string }
  | { status: 'NOT_UNCERTAIN'; knowledgeItemId: string }
  | { status: 'NOT_FOUND' }
  | { status: 'ERROR'; error: string };

/**
 * Explicit human rehabilitation of knowledge degraded by a persisted,
 * EXPLICITLY RESOLVED deterministic conflict.
 *
 * Preconditions, in order:
 *   A. Tenant: conflict AND knowledge item must belong to companyId
 *      (tenant-safe getById — no existence leak, foreign/missing = NOT_FOUND).
 *   B. Conflict type must be classification_conflicting_pattern
 *      (wrong type → NOT_FOUND, same precedent as resolveClassificationConflict).
 *   C. The conflict must have a valid persisted resolution record,
 *      else CONFLICT_NOT_RESOLVED.
 *   D. Explicit implication: knowledgeItemId must appear in the conflict's
 *      own authorizedPatternIds, or — for AUTHORIZED_VS_EXACT — in its
 *      exactTreatmentItemIds. NO inference by GL/entityId/description/
 *      timestamps/ConfidenceLog → NOT_IMPLICATED.
 *   E. Legacy AUTHORIZED_VS_EXACT conflicts (no exactTreatmentItemIds):
 *      only the explicitly identified pattern may proceed; the exact item
 *      is NOT derivable → NOT_IMPLICATED (never guessed).
 *   F. Current state: knowledge item confidence must be 'uncertain'
 *      ('certain' → ALREADY_CERTAIN; any other state → NOT_UNCERTAIN).
 *   G. Multi-conflict safety: a company-wide scan of remaining pending
 *      conflicts (resolution records excluded). ANY other pending conflict
 *      implicating the knowledge item → OTHER_PENDING_CONFLICT and
 *      NOTHING is modified.
 *
 * On success: confidence evolves to 'certain' via the EXISTING C11 path
 * (evolveClassificationConfidence → ConfidenceLog + TraceabilityLog,
 * reason 'human_rehabilitation') — no direct DB confidence writes, no
 * second confidence system — plus one append-only rehabilitation event
 * MemoryItem preserving the enabling conflict linkage.
 *
 * Chooses no winner, mutates no treatment/pattern content, no GL accounts.
 */
export async function rehabilitateClassificationKnowledge(
  adapter: MemoryAdapter,
  companyId: string,
  conflictItemId: string,
  knowledgeItemId: string,
  rehabilitatedBy: string,
): Promise<RehabilitationResult> {
  const invalidInput = !companyId || typeof companyId !== 'string'
    || !conflictItemId || typeof conflictItemId !== 'string'
    || !knowledgeItemId || typeof knowledgeItemId !== 'string'
    || !rehabilitatedBy || typeof rehabilitatedBy !== 'string' || rehabilitatedBy.trim() === '';
  if (invalidInput) {
    return { status: 'ERROR', error: 'companyId, conflictItemId, knowledgeItemId and rehabilitatedBy are required' };
  }

  try {
    // A + B: tenant-safe conflict retrieval, exact type required
    const conflictItem = await adapter.getById(conflictItemId, companyId);
    if (!conflictItem || conflictItem.type !== CONFLICTING_PATTERN_TYPE) {
      return { status: 'NOT_FOUND' };
    }

    let conflictContent: ConflictingPatternContent;
    try {
      const parsed: unknown = JSON.parse(conflictItem.content);
      if (!isValidConflictingPatternContent(parsed)) {
        return { status: 'ERROR', error: 'Malformed conflict content' };
      }
      if (parsed.companyId !== companyId) {
        return { status: 'ERROR', error: 'Malformed conflict content' };
      }
      conflictContent = parsed;
    } catch {
      return { status: 'ERROR', error: 'Malformed conflict content' };
    }

    // A: tenant-safe knowledge retrieval (foreign/missing → NOT_FOUND)
    const knowledgeItem = await adapter.getById(knowledgeItemId, companyId);
    if (!knowledgeItem) {
      return { status: 'NOT_FOUND' };
    }

    // C: the enabling conflict must be explicitly resolved by a human
    const resolvedConflicts = await getResolvedConflictItemIds(adapter, companyId);
    if (!resolvedConflicts.has(conflictItemId)) {
      return { status: 'CONFLICT_NOT_RESOLVED', conflictItemId };
    }

    // D + E: explicit FORWARD implication only; legacy exact targets
    // without exactTreatmentItemIds are NOT derivable and never guessed.
    const implicatesKnowledge =
      conflictContent.authorizedPatternIds.includes(knowledgeItemId)
      || (
        conflictContent.kind === 'AUTHORIZED_VS_EXACT'
        && Array.isArray(conflictContent.exactTreatmentItemIds)
        && conflictContent.exactTreatmentItemIds.includes(knowledgeItemId)
      );
    if (!implicatesKnowledge) {
      return { status: 'NOT_IMPLICATED', conflictItemId };
    }

    // F: current state must be 'uncertain'
    const currentConfidence = knowledgeItem.confidence;
    if (currentConfidence === 'certain') {
      return { status: 'ALREADY_CERTAIN', knowledgeItemId };
    }
    if (currentConfidence !== 'uncertain') {
      return { status: 'NOT_UNCERTAIN', knowledgeItemId };
    }

    // G: company-wide pending-conflict safety. The rehabilitation-enabling
    // conflict is resolved, so it cannot appear here. Any OTHER pending
    // conflict implicating the knowledge item blocks the rehabilitation.
    const pendingItems = await adapter.getByType(companyId, CONFLICTING_PATTERN_TYPE);
    const blockingConflictItemIds: string[] = [];
    for (const item of pendingItems) {
      if (item.status !== 'active') continue;
      if (resolvedConflicts.has(item.id)) continue;
      try {
        const parsed: unknown = JSON.parse(item.content);
        if (!isValidConflictingPatternContent(parsed)) continue;
        const implicatesPending =
          parsed.authorizedPatternIds.includes(knowledgeItemId)
          || (
            parsed.kind === 'AUTHORIZED_VS_EXACT'
            && Array.isArray(parsed.exactTreatmentItemIds)
            && parsed.exactTreatmentItemIds.includes(knowledgeItemId)
          );
        if (implicatesPending) {
          blockingConflictItemIds.push(item.id);
        }
      } catch {
        // Malformed content — cannot prove implication; skip
      }
    }
    if (blockingConflictItemIds.length > 0) {
      return {
        status: 'OTHER_PENDING_CONFLICT',
        conflictItemId,
        blockingConflictItemIds,
      };
    }

    // Confidence transition through the EXISTING C11 infrastructure.
    const evolved = await evolveClassificationConfidence(
      adapter,
      companyId,
      knowledgeItemId,
      'certain',
      'human_rehabilitation',
    );
    if (evolved.status === 'NOT_FOUND') {
      // Lost between the precheck and the write — surface honestly.
      return { status: 'NOT_FOUND' };
    }
    if (evolved.status === 'ERROR') {
      return { status: 'ERROR', error: evolved.error };
    }
    if (evolved.status === 'UNCHANGED') {
      // Confidence already 'certain' between the precheck and the write —
      // idempotent rehabilitation end-state.
      return { status: 'ALREADY_CERTAIN', knowledgeItemId };
    }

    // Traceability linkage (§6): append-only rehabilitation event MemoryItem
    // preserving knowledgeItemId → conflictItemId → resolution provenance.
    const eventContent: RehabilitationEventContent = {
      companyId,
      knowledgeItemId,
      conflictItemId,
      rehabilitatedBy,
      rehabilitatedAt: new Date().toISOString(),
    };
    const event = await adapter.record({
      content: JSON.stringify(eventContent),
      type: REHABILITATION_EVENT_TYPE,
      companyId,
      sourceAuthor: rehabilitatedBy,
      sourceName: 'classification_rehabilitation',
      sourceObservedAt: new Date(),
      confidence: 'certain',
    });

    return {
      status: 'REHABILITATED',
      knowledgeItemId,
      conflictItemId,
      rehabilitationEventId: event.id,
    };
  } catch (error) {
    return {
      status: 'ERROR',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ─── G8-1 — Merge Knowledge Coherence ─────────────────────────────
//
// When a CompanyKnowledge SOURCE entity is merged into TARGET, the
// entity-bound Knowledge Engine items (treatments, observations,
// structural candidates, authorized patterns) must follow the entity so
// that future decisions under TARGET behave exactly as they did under
// SOURCE (DECISION_BEHAVIOR_PRESERVATION).
//
// Certified contract (BLOCK8 / G8-1):
//   - Transfer = rewrite content.entityId in place, preserving itemId,
//     confidence, status, history, and conflict references.
//   - Deactivate = adapter.forget (status → forgotten, history kept).
//   - Exact-treatment collision (different glAccountId/direction) and
//     AP2 authorized-pattern collision (same direction, different GL)
//     require EXPLICIT human resolution; never auto-select, never use
//     confidence as a tie-break (§7.D, §10).
//   - Different direction (AP3/AP4) is NOT a collision by itself (§10).
//   - Observations and structural candidates transfer with exact-content
//     idempotency (TRANSFER_COMBINE): no logical duplicates under TARGET
//     (§8, §9).
//   - Conflicts are never rebound — gating works on preserved itemIds
//     (CONFLICTS_REQUIRE_REBIND=NO, §11).
//   - Merge never modifies confidence (§12).

export type MergeSideChoice = 'source' | 'target';

export interface EntityMergeTreatmentCollision {
  kind: 'treatment';
  source: { itemId: string; glAccountId: string; direction: 'debit' | 'credit' | 'any' };
  target: { itemId: string; glAccountId: string; direction: 'debit' | 'credit' | 'any' };
}

export interface EntityMergePatternCollision {
  kind: 'authorized_pattern';
  direction: 'debit' | 'credit' | 'any';
  source: { itemIds: string[]; glAccountId: string };
  target: { itemIds: string[]; glAccountId: string };
}

export type EntityMergeCollision =
  | EntityMergeTreatmentCollision
  | EntityMergePatternCollision;

export interface EntityMergeItem<TContent> {
  itemId: string;
  content: TContent;
  confidence: ConfidenceLevel;
}

export interface EntityMergeKnowledgeSnapshot {
  sourceEntityId: string;
  targetEntityId: string;
  /** Pre-existing or malformed state that forbids any write (§6, §7.E). */
  ambiguous: string[];
  sourceTreatment?: EntityMergeItem<ClassificationContent>;
  targetTreatment?: EntityMergeItem<ClassificationContent>;
  sourceObservations: EntityMergeItem<ClassificationObservation>[];
  sourceCandidates: EntityMergeItem<StructuralCandidateContent>[];
  sourcePatterns: EntityMergeItem<AuthorizedPatternContent>[];
  targetPatterns: EntityMergeItem<AuthorizedPatternContent>[];
  treatmentCollision?: EntityMergeTreatmentCollision;
  patternCollisions: EntityMergePatternCollision[];
  collisions: EntityMergeCollision[];
}

export interface EntityMergeChoices {
  treatment?: unknown;
  authorizedPatterns?: unknown;
}

export interface EntityMergeConsolidationSummary {
  transferred: Array<{ itemId: string; type: string }>;
  deactivated: Array<{ itemId: string; type: string; reason: string }>;
  skipped: Array<{ itemId: string; type: string; reason: string }>;
}

/** Ambiguous/malformed KE state — reject before any write (§6). */
export class EntityMergeAmbiguityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EntityMergeAmbiguityError';
  }
}

/**
 * Unresolved collision requiring explicit human choice (§7.D, §10).
 * The message is a machine-readable JSON envelope consumed by MergeDialog:
 * { code: 'G8_1_COLLISION', collisions: EntityMergeCollision[] }.
 */
export class EntityMergeCollisionError extends Error {
  readonly collisions: EntityMergeCollision[];

  constructor(collisions: EntityMergeCollision[]) {
    super(JSON.stringify({ code: 'G8_1_COLLISION', collisions }));
    this.name = 'EntityMergeCollisionError';
    this.collisions = collisions;
  }
}

function isMergeSideChoice(value: unknown): value is MergeSideChoice {
  return value === 'source' || value === 'target';
}

function isTreatmentContent(content: ClassificationContent): boolean {
  return (
    typeof content.glAccountId === 'string' &&
    content.glAccountId !== '' &&
    (content.direction === 'debit' || content.direction === 'credit' || content.direction === 'any')
  );
}

/**
 * Read-only pre-write snapshot of every entity-bound KE item relevant to a
 * SOURCE → TARGET merge, including collision and ambiguity detection.
 * Performs NO writes (§6 prevalidation).
 */
export async function snapshotEntityMergeKnowledge(
  adapter: MemoryAdapter,
  companyId: string,
  sourceEntityId: string,
  targetEntityId: string,
): Promise<EntityMergeKnowledgeSnapshot> {
  if (!companyId || typeof companyId !== 'string') {
    throw new EntityMergeAmbiguityError('Cannot merge: invalid companyId');
  }
  if (!sourceEntityId || !targetEntityId || sourceEntityId === targetEntityId) {
    throw new EntityMergeAmbiguityError('Cannot merge: invalid source/target entity ids');
  }

  const snapshot: EntityMergeKnowledgeSnapshot = {
    sourceEntityId,
    targetEntityId,
    ambiguous: [],
    sourceObservations: [],
    sourceCandidates: [],
    sourcePatterns: [],
    targetPatterns: [],
    patternCollisions: [],
    collisions: [],
  };

  // ── Exact treatments (type 'classification' + entityId) ────────
  const sourceTreatments: Array<EntityMergeItem<ClassificationContent>> = [];
  const targetTreatments: Array<EntityMergeItem<ClassificationContent>> = [];

  const classificationItems = await adapter.getByType(companyId, TYPE);
  for (const item of classificationItems) {
    if (item.status !== 'active') continue;
    try {
      const content = JSON.parse(item.content) as ClassificationContent;
      // Pattern knowledge (learnFromCorrection) is not entity-bound.
      if (!content.entityId) continue;
      const entry: EntityMergeItem<ClassificationContent> = {
        itemId: item.id,
        content,
        confidence: item.confidence,
      };
      if (content.entityId === sourceEntityId) {
        sourceTreatments.push(entry);
      } else if (content.entityId === targetEntityId) {
        targetTreatments.push(entry);
      }
    } catch {
      // Malformed content cannot participate — fail closed below.
      snapshot.ambiguous.push('Malformed classification content for merge');
    }
  }

  for (const entry of sourceTreatments) {
    if (!isTreatmentContent(entry.content)) {
      snapshot.ambiguous.push(
        `Malformed treatment ${entry.itemId} for SOURCE entity ${sourceEntityId}`,
      );
    }
  }
  for (const entry of targetTreatments) {
    if (!isTreatmentContent(entry.content)) {
      snapshot.ambiguous.push(
        `Malformed treatment ${entry.itemId} for TARGET entity ${targetEntityId}`,
      );
    }
  }

  // §7.E: >1 active treatment on either side rejects the merge.
  if (sourceTreatments.length > 1) {
    snapshot.ambiguous.push(
      `Ambiguous active treatment for SOURCE entity ${sourceEntityId}: ${sourceTreatments.length} active treatments found`,
    );
  }
  if (targetTreatments.length > 1) {
    snapshot.ambiguous.push(
      `Ambiguous active treatment for TARGET entity ${targetEntityId}: ${targetTreatments.length} active treatments found`,
    );
  }

  snapshot.sourceTreatment = sourceTreatments[0];
  snapshot.targetTreatment = targetTreatments[0];

  // ── Observations (TRANSFER_COMBINE) ────────────────────────────
  const observationItems = await adapter.getByType(companyId, OBSERVATION_TYPE);
  for (const item of observationItems) {
    if (item.status !== 'active') continue;
    try {
      const content = JSON.parse(item.content) as ClassificationObservation;
      if (content.entityId === sourceEntityId) {
        snapshot.sourceObservations.push({ itemId: item.id, content, confidence: item.confidence });
      }
    } catch {
      snapshot.ambiguous.push(`Malformed observation ${item.id} for merge`);
    }
  }

  // ── Structural candidates (transfer, never auto-authorize) ─────
  const candidateItems = await adapter.getByType(companyId, STRUCTURAL_CANDIDATE_TYPE);
  for (const item of candidateItems) {
    if (item.status !== 'active') continue;
    try {
      const content = JSON.parse(item.content) as StructuralCandidateContent;
      if (content.entityId === sourceEntityId) {
        snapshot.sourceCandidates.push({ itemId: item.id, content, confidence: item.confidence });
      }
    } catch {
      snapshot.ambiguous.push(`Malformed structural candidate ${item.id} for merge`);
    }
  }

  // ── Authorized patterns (dimensional collision check, §10) ─────
  const patternItems = await adapter.getByType(companyId, AUTHORIZED_PATTERN_TYPE);
  const sourceByDirection = new Map<
    'debit' | 'credit' | 'any',
    { glAccountId: string; itemIds: string[] }
  >();
  const targetByDirection = new Map<
    'debit' | 'credit' | 'any',
    { glAccountId: string; itemIds: string[] }
  >();

  const groupPattern = (
    side: 'SOURCE' | 'TARGET',
    entityId: string,
    byDirection: Map<'debit' | 'credit' | 'any', { glAccountId: string; itemIds: string[] }>,
    item: { id: string; content: string; confidence: ConfidenceLevel },
  ): void => {
    try {
      const content = JSON.parse(item.content) as AuthorizedPatternContent;
      if (content.entityId !== entityId) return;
      if (side === 'SOURCE') {
        snapshot.sourcePatterns.push({ itemId: item.id, content, confidence: item.confidence });
      } else {
        snapshot.targetPatterns.push({ itemId: item.id, content, confidence: item.confidence });
      }
      const existing = byDirection.get(content.direction);
      if (!existing) {
        byDirection.set(content.direction, {
          glAccountId: content.glAccountId,
          itemIds: [item.id],
        });
      } else if (existing.glAccountId === content.glAccountId) {
        existing.itemIds.push(item.id);
      } else {
        // Authorize enforces one GL per (entity, direction); >1 means
        // malformed pre-existing state → fail closed (§6).
        snapshot.ambiguous.push(
          `Malformed authorized patterns for ${side} entity ${entityId}: multiple GL accounts in direction ${content.direction}`,
        );
      }
    } catch {
      snapshot.ambiguous.push(`Malformed authorized pattern ${item.id} for merge`);
    }
  };

  for (const item of patternItems) {
    if (item.status !== 'active') continue;
    groupPattern('SOURCE', sourceEntityId, sourceByDirection, item);
    groupPattern('TARGET', targetEntityId, targetByDirection, item);
  }

  // ── Collisions ─────────────────────────────────────────────────
  // Treatment collision (§7.D): both sides present AND different
  // glAccountId or direction. Equal treatments → KEEP TARGET (§7.C).
  if (
    snapshot.sourceTreatment &&
    snapshot.targetTreatment &&
    isTreatmentContent(snapshot.sourceTreatment.content) &&
    isTreatmentContent(snapshot.targetTreatment.content) &&
    (snapshot.sourceTreatment.content.glAccountId !== snapshot.targetTreatment.content.glAccountId ||
      snapshot.sourceTreatment.content.direction !== snapshot.targetTreatment.content.direction)
  ) {
    snapshot.treatmentCollision = {
      kind: 'treatment',
      source: {
        itemId: snapshot.sourceTreatment.itemId,
        glAccountId: snapshot.sourceTreatment.content.glAccountId,
        direction: snapshot.sourceTreatment.content.direction,
      },
      target: {
        itemId: snapshot.targetTreatment.itemId,
        glAccountId: snapshot.targetTreatment.content.glAccountId,
        direction: snapshot.targetTreatment.content.direction,
      },
    };
  }

  // AP2 collision: same direction, different GL. AP3/AP4 (different
  // direction) is NOT a collision. AP1 (same GL + direction) compatible.
  for (const [direction, sourceGroup] of sourceByDirection) {
    const targetGroup = targetByDirection.get(direction);
    if (targetGroup && sourceGroup.glAccountId !== targetGroup.glAccountId) {
      snapshot.patternCollisions.push({
        kind: 'authorized_pattern',
        direction,
        source: { itemIds: sourceGroup.itemIds, glAccountId: sourceGroup.glAccountId },
        target: { itemIds: targetGroup.itemIds, glAccountId: targetGroup.glAccountId },
      });
    }
  }

  snapshot.collisions = [
    ...(snapshot.treatmentCollision ? [snapshot.treatmentCollision] : []),
    ...snapshot.patternCollisions,
  ];

  return snapshot;
}

/**
 * Validate human choices against the snapshot (§6, §7.D, §10).
 * Throws EntityMergeAmbiguityError for ambiguous state or
 * EntityMergeCollisionError when a collision has no explicit resolution.
 */
export function validateEntityMergeChoices(
  snapshot: EntityMergeKnowledgeSnapshot,
  choices: EntityMergeChoices,
): void {
  if (snapshot.ambiguous.length > 0) {
    throw new EntityMergeAmbiguityError(`Cannot merge: ${snapshot.ambiguous.join('; ')}`);
  }

  if (snapshot.collisions.length === 0) return;

  let missing = false;
  if (snapshot.treatmentCollision && !isMergeSideChoice(choices.treatment)) {
    missing = true;
  }
  const patternChoices =
    choices.authorizedPatterns && typeof choices.authorizedPatterns === 'object'
      ? (choices.authorizedPatterns as Record<string, unknown>)
      : undefined;
  for (const collision of snapshot.patternCollisions) {
    if (!isMergeSideChoice(patternChoices?.[collision.direction])) {
      missing = true;
    }
  }

  if (missing) {
    throw new EntityMergeCollisionError(snapshot.collisions);
  }
}

/**
 * Apply the KE consolidation of a validated snapshot: transfers,
 * deactivations, and combine-skips (§7–§10). No confidence changes (§12),
 * no conflict rebinds (§11), no schema/service changes.
 * Callers must wrap this in the merge transaction (§13).
 */
export async function applyEntityMergeKnowledge(
  adapter: MemoryAdapter,
  companyId: string,
  snapshot: EntityMergeKnowledgeSnapshot,
  choices: EntityMergeChoices,
): Promise<EntityMergeConsolidationSummary> {
  // Defense in depth: re-validate before any write.
  validateEntityMergeChoices(snapshot, choices);

  const summary: EntityMergeConsolidationSummary = {
    transferred: [],
    deactivated: [],
    skipped: [],
  };

  const { sourceEntityId, targetEntityId } = snapshot;

  const patternChoices =
    choices.authorizedPatterns && typeof choices.authorizedPatterns === 'object'
      ? (choices.authorizedPatterns as Record<string, unknown>)
      : undefined;

  /** §5/§7/§8: rewrite entityId in place; itemId, confidence, history kept. */
  const transferItem = async <TContent extends object>(
    item: { itemId: string; content: TContent },
    type: string,
    storedType: string | null,
  ): Promise<void> => {
    // Spread overwrite keeps the original key insertion order, so the
    // resulting content string differs from the source only in entityId.
    const nextContent = { ...item.content, entityId: targetEntityId };
    const nextStr = JSON.stringify(nextContent);
    if (storedType !== null) {
      const existing = await adapter.getExactContentByType(companyId, storedType, nextStr);
      if (existing && existing.id !== item.itemId) {
        summary.skipped.push({
          itemId: item.itemId,
          type,
          reason: 'identical_content_exists_under_target',
        });
        return;
      }
    }
    await adapter.update(item.itemId, nextStr, companyId);
    summary.transferred.push({ itemId: item.itemId, type });
  };

  /** Deactivate via the certified forget primitive — history preserved. */
  const deactivateItem = async (itemId: string, type: string): Promise<void> => {
    await adapter.forget(itemId, 'entity_merged', companyId);
    summary.deactivated.push({ itemId, type, reason: 'entity_merged' });
  };

  // ── Exact treatments (§7) ──────────────────────────────────────
  const sourceTreatment = snapshot.sourceTreatment;
  const targetTreatment = snapshot.targetTreatment;

  if (sourceTreatment && targetTreatment) {
    if (!snapshot.treatmentCollision) {
      // §7.C — same treatment: KEEP TARGET, source → historical.
      await deactivateItem(sourceTreatment.itemId, 'treatment');
    } else if (isMergeSideChoice(choices.treatment) && choices.treatment === 'source') {
      // §7.D — human chose source: transfer in place, target loses.
      await transferItem(sourceTreatment, 'treatment', null);
      await deactivateItem(targetTreatment.itemId, 'treatment');
    } else {
      // §7.D — human chose target (validated): source loses.
      await deactivateItem(sourceTreatment.itemId, 'treatment');
    }
  } else if (sourceTreatment) {
    // §7.A — TARGET has none: transfer in place, same itemId.
    await transferItem(sourceTreatment, 'treatment', null);
  }
  // §7.B — only TARGET has a treatment: KEEP TARGET (no-op).

  // ── Observations (§8): TRANSFER_COMBINE with exact-idempotency ─
  for (const item of snapshot.sourceObservations) {
    await transferItem(item, 'observation', OBSERVATION_TYPE);
  }

  // ── Structural candidates (§9): transfer, never auto-authorize ─
  for (const item of snapshot.sourceCandidates) {
    await transferItem(item, 'structural_candidate', STRUCTURAL_CANDIDATE_TYPE);
  }

  // ── Authorized patterns (§10) ──────────────────────────────────
  const collisionByDirection = new Map(
    snapshot.patternCollisions.map((collision) => [collision.direction, collision]),
  );

  for (const item of snapshot.sourcePatterns) {
    const collision = collisionByDirection.get(item.content.direction);
    if (collision) {
      if (isMergeSideChoice(patternChoices?.[collision.direction]) &&
          patternChoices?.[collision.direction] === 'source') {
        // AP2 resolved to source: winner transfers (AP1 now applies).
        await transferItem(item, 'authorized_pattern', AUTHORIZED_PATTERN_TYPE);
      } else {
        // AP2 resolved to target: source pattern loses.
        await deactivateItem(item.itemId, 'authorized_pattern');
      }
    } else {
      // AP1 (same GL) / AP3 / AP4 (different direction): KEEP_BOTH.
      await transferItem(item, 'authorized_pattern', AUTHORIZED_PATTERN_TYPE);
    }
  }

  for (const item of snapshot.targetPatterns) {
    const collision = collisionByDirection.get(item.content.direction);
    if (collision && isMergeSideChoice(patternChoices?.[collision.direction]) &&
        patternChoices?.[collision.direction] === 'source') {
      // AP2 resolved to source: target's colliding pattern loses.
      await deactivateItem(item.itemId, 'authorized_pattern');
    }
    // Otherwise target's pattern is the winner or not involved: keep.
  }

  return summary;
}

// ─── BR-04 Phase 1 — Entity Behavior Meaning (multi-behavior KE domain) ───────

export const ENTITY_BEHAVIOR_MEANING_TYPE = 'entity_behavior_meaning';
export const ENTITY_BEHAVIOR_MEANING_SCHEMA_VERSION = 1 as const;
export const BEHAVIOR_MEANING_SOURCE_NAME = 'behavior_meaning_confirmation';

export type BehaviorDirection = 'debit' | 'credit';

export type BehaviorCriterion =
  | {
      field: 'description';
      operator: 'contains' | 'starts_with' | 'equals';
      value: string;
    }
  | {
      field: 'reference';
      operator: 'contains' | 'equals';
      value: string;
    }
  | {
      field: 'amount';
      operator: 'equals' | 'greater_than' | 'less_than';
      value: number;
    }
  | {
      field: 'amount_range';
      operator: 'between';
      min: number;
      max: number;
    };

export type BehaviorScope =
  | { level: 'company'; bankAccountId: null }
  | { level: 'bank_account'; bankAccountId: string };

export interface BehaviorEvidence {
  transactionIds: string[];
  observedDescriptions: string[];
  movementGroupId?: string | null;
}

export interface BehaviorHumanAuthorization {
  kind: 'human_meaning_confirmation';
  confirmedBy: string;
  confirmedAt: string;
}

export interface EntityBehaviorMeaningContent {
  schemaVersion: typeof ENTITY_BEHAVIOR_MEANING_SCHEMA_VERSION;
  behaviorId: string;
  companyId: string;
  entityId: string;
  direction: BehaviorDirection;
  intent: TransactionIntent;
  scope: BehaviorScope;
  criteria: BehaviorCriterion[];
  glAccountId: string;
  evidence: BehaviorEvidence;
  authorization: BehaviorHumanAuthorization;
}

export interface EntityBehaviorIdentityInput {
  companyId: string;
  entityId: string;
  direction: BehaviorDirection;
  intent: TransactionIntent;
  scope: { level: 'company' | 'bank_account'; bankAccountId: string | null };
  criteria: BehaviorCriterion[];
}

export type EntityBehaviorIdentityResult =
  | {
      ok: true;
      behaviorId: string;
      canonicalPayload: string;
      normalized: {
        schemaVersion: typeof ENTITY_BEHAVIOR_MEANING_SCHEMA_VERSION;
        companyId: string;
        entityId: string;
        direction: BehaviorDirection;
        intent: TransactionIntent;
        scope: BehaviorScope;
        criteria: BehaviorCriterion[];
      };
    }
  | { ok: false; error: string };

export interface RecordEntityBehaviorMeaningInput extends EntityBehaviorIdentityInput {
  glAccountId: string;
  evidence: BehaviorEvidence;
}

export type RecordEntityBehaviorMeaningResult =
  | { status: 'CREATED'; itemId: string; behaviorId: string }
  | { status: 'UNCHANGED'; itemId: string; behaviorId: string }
  | { status: 'CONFLICT'; behaviorId: string; conflictingItemIds: string[]; reason: string }
  | { status: 'UNAUTHORIZED'; reason: string }
  | { status: 'ERROR'; reason: string };

export interface BehaviorMeaningQuery {
  companyId: string;
  entityId: string;
  direction: BehaviorDirection;
  bankAccountId?: string | null;
  description?: string | null;
  reference?: string | null;
  amount?: number | null;
}

export interface ResolvedBehaviorMeaning {
  itemId: string;
  behaviorId: string;
  intent: TransactionIntent;
  direction: BehaviorDirection;
  scope: BehaviorScope;
  criteria: BehaviorCriterion[];
  glAccountId: string;
  evidence: BehaviorEvidence;
  authorization: BehaviorHumanAuthorization;
  confidence: ConfidenceLevel;
}

/**
 * Additive reader result.
 * IMPORTANT: FOUND_CONFIRMED certifies confirmed knowledge only — NEVER
 * authorization to mutate transactions, apply movements, or post journals.
 */
export type BehaviorMeaningResolution =
  | { status: 'NOT_FOUND' }
  | { status: 'FOUND_CONFIRMED'; meaning: ResolvedBehaviorMeaning }
  | { status: 'FOUND_TENTATIVE'; meaning: ResolvedBehaviorMeaning }
  | { status: 'MULTIPLE_CANDIDATES'; candidates: ResolvedBehaviorMeaning[] }
  | { status: 'CONFLICT'; conflictingItemIds: string[]; reason: string };

function isValidTransactionIntent(value: unknown): value is TransactionIntent {
  return (
    typeof value === 'string' &&
    (TRANSACTION_INTENT_VALUES as readonly string[]).includes(value)
  );
}

function roundMoneyMagnitude(value: number): number {
  return Math.round(value * 100) / 100;
}

function normalizeBehaviorCriterion(raw: BehaviorCriterion): BehaviorCriterion | null {
  if (!raw || typeof raw !== 'object') return null;

  if (raw.field === 'description') {
    if (raw.operator !== 'contains' && raw.operator !== 'starts_with' && raw.operator !== 'equals') {
      return null;
    }
    if (typeof raw.value !== 'string') return null;
    const normalizedValue = normalizeDescription(raw.value);
    if (!normalizedValue) return null;
    return { field: 'description', operator: raw.operator, value: normalizedValue };
  }

  if (raw.field === 'reference') {
    if (raw.operator !== 'contains' && raw.operator !== 'equals') {
      return null;
    }
    if (typeof raw.value !== 'string') return null;
    const normalizedValue = normalizeDescription(raw.value);
    if (!normalizedValue) return null;
    return { field: 'reference', operator: raw.operator, value: normalizedValue };
  }

  if (raw.field === 'amount') {
    if (raw.operator !== 'equals' && raw.operator !== 'greater_than' && raw.operator !== 'less_than') {
      return null;
    }
    if (typeof raw.value !== 'number' || !Number.isFinite(raw.value) || raw.value < 0) {
      return null;
    }
    return { field: 'amount', operator: raw.operator, value: roundMoneyMagnitude(raw.value) };
  }

  if (raw.field === 'amount_range') {
    if (raw.operator !== 'between') return null;
    if (
      typeof raw.min !== 'number' ||
      !Number.isFinite(raw.min) ||
      raw.min < 0 ||
      typeof raw.max !== 'number' ||
      !Number.isFinite(raw.max) ||
      raw.max < raw.min
    ) {
      return null;
    }
    return {
      field: 'amount_range',
      operator: 'between',
      min: roundMoneyMagnitude(raw.min),
      max: roundMoneyMagnitude(raw.max),
    };
  }

  return null;
}

/**
 * Compute deterministic canonical JSON identity and sha256 behaviorId.
 * GL account, evidence, and actor metadata are intentionally excluded so
 * two confirmations targeting different GL accounts for the same behavior
 * collide deterministically as CONFLICT rather than creating duplicates.
 */
export function buildEntityBehaviorIdentity(
  input: EntityBehaviorIdentityInput,
): EntityBehaviorIdentityResult {
  if (!input || typeof input !== 'object') {
    return { ok: false, error: 'Invalid identity input' };
  }

  const companyId = typeof input.companyId === 'string' ? input.companyId.trim() : '';
  const entityId = typeof input.entityId === 'string' ? input.entityId.trim() : '';
  if (!companyId) return { ok: false, error: 'Invalid companyId' };
  if (!entityId) return { ok: false, error: 'Invalid entityId' };

  if (input.direction !== 'debit' && input.direction !== 'credit') {
    return { ok: false, error: 'Direction must be explicitly debit or credit' };
  }

  if (!isValidTransactionIntent(input.intent)) {
    return { ok: false, error: 'Invalid transaction intent' };
  }

  if (!input.scope || typeof input.scope !== 'object') {
    return { ok: false, error: 'Invalid scope' };
  }
  let normalizedScope: BehaviorScope;
  if (input.scope.level === 'company') {
    if (input.scope.bankAccountId !== null && input.scope.bankAccountId !== undefined) {
      return { ok: false, error: 'Company scope must not include bankAccountId' };
    }
    normalizedScope = { level: 'company', bankAccountId: null };
  } else if (input.scope.level === 'bank_account') {
    const bankAccountId =
      typeof input.scope.bankAccountId === 'string' ? input.scope.bankAccountId.trim() : '';
    if (!bankAccountId) {
      return { ok: false, error: 'bank_account scope requires bankAccountId' };
    }
    normalizedScope = { level: 'bank_account', bankAccountId };
  } else {
    return { ok: false, error: 'Invalid scope level' };
  }

  if (!Array.isArray(input.criteria) || input.criteria.length === 0) {
    return { ok: false, error: 'At least one observable criterion is required' };
  }

  const deduped = new Map<string, BehaviorCriterion>();
  for (const rawCriterion of input.criteria) {
    const normalizedCriterion = normalizeBehaviorCriterion(rawCriterion);
    if (!normalizedCriterion) {
      return { ok: false, error: 'Invalid behavior criterion' };
    }
    deduped.set(JSON.stringify(normalizedCriterion), normalizedCriterion);
  }

  const sortedEntries = [...deduped.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const normalizedCriteria = sortedEntries.map(([, criterion]) => criterion);

  const normalized = {
    schemaVersion: ENTITY_BEHAVIOR_MEANING_SCHEMA_VERSION,
    companyId,
    entityId,
    direction: input.direction,
    intent: input.intent,
    scope: normalizedScope,
    criteria: normalizedCriteria,
  };

  // Canonical structured JSON prevents delimiter-injection ambiguity.
  const canonicalPayload = JSON.stringify(normalized);
  const digest = createHash('sha256').update(canonicalPayload).digest('hex').slice(0, 32);
  const behaviorId = `bhv_v1_${digest}`;

  return { ok: true, behaviorId, canonicalPayload, normalized };
}

function resolveTrustedHumanAuthorization(companyId: string): { userId: string } | null {
  const ctx = currentRequestContext();
  if (!ctx || typeof ctx.userId !== 'string') return null;
  const trimmed = ctx.userId.trim();
  if (!trimmed || trimmed === 'anonymous') return null;
  if (ctx.companyId !== companyId) return null;
  return { userId: trimmed };
}

function normalizeEvidence(raw: BehaviorEvidence): BehaviorEvidence | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!Array.isArray(raw.transactionIds) || !Array.isArray(raw.observedDescriptions)) return null;
  const transactionIds = [
    ...new Set(raw.transactionIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())),
  ];
  const observedDescriptions = [
    ...new Set(raw.observedDescriptions.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())),
  ];
  if (transactionIds.length === 0 && observedDescriptions.length === 0) return null;
  const movementGroupId =
    typeof raw.movementGroupId === 'string' && raw.movementGroupId.trim().length > 0
      ? raw.movementGroupId.trim()
      : null;
  return {
    transactionIds,
    observedDescriptions,
    ...(movementGroupId ? { movementGroupId } : {}),
  };
}

function isValidEntityBehaviorMeaningContent(raw: unknown): raw is EntityBehaviorMeaningContent {
  if (!isRecord(raw)) return false;
  if (raw.schemaVersion !== ENTITY_BEHAVIOR_MEANING_SCHEMA_VERSION) return false;
  if (typeof raw.behaviorId !== 'string' || !raw.behaviorId.startsWith('bhv_v1_')) return false;
  if (typeof raw.companyId !== 'string' || !raw.companyId) return false;
  if (typeof raw.entityId !== 'string' || !raw.entityId) return false;
  if (raw.direction !== 'debit' && raw.direction !== 'credit') return false;
  if (!isValidTransactionIntent(raw.intent)) return false;
  if (typeof raw.glAccountId !== 'string' || !raw.glAccountId) return false;
  if (!isRecord(raw.scope) || !Array.isArray(raw.criteria) || raw.criteria.length === 0) return false;
  if (!isRecord(raw.evidence) || !isRecord(raw.authorization)) return false;
  const identity = buildEntityBehaviorIdentity({
    companyId: raw.companyId,
    entityId: raw.entityId,
    direction: raw.direction,
    intent: raw.intent,
    scope: raw.scope as EntityBehaviorIdentityInput['scope'],
    criteria: raw.criteria as BehaviorCriterion[],
  });
  return identity.ok && identity.behaviorId === raw.behaviorId;
}

/**
 * Persist a human-confirmed entity behavior meaning inside a PostgreSQL transaction
 * serialized by `pg_advisory_xact_lock` on `(companyId, entityId, behaviorId)`.
 *
 * Requires an accredited server session context (`requestContext`), never a
 * caller-supplied actor. Rejects silent overwrites with CONFLICT.
 */
export async function recordEntityBehaviorMeaning(
  runTx: TransactionRunner,
  input: RecordEntityBehaviorMeaningInput,
): Promise<RecordEntityBehaviorMeaningResult> {
  const identity = buildEntityBehaviorIdentity(input);
  if (!identity.ok) {
    return { status: 'ERROR', reason: identity.error };
  }

  const glAccountId = typeof input.glAccountId === 'string' ? input.glAccountId.trim() : '';
  if (!glAccountId) {
    return { status: 'ERROR', reason: 'Invalid glAccountId' };
  }

  const normalizedEvidence = normalizeEvidence(input.evidence);
  if (!normalizedEvidence) {
    return { status: 'ERROR', reason: 'Reviewed evidence (transactionIds or observedDescriptions) is required' };
  }

  const auth = resolveTrustedHumanAuthorization(identity.normalized.companyId);
  if (!auth) {
    return {
      status: 'UNAUTHORIZED',
      reason: 'Human confirmation requires an authenticated server session for the target company',
    };
  }

  try {
    return await runTx(async (tx) => {
      const lockKey = `ke:behavior_meaning:${identity.normalized.companyId}:${identity.normalized.entityId}:${identity.behaviorId}`;
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

      const txAdapter = createAdapter(
        tx as unknown as MemoryPrismaClient,
        (innerFn) => innerFn(tx),
      );
      const existingItems = await txAdapter.getByType(
        identity.normalized.companyId,
        ENTITY_BEHAVIOR_MEANING_TYPE,
      );

      const matches: Array<{ id: string; content: EntityBehaviorMeaningContent }> = [];
      for (const item of existingItems) {
        if (item.status !== 'active') continue;
        try {
          const parsed: unknown = JSON.parse(item.content);
          if (!isValidEntityBehaviorMeaningContent(parsed)) continue;
          if (parsed.companyId !== identity.normalized.companyId) continue;
          if (parsed.behaviorId === identity.behaviorId) {
            matches.push({ id: item.id, content: parsed });
          }
        } catch {
          // Skip malformed item safely
        }
      }

      if (matches.length > 1) {
        return {
          status: 'CONFLICT',
          behaviorId: identity.behaviorId,
          conflictingItemIds: matches.map((m) => m.id),
          reason: `Multiple active behaviors exist for behaviorId ${identity.behaviorId}`,
        };
      }

      if (matches.length === 1) {
        const current = matches[0];
        if (current.content.glAccountId === glAccountId) {
          return {
            status: 'UNCHANGED',
            itemId: current.id,
            behaviorId: identity.behaviorId,
          };
        }
        return {
          status: 'CONFLICT',
          behaviorId: identity.behaviorId,
          conflictingItemIds: [current.id],
          reason: `Behavior ${identity.behaviorId} already maps to a different GL account`,
        };
      }

      const now = new Date();
      const content: EntityBehaviorMeaningContent = {
        schemaVersion: ENTITY_BEHAVIOR_MEANING_SCHEMA_VERSION,
        behaviorId: identity.behaviorId,
        companyId: identity.normalized.companyId,
        entityId: identity.normalized.entityId,
        direction: identity.normalized.direction,
        intent: identity.normalized.intent,
        scope: identity.normalized.scope,
        criteria: identity.normalized.criteria,
        glAccountId,
        evidence: normalizedEvidence,
        authorization: {
          kind: 'human_meaning_confirmation',
          confirmedBy: auth.userId,
          confirmedAt: now.toISOString(),
        },
      };

      const created = await txAdapter.record({
        content: JSON.stringify(content),
        type: ENTITY_BEHAVIOR_MEANING_TYPE,
        companyId: identity.normalized.companyId,
        sourceAuthor: auth.userId,
        sourceName: BEHAVIOR_MEANING_SOURCE_NAME,
        sourceObservedAt: now,
        confidence: 'certain',
      });

      return {
        status: 'CREATED',
        itemId: created.id,
        behaviorId: identity.behaviorId,
      };
    });
  } catch (error) {
    return {
      status: 'ERROR',
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

function matchesBehaviorCriterion(
  criterion: BehaviorCriterion,
  query: BehaviorMeaningQuery,
): boolean {
  if (criterion.field === 'description') {
    if (typeof query.description !== 'string') return false;
    const normDesc = normalizeDescription(query.description);
    if (!normDesc) return false;
    if (criterion.operator === 'contains') return normDesc.includes(criterion.value);
    if (criterion.operator === 'starts_with') return normDesc.startsWith(criterion.value);
    return normDesc === criterion.value;
  }

  if (criterion.field === 'reference') {
    if (typeof query.reference !== 'string') return false;
    const normRef = normalizeDescription(query.reference);
    if (!normRef) return false;
    if (criterion.operator === 'contains') return normRef.includes(criterion.value);
    return normRef === criterion.value;
  }

  if (criterion.field === 'amount') {
    if (typeof query.amount !== 'number' || !Number.isFinite(query.amount)) return false;
    const mag = roundMoneyMagnitude(Math.abs(query.amount));
    if (criterion.operator === 'equals') return mag === criterion.value;
    if (criterion.operator === 'greater_than') return mag > criterion.value;
    return mag < criterion.value;
  }

  if (criterion.field === 'amount_range') {
    if (typeof query.amount !== 'number' || !Number.isFinite(query.amount)) return false;
    const mag = roundMoneyMagnitude(Math.abs(query.amount));
    return mag >= criterion.min && mag <= criterion.max;
  }

  return false;
}

function isAccreditedConfirmedBehaviorItem(
  item: { confidence: ConfidenceLevel; sourceAuthor: string; sourceName: string },
  content: EntityBehaviorMeaningContent,
): boolean {
  if (item.confidence !== 'certain') return false;
  if (item.sourceName !== BEHAVIOR_MEANING_SOURCE_NAME) return false;
  if (content.authorization.kind !== 'human_meaning_confirmation') return false;
  const actor = content.authorization.confirmedBy?.trim();
  if (!actor || actor === 'anonymous') return false;
  return item.sourceAuthor === actor;
}

/**
 * Additive multi-behavior resolver. Evaluates scope and observable criteria without
 * guessing across candidates or promoting tentative / unaccredited items.
 */
export async function resolveEntityBehaviorMeaning(
  adapter: MemoryAdapter,
  query: BehaviorMeaningQuery,
): Promise<BehaviorMeaningResolution> {
  if (!query || typeof query !== 'object') {
    return { status: 'CONFLICT', conflictingItemIds: [], reason: 'Invalid behavior query' };
  }
  const companyId = typeof query.companyId === 'string' ? query.companyId.trim() : '';
  const entityId = typeof query.entityId === 'string' ? query.entityId.trim() : '';
  if (!companyId || !entityId || (query.direction !== 'debit' && query.direction !== 'credit')) {
    return { status: 'CONFLICT', conflictingItemIds: [], reason: 'Invalid companyId, entityId, or direction' };
  }

  const allItems = await adapter.getByType(companyId, ENTITY_BEHAVIOR_MEANING_TYPE);
  const matching: Array<{
    item: { id: string; confidence: ConfidenceLevel; sourceAuthor: string; sourceName: string };
    content: EntityBehaviorMeaningContent;
  }> = [];

  for (const item of allItems) {
    if (item.status !== 'active') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(item.content);
    } catch {
      continue;
    }
    if (!isValidEntityBehaviorMeaningContent(parsed)) continue;
    if (parsed.companyId !== companyId) continue;
    if (parsed.entityId !== entityId) continue;
    if (parsed.direction !== query.direction) continue;
    if (
      parsed.scope.level === 'bank_account' &&
      parsed.scope.bankAccountId !== (query.bankAccountId ?? null)
    ) {
      continue;
    }
    if (!parsed.criteria.every((criterion) => matchesBehaviorCriterion(criterion, query))) {
      continue;
    }
    matching.push({ item, content: parsed });
  }

  if (matching.length === 0) {
    return { status: 'NOT_FOUND' };
  }

  // Group by behaviorId to distinguish real storage conflicts (same behaviorId > 1)
  // from legitimate distinct behaviors (MULTIPLE_CANDIDATES).
  const byBehavior = new Map<string, typeof matching>();
  for (const entry of matching) {
    const bucket = byBehavior.get(entry.content.behaviorId) ?? [];
    bucket.push(entry);
    byBehavior.set(entry.content.behaviorId, bucket);
  }

  for (const [behaviorId, entries] of byBehavior.entries()) {
    if (entries.length > 1) {
      return {
        status: 'CONFLICT',
        conflictingItemIds: entries.map((e) => e.item.id),
        reason: `Conflicting active records found for behavior ${behaviorId}`,
      };
    }
  }

  const resolvedCandidates: ResolvedBehaviorMeaning[] = matching.map(({ item, content }) => ({
    itemId: item.id,
    behaviorId: content.behaviorId,
    intent: content.intent,
    direction: content.direction,
    scope: content.scope,
    criteria: content.criteria,
    glAccountId: content.glAccountId,
    evidence: content.evidence,
    authorization: content.authorization,
    confidence: item.confidence,
  }));

  if (resolvedCandidates.length > 1) {
    return {
      status: 'MULTIPLE_CANDIDATES',
      candidates: resolvedCandidates,
    };
  }

  const only = matching[0];
  const candidate = resolvedCandidates[0];
  if (isAccreditedConfirmedBehaviorItem(only.item, only.content)) {
    return { status: 'FOUND_CONFIRMED', meaning: candidate };
  }
  return { status: 'FOUND_TENTATIVE', meaning: candidate };
}
