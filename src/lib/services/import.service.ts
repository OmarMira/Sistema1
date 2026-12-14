import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { logger } from '@/lib/logger';
import { db } from '@/lib/db';
import { createAuditLogWithRetry } from '@/lib/audit';
import { assertActiveFiscalPeriod } from '@/lib/fiscal-period-guard';
import {
  applyCsvLayout,
  csvLayoutFingerprint,
  discoverCsvMapping,
  inferCsvMappingFromContent,
  inspectCsvLayout,
  isCsvLayoutMappingApplicable,
  type CsvLayoutMapping,
} from '@/lib/csv-parser';
import { findByCompanyAndFingerprint, persistSuccessfulMapping } from '@/lib/csv-layout-profile-service';
import { parseOFX } from '@/lib/ofx-parser';
import { parsePDFAsync } from '@/lib/pdf-processor';
import type { ParsedPDFResult } from '@/lib/pdf-parser';
import { createBankProfileProposal, resolveApprovedBankProfile } from '@/lib/services/bank-profile-proposal.service';
import { ImportAiError } from '@/lib/ai-import-error';
import { BankProfileRegexError } from '@/lib/security/bank-profile-regex';
import {
  validateAccountHolder,
  isStrictModeEnabled,
} from '@/lib/validation/account-holder-validator';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import {
  ValidationError,
  NotFoundError,
  ConflictError,
  BankAccountRequiredError,
  MathMismatchError,
  AppError,
} from '@/lib/api-error';
import { trackPDFParseDuration } from '@/lib/metrics';
import { withTiming } from '@/lib/timing';
import { generateImportHash, generateLegacyImportHash } from '@/lib/accounting/import-hash';
import { toStatementMonth, toDateString } from '@/lib/accounting/date-window';
import type { ParsedTransaction, StatementBalanceInfo, RuleCondition } from '@/lib/types/shared';
import {
  consultActiveImportRule,
  resolveImportRule,
  type ActiveRuleConsultation,
} from '@/lib/services/rule-precedence-import-resolver';
import { matchingActiveRules } from '@/lib/services/apply-all-engine';
import { loadEntityFirstContext } from '@/lib/services/rule-matching-engine';
import {
  createAuthorityConflictsBatchIfEligible,
  IMPORT_AUTHORITY_CONFLICT_AUDIT_ACTION,
  IMPORT_RULE_OVER_LEGACY_KE_DIVERGENCE_ACTION,
  type AuthorityConflictPayload,
  type CreateAuthorityConflictInput,
} from '@/lib/services/transaction-invariants';
import type { ShadowImportSummary } from '@/lib/services/rule-precedence-shadow';
import {
  isRulePrecedenceShadowEnabled,
  toRulePrecedenceRule,
  runShadowComparison,
  accumulateShadowSummary,
  persistShadowSummaryBestEffort,
  createEmptyShadowImportSummary,
} from '@/lib/services/rule-precedence-shadow';
import { ShadowMetricsReader } from '@/lib/services/shadow-metrics-reader';
import type { ShadowMetricsQuery } from '@/lib/services/shadow-metrics-reader';
import { PrismaAuditLogRepository } from '@/lib/db/audit-log-repository';
import { isOperationalPolicyImportObservationEnabled, getEngineMode } from '@/lib/rule-engine/flag';
import type { EngineMode } from '@/lib/rule-engine/flag';
import { buildDivergenceEvent } from '@/lib/rule-engine/events';
import type { V2EngineResult, PrecedenceEngineResult, RuleEngineDivergenceEvent } from '@/lib/rule-engine/events';
import { runRuleEngineV2Shadow } from '@/lib/services/rule-engine-adapter';
import type { PrismaBankRule } from '@/lib/services/rule-engine-adapter';
import { evaluateOperationalPolicy } from '@/lib/operational-policy/policy-service';
import { IMPORT_OBSERVATION_CONFIG } from '@/lib/operational-policy/import-observation-config';
import type { PolicyObservationResponse, OperationalPolicyDecision } from '@/lib/operational-policy/types';
import { MemoryAdapter } from '@/memory/adapter';
import { createAdapter, lookupTreatmentWithAuthority, matchAuthorizedPatternWithAuthority, recordRuleExecutionEvidence } from '@/memory/classification-knowledge';
import type { AuthorizedPatternMatch } from '@/memory/classification-knowledge';
import { resolveEntity } from '@/memory/entity-resolution';
import {
  recordFinalDecisionTrace,
  type DecisionSource,
} from '@/lib/final-decision-trace';

/**
 * One row of an imported file that was NOT persisted, with the reason.
 * S20.2/S20.3: rejected rows are reported per row instead of aborting the
 * whole import (in-file duplicates and ambiguous Knowledge-Engine rows).
 */
export interface ImportRowRejection {
  /** 1-based position of the row inside the statement's chronological order. */
  rowIndex: number;
  /** "YYYY-MM-DD" */
  date: string;
  description: string;
  amount: number;
  reason: 'duplicate_in_file' | 'ke_error';
  message: string;
}

export interface ImportResult {
  statementId: string;
  transactionCount: number;
  autoCategorizedCount: number;
  duplicatesSkipped: number;
  newAccountCreated: boolean;
  bankAccountName: string;
  suspiciousInstruction?: boolean;
  /**
   * Rows skipped/quarantined with the per-row reason (never silently dropped).
   *
   * Emitted ONLY when at least one row was skipped or quarantined — the same
   * conditional-shape convention `policyObservation` already uses — so a clean
   * import keeps the exact response shape that is part of the published
   * contract (pinned by tests/services/shadow-mode-import.test.ts).
   */
  rejectedRows?: ImportRowRejection[];
  authorityConflicts?: ImportAuthorityConflictSummary[];
  policyObservation?: PolicyObservationResponse;
  /**
   * Movements matched by more than one ACTIVE rule: nothing was applied for
   * them (no GL account, no matched rule) and the competing rules are named
   * so the operator can resolve the conflict. Same notion as Apply All.
   */
  conflicts?: ImportRuleConflict[];
}

export interface ImportRuleConflict {
  /** 1-based position of the row inside the imported statement. */
  rowIndex: number;
  /** "YYYY-MM-DD" */
  date: string;
  description: string;
  amount: number;
  rules: Array<{ id: string; name: string }>;
}

export interface ImportAuthorityConflictSummary {
  approvalId: string;
  transactionId: string;
  importHash: string | null;
  conflictReason: AuthorityConflictPayload['conflictReason'];
  ruleCandidate: AuthorityConflictPayload['ruleCandidate'];
  knowledgeCandidate: AuthorityConflictPayload['knowledgeCandidate'];
}

export interface ImportAuthorityConflictDraft {
  conflictReason: AuthorityConflictPayload['conflictReason'];
  ruleCandidate: AuthorityConflictPayload['ruleCandidate'];
  knowledgeCandidate: AuthorityConflictPayload['knowledgeCandidate'];
}

export interface LegacyKeDivergenceDraft {
  entityId: string;
  memoryItemId: string;
  legacyGlAccountId: string;
  appliedRuleId: string;
  appliedGlAccountId: string;
}

// ─── Import Decision (KE → Rule Engine) ──────────────────────────

export interface ImportDecision {
  source: 'ke' | 'rule_engine' | 'ke_error' | 'pending';
  glAccountId: string | null;
  matchedRuleId: string | null;
  authorityConflict?: ImportAuthorityConflictDraft;
  legacyKeDivergence?: LegacyKeDivergenceDraft;
}

// ─── RuleExecutionAudit on the productive import path (Wave 6 / S8) ────

/**
 * Provenance label written into `RuleExecutionAudit.engineVersion` for rows
 * produced by the PRODUCTIVE import path (rule precedence resolver). It is
 * deliberately distinct from the V2 shadow engine's `RULE_ENGINE_VERSION` so
 * the two audit families can never be confused during forensics.
 */
const IMPORT_RULE_AUDIT_ENGINE_VERSION = 'import-precedence-1.0';

/** One pending audit row, collected inside the import transaction. */
interface ImportRuleAuditPayload {
  /** The PERSISTED BankTransaction id (never the import hash). */
  transactionId: string;
  ruleId: string;
  matchedConditions: Prisma.JsonValue;
}

interface RuleAuditSource {
  id: string;
  conditions: Prisma.JsonValue | null;
  conditionType: string | null;
  conditionValue: string | null;
}

/**
 * Snapshot of the conditions the productive engine actually evaluated: the
 * structured `conditions` JSON when the rule has one, otherwise the legacy
 * single (conditionType, conditionValue) pair.
 */
function ruleConditionsSnapshot(rule: RuleAuditSource): Prisma.JsonValue {
  if (rule.conditions !== null && rule.conditions !== undefined) {
    return rule.conditions;
  }
  return { conditionType: rule.conditionType, conditionValue: rule.conditionValue };
}

/**
 * Best-effort RuleExecutionAudit write for the productive import path.
 *
 * Fire-and-forget by contract: the import transaction has ALREADY committed
 * when this runs, so a failed audit write is logged and discarded — it can
 * never fail, block or roll back the import that produced it.
 */
function persistImportRuleExecutionAudits(
  companyId: string,
  payloads: readonly ImportRuleAuditPayload[],
): void {
  if (payloads.length === 0) return;

  void Promise.all(
    payloads.map((payload) =>
      db.ruleExecutionAudit
        .create({
          data: {
            engineVersion: IMPORT_RULE_AUDIT_ENGINE_VERSION,
            transactionId: payload.transactionId,
            companyId,
            result: 'MATCHED',
            winnerRuleId: payload.ruleId,
            candidateCount: 1,
            candidateList: JSON.stringify([
              { ruleId: payload.ruleId, conditions: payload.matchedConditions },
            ]),
            trace: JSON.stringify({
              source: 'IMPORT_PRODUCTIVE_PATH',
              matchedConditions: payload.matchedConditions,
            }),
          },
        })
        .catch((error: unknown) => {
          logger.warn('[IMPORT RULE EXECUTION AUDIT] write failed', {
            companyId,
            transactionId: payload.transactionId,
            ruleId: payload.ruleId,
            error: error instanceof Error ? error.message : String(error),
          });
        }),
    ),
  ).catch(() => {
    // Never surfaces: the import is already committed at this point.
  });
}

/**
 * Resolve import classification using single-memory architecture:
 * Entity Resolution → Treatment Lookup → Rule Engine fallback.
 *
 * Flow:
 *   0. Missing/invalid movement direction → pending, without lookup/fallback
 *   1. resolveEntity(companyId, description) → KNOWN / UNKNOWN / ERROR
 *   2. If KNOWN: direction-scoped lookupTreatment → FOUND / NOT_FOUND / ERROR
 *   3. FOUND → use KE treatment (glAccountId), skip rule engine
 *   4. NOT_FOUND → rule engine
 *   5. Any ERROR → ke_error (no rule engine, no AI)
 *   6. UNKNOWN → rule engine
 *
 * @param keAdapter — MemoryAdapter for KE lookup
 * @param companyId — Company scope
 * @param description — Transaction description to classify
 * @param resolveRule — Callback that runs the rule engine (only called on MISS/UNKNOWN)
 * @param direction — Validated movement direction; omission is pending, never 'any'
 * @returns ImportDecision with source, glAccountId, and matchedRuleId
 */
function conflictReasonForRuleConsultation(
  ruleConsult: ActiveRuleConsultation,
): AuthorityConflictPayload['conflictReason'] {
  if (ruleConsult.status === 'ambiguous') return 'rule_engine_ambiguous_vs_knowledge';
  if (ruleConsult.status === 'invalid') return 'active_rule_missing_effective_gl_vs_knowledge';
  if (ruleConsult.status === 'unavailable') return 'rule_engine_unavailable_vs_knowledge';
  return 'rule_vs_authorized_pattern';
}

function buildAuthorityConflictDraft(
  ruleConsult: ActiveRuleConsultation,
  knowledgeCandidate: AuthorityConflictPayload['knowledgeCandidate'],
  overrideReason?: AuthorityConflictPayload['conflictReason'],
): ImportAuthorityConflictDraft {
  return {
    conflictReason: overrideReason ?? conflictReasonForRuleConsultation(ruleConsult),
    ruleCandidate: {
      engineMode: ruleConsult.engineMode,
      status: ruleConsult.status,
      matchedRuleId: ruleConsult.matchedRuleId,
      glAccountId: ruleConsult.glAccountId,
      candidateRuleIds: [...ruleConsult.evidence.candidateRuleIds],
      reason: ruleConsult.evidence.reason,
      ...(ruleConsult.evidence.errorCode ? { errorCode: ruleConsult.evidence.errorCode } : {}),
    },
    knowledgeCandidate,
  };
}

export async function resolveImportDecision(
  keAdapter: MemoryAdapter,
  companyId: string,
  description: string,
  resolveRule: () => Promise<{ matchedRuleId: string | null; glAccountId: string | null }>,
  direction?: 'debit' | 'credit',
  consultRule?: () => Promise<ActiveRuleConsultation>,
): Promise<ImportDecision> {
  if (direction !== 'debit' && direction !== 'credit') {
    return { source: 'pending', glAccountId: null, matchedRuleId: null };
  }

  // Step 1: Entity Resolution
  let entityResolution;
  try {
    entityResolution = await resolveEntity(companyId, description);
  } catch (resolutionError) {
    logger.error('[KE] Entity resolution threw — not falling back to rule engine', {
      companyId,
      description,
      error: String(resolutionError),
    });
    return { source: 'ke_error', glAccountId: null, matchedRuleId: null };
  }

  // Step 2a: ERROR → ke_error (ambiguous identity)
  if (entityResolution.status === 'ERROR') {
    logger.error('[KE] Entity resolution error — not falling back to rule engine', {
      companyId,
      description,
      reason: entityResolution.reason,
    });
    return { source: 'ke_error', glAccountId: null, matchedRuleId: null };
  }

  // Step 2b: UNKNOWN → rule engine
  if (entityResolution.status === 'UNKNOWN') {
    const resolution = await resolveRule();
    return {
      source: 'rule_engine',
      glAccountId: resolution.glAccountId,
      matchedRuleId: resolution.matchedRuleId,
    };
  }

  // Step 3: KNOWN → Treatment Lookup (with multi-factor authority verification)
  let treatment;
  let accreditedHumanProvenance = false;
  try {
    const lookedUp = await lookupTreatmentWithAuthority(keAdapter, companyId, entityResolution.entityId, direction);
    treatment = lookedUp.treatment;
    accreditedHumanProvenance = lookedUp.accreditedHumanProvenance;
  } catch (treatmentError) {
    logger.error('[KE] Treatment lookup threw — not falling back to rule engine', {
      companyId,
      entityId: entityResolution.entityId,
      error: String(treatmentError),
    });
    return { source: 'ke_error', glAccountId: null, matchedRuleId: null };
  }

  // Step 4a: Treatment ERROR → ke_error (ambiguous treatment)
  if (treatment.status === 'ERROR') {
    logger.error('[KE] Treatment lookup error — not falling back to rule engine', {
      companyId,
      entityId: entityResolution.entityId,
      reason: treatment.reason,
    });
    return { source: 'ke_error', glAccountId: null, matchedRuleId: null };
  }

  // Step 4b: Treatment FOUND → use KE treatment ONLY when both confidence === 'certain'
  // and multi-factor human provenance is verified (Alternative 1 integrity guard).
  // Provisional ('tentative' / 'uncertain') or unaccredited items NEVER auto-assign GL
  // or create JournalEntries; evidence is logged and evaluation continues to rule engine.
  if (treatment.status === 'FOUND') {
    if (treatment.confidence === 'certain' && accreditedHumanProvenance === true) {
      if (!consultRule) {
        return {
          source: 'ke',
          glAccountId: treatment.glAccountId,
          matchedRuleId: null,
        };
      }

      const ruleConsult = await consultRule();
      if (ruleConsult.status === 'matched' && ruleConsult.matchedRuleId && ruleConsult.glAccountId) {
        const execution = await resolveRule();
        if (
          execution.matchedRuleId !== ruleConsult.matchedRuleId ||
          execution.glAccountId !== ruleConsult.glAccountId
        ) {
          return {
            source: 'pending',
            glAccountId: null,
            matchedRuleId: null,
            authorityConflict: buildAuthorityConflictDraft(
              ruleConsult,
              {
                kind: 'legacy_certain',
                entityId: entityResolution.entityId,
                memoryItemId: treatment.memoryItemId,
                authorizedPatternId: null,
                glAccountId: treatment.glAccountId,
              },
              'rule_engine_ambiguous_vs_knowledge',
            ),
          };
        }

        return {
          source: 'rule_engine',
          glAccountId: execution.glAccountId,
          matchedRuleId: execution.matchedRuleId,
          ...(execution.glAccountId !== treatment.glAccountId && {
            legacyKeDivergence: {
              entityId: entityResolution.entityId,
              memoryItemId: treatment.memoryItemId,
              legacyGlAccountId: treatment.glAccountId,
              appliedRuleId: execution.matchedRuleId,
              appliedGlAccountId: execution.glAccountId,
            },
          }),
        };
      }

      if (ruleConsult.status === 'no_match') {
        return {
          source: 'ke',
          glAccountId: treatment.glAccountId,
          matchedRuleId: null,
        };
      }

      return {
        source: 'pending',
        glAccountId: null,
        matchedRuleId: null,
        authorityConflict: buildAuthorityConflictDraft(ruleConsult, {
          kind: 'legacy_certain',
          entityId: entityResolution.entityId,
          memoryItemId: treatment.memoryItemId,
          authorizedPatternId: null,
          glAccountId: treatment.glAccountId,
        }),
      };
    }
    logger.info('[KE] Exact treatment lacks accredited certain human authority — no KE authority; continuing to rule engine', {
      companyId,
      entityId: entityResolution.entityId,
      memoryItemId: treatment.memoryItemId,
      questionedGlAccountId: treatment.glAccountId,
      confidence: treatment.confidence,
      accreditedHumanProvenance,
    });
  }

  // Step 4c: Treatment NOT_FOUND → structural match of AUTHORIZED patterns
  // (GENERALIZACIÓN-005). The exact lookup keeps precedence; the structural
  // match is generalization OF the stored knowledge, not a replacement.
  // KE-EVOL-003: a FOUND-but-questioned exact treatment skips structural
  // matching entirely — the exact knowledge was found, not missing.
  if (treatment.status === 'NOT_FOUND') {
  let structural: AuthorizedPatternMatch;
  let verifiedAuthorization = false;
  try {
    const matched = await matchAuthorizedPatternWithAuthority(keAdapter, companyId, entityResolution.entityId, description, direction);
    structural = matched.match;
    verifiedAuthorization = matched.verifiedAuthorization;
  } catch (structuralError) {
    logger.error('[KE] Structural match threw — not falling back to rule engine', {
      companyId,
      entityId: entityResolution.entityId,
      error: String(structuralError),
    });
    return { source: 'ke_error', glAccountId: null, matchedRuleId: null };
  }
  // Step 4d-a: structural MATCH → requires both confidence === 'certain' and
  // verified pattern_authorization provenance before granting KE execution authority.
  if (structural.kind === 'match') {
    if (structural.confidence === 'certain' && verifiedAuthorization === true) {
      if (!consultRule) {
        logger.info('[KE] Authorized structural pattern matched — using learned treatment', {
          companyId,
          entityId: entityResolution.entityId,
          authorizedPatternId: structural.authorizedPatternId,
          matchedPatternIds: structural.matchedPatternIds,
        });
        return {
          source: 'ke',
          glAccountId: structural.glAccountId,
          matchedRuleId: null,
        };
      }

      const ruleConsult = await consultRule();
      if (
        ruleConsult.status === 'matched' &&
        ruleConsult.matchedRuleId &&
        ruleConsult.glAccountId === structural.glAccountId
      ) {
        const execution = await resolveRule();
        if (
          execution.matchedRuleId !== ruleConsult.matchedRuleId ||
          execution.glAccountId !== ruleConsult.glAccountId
        ) {
          return {
            source: 'pending',
            glAccountId: null,
            matchedRuleId: null,
            authorityConflict: buildAuthorityConflictDraft(
              ruleConsult,
              {
                kind: 's10_authorized_pattern',
                entityId: entityResolution.entityId,
                memoryItemId: structural.authorizedPatternId,
                authorizedPatternId: structural.authorizedPatternId,
                glAccountId: structural.glAccountId,
              },
              'rule_engine_ambiguous_vs_knowledge',
            ),
          };
        }

        return {
          source: 'rule_engine',
          glAccountId: execution.glAccountId,
          matchedRuleId: execution.matchedRuleId,
        };
      }

      if (ruleConsult.status === 'no_match') {
        logger.info('[KE] Authorized structural pattern matched — using learned treatment', {
          companyId,
          entityId: entityResolution.entityId,
          authorizedPatternId: structural.authorizedPatternId,
          matchedPatternIds: structural.matchedPatternIds,
        });
        return {
          source: 'ke',
          glAccountId: structural.glAccountId,
          matchedRuleId: null,
        };
      }

      return {
        source: 'pending',
        glAccountId: null,
        matchedRuleId: null,
        authorityConflict: buildAuthorityConflictDraft(ruleConsult, {
          kind: 's10_authorized_pattern',
          entityId: entityResolution.entityId,
          memoryItemId: structural.authorizedPatternId,
          authorizedPatternId: structural.authorizedPatternId,
          glAccountId: structural.glAccountId,
        }),
      };
    }
    const logMessage = structural.confidence === 'uncertain'
      ? '[KE] Authorized structural pattern matched with uncertain confidence — no KE authority; questioned match preserved for traceability; continuing to rule engine'
      : '[KE] Structural pattern matched without verified certain authorization — no KE authority; questioned match preserved for traceability; continuing to rule engine';
    logger.info(logMessage, {
      companyId,
      entityId: entityResolution.entityId,
      authorizedPatternId: structural.authorizedPatternId,
      matchedPatternIds: structural.matchedPatternIds,
      questionedGlAccountId: structural.glAccountId,
      sourceCandidateId: structural.sourceCandidateId,
      confidence: structural.confidence,
      verifiedAuthorization,
    });
  }

  // Step 4d-b: structural ERROR → ke_error (explicit, never silent NO_MATCH)
  if (structural.kind === 'error') {
    logger.error('[KE] Structural match error — not falling back silently', {
      companyId,
      entityId: entityResolution.entityId,
      reason: structural.reason,
    });
    return { source: 'ke_error', glAccountId: null, matchedRuleId: null };
  }

  // Step 4d-c: structural AMBIGUOUS → no KE decision is invented; the
  // multiple incompatible matches are logged and the existing explicit
  // resolution mechanism downstream of KE (rule engine) keeps control.
  if (structural.kind === 'ambiguous') {
    logger.warn('[KE] Structural match ambiguous — no KE decision; continuing to rule engine', {
      companyId,
      entityId: entityResolution.entityId,
      matchedPatternIds: structural.matchedPatternIds,
    });
  }

  // Step 4d-d / NO_MATCH / AMBIGUOUS: legacy continuation — rule engine
  const resolution = await resolveRule();
  return {
    source: 'rule_engine',
    glAccountId: resolution.glAccountId,
    matchedRuleId: resolution.matchedRuleId,
  };
  }

  // Step 4d-d (uncertain exact treatment): legacy continuation — rule engine
  const resolutionExactlyQuestioned = await resolveRule();
  return {
    source: 'rule_engine',
    glAccountId: resolutionExactlyQuestioned.glAccountId,
    matchedRuleId: resolutionExactlyQuestioned.matchedRuleId,
  };
}

interface BuildV2ShadowDivergenceEventParams {
  transactionId: string;
  companyId: string;
  productiveMode: EngineMode;
  productiveMatchedRuleId: string | null;
  v2Txn: {
    id: string;
    date: Date;
    description: string;
    amount: number;
    bankAccountId: string;
    reference?: string;
  };
  bankRules: PrismaBankRule[];
  precedenceResult: PrecedenceEngineResult;
}

function buildV2ShadowDivergenceEvent(params: BuildV2ShadowDivergenceEventParams): RuleEngineDivergenceEvent | null {
  const { transactionId, companyId, productiveMode, productiveMatchedRuleId } = params;

  let v2Result: V2EngineResult;
  if (productiveMode === 'v2') {
    // V2 is productive: reuse the real productive result — no second execution.
    v2Result = {
      outcome: productiveMatchedRuleId ? 'matched' : 'pending',
      matchedRuleId: productiveMatchedRuleId ?? undefined,
    };
  } else {
    try {
      const match = runRuleEngineV2Shadow(
        params.v2Txn,
        params.bankRules,
        { status: 'not_run' },
        companyId,
      );
      if (match.outcome === 'matched') {
        v2Result = { outcome: 'matched', matchedRuleId: match.matchedRuleId };
      } else if (match.outcome === 'pending') {
        v2Result = { outcome: 'pending', errorCode: match.errorCode };
      } else {
        v2Result = { outcome: 'pending' };
      }
    } catch (error) {
      logger.error('[RULE ENGINE V2 SHADOW ERROR]', {
        error: String(error),
        companyId,
        transactionId,
      });
      v2Result = { outcome: 'pending', errorCode: 'v2_shadow_evaluation_error' };
    }
  }

  return buildDivergenceEvent(transactionId, companyId, v2Result, params.precedenceResult);
}

export class ImportService {
  static async importFile({
    companyId,
    bankAccountId,
    fileName,
    extension,
    buffer,
    content,
    userId,
    bypassHolderValidation = false,
    approvedProposalId,
  }: {
    companyId: string;
    bankAccountId: string | null;
    fileName: string;
    extension: string;
    buffer: Buffer;
    content: string;
    userId: string;
    bypassHolderValidation?: boolean;
    approvedProposalId?: string;
  }): Promise<ImportResult> {
    if (approvedProposalId && extension !== 'pdf') {
      throw new AppError(400, 'La aprobación solo corresponde a un extracto PDF.', 'BANK_PROFILE_APPROVAL_INVALID');
    }
    // ─── PDF parsing ──────────────────────────────────────────────────
    if (extension === 'pdf') {
      let transactions: ParsedTransaction[] = [];
      let bankName = '';
      let accountNo: string | undefined;
      let openingBalance: number | undefined;
      let closingBalance: number | undefined;
      let startDate: Date | undefined;
      let endDate: Date | undefined;
      let accountHolder: string | undefined;
      let requiresProfileApproval = false;
      let suspiciousInstruction = false;
      let profilePreview: ParsedPDFResult['profilePreview'];
      let profileWarnings: string[] = [];
      const approvedProfile = approvedProposalId ? await resolveApprovedBankProfile({
        companyId, approvalId: approvedProposalId, statementDigest: createHash('sha256').update(buffer).digest('hex'),
      }) : undefined;
      if (approvedProposalId && !approvedProfile) {
        throw new AppError(409, 'La aprobación no corresponde a este archivo o dejó de ser válida.', 'BANK_PROFILE_APPROVAL_INVALID');
      }

      try {
        const pdfStart = performance.now();
        logger.info('Starting PDF parse', { fileName });
        const parsed = await parsePDFAsync(buffer, { fileName, companyId, userId, ...(approvedProfile ? { approvedProfile } : {}) });
        trackPDFParseDuration(fileName, performance.now() - pdfStart);
        logger.info('PDF parsed', {
          fileName,
          durationSec: Number(((performance.now() - pdfStart) / 1000).toFixed(1)),
          transactionCount: parsed.transactions.length,
        });

        if (parsed.mathValid === false) {
          logger.warn('Math mismatch — saving with warning for manual review', {
            mismatch: parsed.mismatch,
          });
        }

        transactions = parsed.transactions;
        bankName = parsed.bankName || this.extractBankNameFromFilename(fileName);
        accountNo = parsed.accountNo;
        openingBalance = parsed.openingBalance;
        closingBalance = parsed.closingBalance;
        startDate = parsed.startDate;
        endDate = parsed.endDate;
        accountHolder = parsed.accountHolder;
        requiresProfileApproval = parsed.requiresProfileApproval === true;
        suspiciousInstruction = parsed.suspiciousInstruction === true;
        profilePreview = parsed.profilePreview;
        profileWarnings = parsed.warnings;
      } catch (parseError) {
        if (parseError instanceof MathMismatchError) {
          throw parseError;
        }
        if (parseError instanceof ImportAiError) {
          // A provider outage/config problem is a 503 with a typed code, not a client validation error.
          throw parseError;
        }
        if (parseError instanceof BankProfileRegexError) {
          // Preserve the safe matching-boundary status/code, not arbitrary parser exceptions.
          throw parseError;
        }
        throw new ValidationError(
          parseError instanceof Error ? parseError.message : 'Error al parsear el archivo PDF',
        );
      }

      // Record the warning without copying statement text or account details.
      if (suspiciousInstruction && userId) {
        await createAuditLogWithRetry({ companyId, userId, action: 'BANK_STATEMENT_INSTRUCTION_WARNING', entity: 'BankStatement' })
          .catch(() => logger.warn('Could not record statement security warning'));
      }

      // Pre-validation of account holder name
      const company = await db.company.findUnique({
        where: { id: companyId },
        select: { legalName: true, entityType: true },
      });

      let holderDecision: 'auto_approved' | 'user_approved' | 'rejected' = 'auto_approved';
      let similarityScore = 1.0;

      if (bypassHolderValidation) {
        logger.info('Account holder validation skipped (bypass flag)', {
          extractedHolder: accountHolder,
          legalName: company?.legalName,
        });
      } else if (company && accountHolder) {
        // S3 (Wave 6): `Company.entityType` is a `CompanyEntityType` enum, so the
        // previous `?? 'BUSINESS'` fallback and the `as` cast that bridged the
        // free-form String are both dead — the column is NOT NULL with a default
        // and already carries exactly the union the validator accepts.
        const entityType = company.entityType;
        const validation = validateAccountHolder(accountHolder, company.legalName, entityType);
        similarityScore = validation.score;

        if (validation.requiresApproval) {
          logger.warn('Account holder mismatch — saving with warning', {
            extractedHolder: accountHolder,
            legalName: company.legalName,
            entityType,
            score: validation.score,
            method: validation.method,
          });
          holderDecision = validation.score > 0.3 ? 'user_approved' : 'rejected';
          if (holderDecision === 'rejected') {
            throw new ValidationError(
              `EL_TITULAR_NO_COINCIDE:${accountHolder}:${company.legalName}:${Math.round(validation.score * 100)}`,
            );
          }
        }
      }

      // A proposal is not an import. Persist only its structured rules and a
      // document digest; the preview stays in the response and no bank data is written.
      if (requiresProfileApproval) {
        if (!profilePreview || profilePreview.transactionCount === 0) {
          throw new ValidationError('El formato requiere revisión y no produjo movimientos para mostrar.');
        }
        const proposal = await createBankProfileProposal({
          companyId, userId, proposal: profilePreview.profile,
          statementDigest: createHash('sha256').update(buffer).digest('hex'),
        });
        throw new AppError(409, 'El formato requiere aprobación antes de importar.', 'BANK_PROFILE_APPROVAL_REQUIRED', {
          approvalId: proposal.approvalId, digest: proposal.digest, bankName: profilePreview.profile.bankName,
          transactionCount: profilePreview.transactionCount, openingBalance: profilePreview.openingBalance,
          closingBalance: profilePreview.closingBalance, inflows: profilePreview.inflows, outflows: profilePreview.outflows,
          mathValid: profilePreview.mathValid, mismatch: profilePreview.mismatch, warnings: profileWarnings,
          ...(suspiciousInstruction ? { suspiciousInstruction: true } : {}),
        });
      }

      // Guard: validate before touching the DB — no phantom accounts on failed imports
      if (transactions.length === 0) {
        throw new ValidationError('No hay transacciones para importar');
      }

      logger.info('Looking up bank account', { bankName, accountNo: accountNo || null });
      const { account: bankAccount, newAccountCreated: pdfNewAccount } =
        await this.findOrCreateBankAccount(
          companyId,
          bankAccountId,
          bankName,
          transactions,
          accountNo,
          openingBalance || 0,
        );
      logger.info('Bank account resolved', {
        accountName: bankAccount.accountName,
        accountId: bankAccount.id,
      });

      const balanceInfo: Partial<StatementBalanceInfo> = {};
      if (startDate) balanceInfo.startDate = startDate;
      if (endDate) balanceInfo.endDate = endDate;
      if (openingBalance !== undefined) balanceInfo.openingBalance = openingBalance;
      if (closingBalance !== undefined) balanceInfo.closingBalance = closingBalance;

      logger.info('Saving transactions to database', { count: transactions.length });
      const result = await this.importTransactions(
        companyId,
        bankAccount.id,
        bankAccount.glAccountId,
        transactions,
        'pdf',
        fileName,
        balanceInfo,
        userId,
      );
      logger.info('Import done', {
        saved: result.transactionCount,
        duplicatesSkipped: result.duplicatesSkipped,
      });

      // Create Audit Log for holder validation
      if (userId && accountHolder && company) {
        await createAuditLogWithRetry({
          companyId,
          userId,
          action:
            holderDecision === 'auto_approved'
              ? 'HOLDER_VALIDATION_AUTO_APPROVED'
              : 'HOLDER_VALIDATION_USER_APPROVED',
          entity: 'BankStatement',
          entityId: result.statementId,
          details: JSON.stringify({
            fileName,
            companyLegalName: company.legalName,
            extractedHolderName: accountHolder,
            similarityScore: Math.round(similarityScore * 100) / 100,
            decision: holderDecision,
          }),
        }).catch(() => {});
      }

      return {
        ...result,
        newAccountCreated: pdfNewAccount,
        bankAccountName: bankAccount.accountName,
        ...(suspiciousInstruction ? { suspiciousInstruction: true } : {}),
      };
    }

    // ─── CSV parsing ─────────────────────────────────────────────────
    if (extension === 'csv' || extension === 'tsv' || extension === 'txt') {
      let transactions: ParsedTransaction[];
      let bankName = '';
      try {
        // A/B. Structure inspection: real delimiter + ordered normalized
        // headers. Inspection runs NO column discovery, so the reuse path
        // can fingerprint and look up a stored mapping without discovering.
        const structure = inspectCsvLayout(content);
        const fingerprint = csvLayoutFingerprint(structure);
        const headerCount = structure.orderedNormalizedHeaders.length;

        // C. Tenant-scoped lookup (companyId + fingerprint).
        const profile = await findByCompanyAndFingerprint(companyId, fingerprint);
        const persistedMapping: CsvLayoutMapping | null = profile
          ? {
              delimiter: profile.delimiter,
              dateColumnIndex: profile.dateColumnIndex,
              descriptionColumnIndex: profile.descriptionColumnIndex,
              amountColumnIndex: profile.amountColumnIndex,
              referenceColumnIndex: profile.referenceColumnIndex,
            }
          : null;

        transactions = [];

        // D/E. Reuse the persisted mapping only when it is applicable to
        // this exact header set. Application never discovers.
        if (
          persistedMapping &&
          isCsvLayoutMappingApplicable(persistedMapping, headerCount)
        ) {
          try {
            transactions = applyCsvLayout(content, persistedMapping);
          } catch {
            // Stale/invalid mapping: rejected, fall through to discovery.
            transactions = [];
          }
        }

        // F/G. First import OR stale mapping: discover the REAL mapping,
        // apply it, then persist/repair with what was actually discovered.
        // Header-alias discovery keeps first priority; content-based
        // inference is the deterministic fallback when aliases fail.
        if (transactions.length === 0) {
          let discovered = discoverCsvMapping(structure.orderedNormalizedHeaders);
          if (discovered === null) {
            discovered = inferCsvMappingFromContent(content, structure).mapping;
          }
          if (discovered === null) {
            throw new Error(
              'Could not detect column mapping. Ensure headers include columns for date, description, and amount.',
            );
          }
          const discoveredMapping: CsvLayoutMapping = {
            ...discovered,
            delimiter: structure.delimiter,
          };
          transactions = applyCsvLayout(content, discoveredMapping);
          await persistSuccessfulMapping(companyId, fingerprint, discoveredMapping);
        }

        bankName = this.extractBankNameFromFilename(fileName);
      } catch (parseError) {
        if (parseError instanceof ImportAiError) {
          // A provider outage/config problem is a 503 with a typed code, not a client validation error.
          throw parseError;
        }
        throw new ValidationError(
          parseError instanceof Error ? parseError.message : 'Error al parsear el archivo CSV',
        );
      }

      const { account: bankAccount, newAccountCreated: csvNewAccount } =
        await this.findOrCreateBankAccount(companyId, bankAccountId, bankName, transactions);

      const result = await this.importTransactions(
        companyId,
        bankAccount.id,
        bankAccount.glAccountId,
        transactions,
        'csv',
        fileName,
        undefined,
        userId,
      );

      return {
        ...result,
        newAccountCreated: csvNewAccount,
        bankAccountName: bankAccount.accountName,
      };
    }

    // ─── OFX/QFX parsing ─────────────────────────────────────────────
    if (extension === 'ofx' || extension === 'qfx') {
      let parsed: { bankName: string; transactions: ParsedTransaction[]; accountNumber?: string; openingBalance?: number; closingBalance?: number; startDate?: Date; endDate?: Date };

      try {
        parsed = parseOFX(content);
      } catch (parseError) {
        if (parseError instanceof ImportAiError) {
          // A provider outage/config problem is a 503 with a typed code, not a client validation error.
          throw parseError;
        }
        throw new ValidationError(
          parseError instanceof Error ? parseError.message : 'Error al parsear el archivo OFX/QFX',
        );
      }

      const bankName = parsed.bankName;

      const { account: bankAccount, newAccountCreated: ofxNewAccount } =
        await this.findOrCreateBankAccount(
          companyId,
          bankAccountId,
          bankName,
          parsed.transactions,
          parsed.accountNumber,
          parsed.openingBalance || 0,
        );

      const result = await this.importTransactions(
        companyId,
        bankAccount.id,
        bankAccount.glAccountId,
        parsed.transactions,
        extension as 'ofx' | 'qfx',
        fileName,
        {
          startDate: parsed.startDate,
          endDate: parsed.endDate,
          openingBalance: parsed.openingBalance,
          closingBalance: parsed.closingBalance,
        },
        userId,
      );

      return {
        ...result,
        newAccountCreated: ofxNewAccount,
        bankAccountName: bankAccount.accountName,
      };
    }

    throw new ValidationError(
      `Formato de archivo no soportado: .${extension}. Los formatos soportados son: .csv, .ofx, .qfx, .pdf`,
    );
  }

  private static async findOrCreateBankAccount(
    companyId: string,
    bankAccountId: string | null,
    bankName: string,
    transactions: { description: string; amount: number }[],
    accountNumber?: string,
    openingBalance: number = 0,
    currency: string = 'USD',
  ): Promise<{ account: { id: string; accountName: string; accountNo?: string | null; bankName: string; companyId: string; glAccountId: string }; newAccountCreated: boolean }> {
    if (bankAccountId) {
      const account = await db.bankAccount.findFirst({
        where: { id: bankAccountId, companyId },
      });
      if (!account) {
        throw new NotFoundError('La cuenta bancaria especificada no existe');
      }
      return { account, newAccountCreated: false };
    }

    // Resolution precedence: explicit bankAccountId > accountNumber > bankName.
    // accountNumber MUST be attempted BEFORE bankName: a company may hold
    // several accounts at the same institution, so matching by bank name
    // first would silently attach every statement to whichever account
    // happened to be returned first. bankName remains the fallback for
    // statements that carry no resolvable account number.
    if (accountNumber) {
      const existing = await db.bankAccount.findFirst({
        where: { companyId, accountNo: accountNumber, isActive: true },
      });
      if (existing) return { account: existing, newAccountCreated: false };
    }

    if (bankName) {
      const existing = await db.bankAccount.findFirst({
        where: { companyId, bankName, isActive: true },
      });
      if (existing) return { account: existing, newAccountCreated: false };
    }

    // Si no existe, lanzamos un error que pre-rellenará el modal de creación
    throw new BankAccountRequiredError({
      bankName: bankName || 'Cuenta Bancaria Importada',
      accountNo: accountNumber || null,
      openingBalance,
      currency,
    });
  }

  private static async importTransactions(
    companyId: string,
    bankAccountId: string,
    bankGlAccountId: string,
    transactions: { date: Date; description: string; amount: number; reference?: string }[],
    format: string,
    fileName: string,
    balanceInfo: Partial<StatementBalanceInfo> | undefined,
    userId: string,
  ) {
    if (transactions.length === 0) {
      throw new ValidationError('No hay transacciones para importar');
    }

    // A pending classification is not permission to store invalid money.
    if (transactions.some((txn) => !Number.isFinite(txn.amount))) {
      throw new ValidationError('El importe del movimiento debe ser un número finito.');
    }

    const sorted = [...transactions].sort((a, b) => a.date.getTime() - b.date.getTime());

    const startDate = balanceInfo?.startDate || sorted[0]!.date;
    const endDate = balanceInfo?.endDate || sorted[sorted.length - 1]!.date;
    const openingBalance = balanceInfo?.openingBalance ?? 0;

    const bankAccount = await db.bankAccount.findFirst({
      where: { id: bankAccountId },
      select: { accountNo: true },
    });
    const accountNumber = bankAccount?.accountNo || 'unknown';
    const statementMonth = toStatementMonth(startDate);

    // ─── Deduplicación por importHash (SHA-256) ───────────────────────
    // S20.1 — the hash now covers ONLY the normalized row content, so the same
    // rows are recognized even when the statement range (the old
    // statementMonth hash input) changes. Rows imported by older builds kept
    // the legacy month-scoped hash, so the lookup queries BOTH shapes: nothing
    // that used to be deduplicated stops being deduplicated, and new rows are
    // stored with the content hash. Wave 5 / S6 re-hashed the stored legacy
    // values through migration 20261107000001, which is what makes a re-import
    // under a different statement month a duplicate; the legacy lookup remains
    // for databases restored from an old backup.
    const contentHashes = sorted.map((txn) =>
      generateImportHash({
        companyId,
        accountNumber,
        txDate: toDateString(txn.date),
        amount: txn.amount,
        description: txn.description,
        reference: txn.reference,
      }),
    );
    const legacyHashes = sorted.map((txn) =>
      generateLegacyImportHash({
        companyId,
        accountNumber,
        statementMonth,
        txDate: toDateString(txn.date),
        amount: txn.amount,
        description: txn.description,
      }),
    );

    const existingHashes = await db.bankTransaction.findMany({
      where: { importHash: { in: [...contentHashes, ...legacyHashes] } },
      select: { importHash: true },
    });
    const existingHashSet = new Set(existingHashes.map((t) => t.importHash));

    // S20.2 — identical rows WITHIN one file are skipped per row instead of
    // reaching createMany and violating the importHash unique index (which
    // aborted the whole import).
    const rejectedRows: ImportRowRejection[] = [];
    const rowIndexOfHash = new Map<string, number>();
    const seenHashes = new Set<string>();
    const uniqueTransactions: typeof sorted = [];
    const uniqueHashes: string[] = [];

    for (let idx = 0; idx < sorted.length; idx++) {
      const txn = sorted[idx]!;
      const contentHash = contentHashes[idx]!;
      if (existingHashSet.has(contentHash) || existingHashSet.has(legacyHashes[idx]!)) {
        continue; // ya importada
      }
      if (seenHashes.has(contentHash)) {
        rejectedRows.push({
          rowIndex: idx + 1,
          date: toDateString(txn.date),
          description: txn.description,
          amount: txn.amount,
          reason: 'duplicate_in_file',
          message: 'Fila duplicada dentro del mismo archivo: ya incluida en este extracto.',
        });
        continue;
      }
      seenHashes.add(contentHash);
      rowIndexOfHash.set(contentHash, idx);
      uniqueTransactions.push(txn);
      uniqueHashes.push(contentHash);
    }

    const duplicatesSkipped = sorted.length - uniqueTransactions.length;

    if (uniqueTransactions.length === 0) {
      return {
        statementId: '',
        transactionCount: 0,
        autoCategorizedCount: 0,
        duplicatesSkipped,
        ...(rejectedRows.length > 0 && { rejectedRows }),
      };
    }

    const totalCredits = uniqueTransactions
      .filter((t) => t.amount > 0)
      .reduce((s, t) => s.add(new Prisma.Decimal(t.amount)), new Prisma.Decimal(0))
      .toNumber();
    const totalDebits = uniqueTransactions
      .filter((t) => t.amount < 0)
      .reduce((s, t) => s.add(new Prisma.Decimal(t.amount).abs()), new Prisma.Decimal(0))
      .toNumber();

    const bankRules = await db.bankRule.findMany({
      where: { companyId, isActive: true },
      orderBy: { priority: 'asc' },
      include: {
        glAccount: { select: { id: true } },
        debitGlAccount: { select: { id: true } },
        creditGlAccount: { select: { id: true } },
      },
    });

    const shadowEnabled = isRulePrecedenceShadowEnabled();
    const shadowRules = shadowEnabled ? bankRules.map((r) => toRulePrecedenceRule(r)) : [];
    let shadowSummary: ShadowImportSummary | null = null;
    // Same conflict notion as the Apply All write path: movements matched by
    // more than one ACTIVE rule are never silently resolved. Nothing is applied
    // for them and the competing rules are reported in the import result.
    const entityFirstCtx = await loadEntityFirstContext(companyId);
    const ruleConflicts: ImportRuleConflict[] = [];
    // Wave 6 / S8 — rule matches are collected INSIDE the transaction and
    // written AFTER it commits (best-effort, never blocks the import).
    const ruleAuditPayloads: ImportRuleAuditPayload[] = [];
    const ruleById = new Map(bankRules.map((rule) => [rule.id, rule]));

    const result = await ImportService.inImportTransaction(async (tx) => {
      // Duplicate check inside TX (atomic — prevents race conditions)
      const existingStatement = await tx.bankStatement.findFirst({
        where: { bankAccountId, startDate, endDate },
      });
      if (existingStatement) {
        throw new ConflictError(
          `Ya existe un extracto para el período ${startDate.toISOString().split('T')[0]} – ${endDate.toISOString().split('T')[0]}. Elimine el anterior o use un período diferente.`,
        );
      }

      const statement = await tx.bankStatement.create({
        data: {
          companyId,
          bankAccountId,
          startDate,
          endDate,
          openingBalance,
          // S20.4 — `|| computed` overwrote a legitimate 0.00 closing balance.
          // Only fall back to the recomputed balance when the statement did not
          // report one at all.
          closingBalance: balanceInfo?.closingBalance ?? openingBalance + totalCredits - totalDebits,
          totalCredits,
          totalDebits,
          format,
          fileName,
        },
      });

      let autoCategorizedCount = 0;
      const transactionsToInsert: Prisma.BankTransactionCreateManyInput[] = [];
      // §GAP8-2E — final decision source per importHash (only rows with a
      // final GL get an entry; pending/no-final rows get NO trace).
      const finalDecisionByHash = new Map<
        string,
        { source: DecisionSource; matchedRuleId: string | null }
      >();
      const authorityConflictByHash = new Map<string, ImportAuthorityConflictDraft>();
      const legacyDivergenceByHash = new Map<string, LegacyKeDivergenceDraft>();

      if (shadowEnabled) {
        shadowSummary = createEmptyShadowImportSummary();
      }

      // Knowledge Engine adapter — created once per import, reused across transactions
      const keAdapter = createAdapter(db, (fn) => db.$transaction(fn));

      for (let idx = 0; idx < uniqueTransactions.length; idx++) {
        const txn = uniqueTransactions[idx]!;
        const direction = Number.isFinite(txn.amount) && txn.amount !== 0
          ? (txn.amount < 0 ? 'debit' : 'credit')
          : undefined;

        // ─── Two active rules match: report the conflict, apply nothing ───
        const conflictingRules = direction
          ? await matchingActiveRules(
              {
                id: uniqueHashes[idx]!,
                date: txn.date,
                description: txn.description,
                amount: txn.amount,
                bankAccountId,
              },
              bankRules,
              entityFirstCtx,
              getEngineMode() === 'precedence',
            )
          : [];

        if (conflictingRules.length > 1) {
          ruleConflicts.push({
            rowIndex: (rowIndexOfHash.get(uniqueHashes[idx]!) ?? idx) + 1,
            date: toDateString(txn.date),
            description: txn.description,
            amount: txn.amount,
            rules: conflictingRules.map((rule) => ({ id: rule.id, name: rule.name })),
          });
          transactionsToInsert.push({
            statementId: statement.id,
            companyId,
            date: txn.date,
            description: txn.description,
            amount: txn.amount,
            reference: txn.reference || null,
            isReconciled: false,
            glAccountId: null,
            matchedRuleId: null,
            importHash: uniqueHashes[idx],
          });
          continue;
        }

        // ─── KE → Rule Engine decision (productive function) ──────
        const decision = await resolveImportDecision(
          keAdapter,
          companyId,
          txn.description,
          async () => {
            const resolution = await resolveImportRule(
              {
                id: uniqueHashes[idx]!,
                date: txn.date,
                description: txn.description,
                amount: txn.amount,
                bankAccountId,
                reference: txn.reference,
              },
              bankRules,
              companyId,
            );

            // ─── §GAP8-2B — rule outcome feeds statistical memory ────
            // Advisory evidence only: recorded when the engine produced a
            // usable outcome (winning rule + action, or a genuine no-match).
            // Never authority: no confidence promotion, no permanent
            // knowledge, no classification change.
            if (direction && resolution.matchedRuleId && resolution.glAccountId) {
              await recordRuleExecutionEvidence(keAdapter, companyId, {
                kind: 'RULE_MATCHED',
                ruleId: resolution.matchedRuleId,
                glAccountId: resolution.glAccountId,
                originalDescription: txn.description,
                direction,
                transactionId: uniqueHashes[idx],
              });
            } else if (direction && !resolution.matchedRuleId) {
              await recordRuleExecutionEvidence(keAdapter, companyId, {
                kind: 'RULE_NOT_MATCHED',
                originalDescription: txn.description,
                direction,
                transactionId: uniqueHashes[idx],
              });
            }

            // Persist AI proposal from adapter (if present)
            if (resolution.aiProposal) {
              await tx.pendingApproval.create({
                data: {
                  companyId,
                  action: 'ai_classification_proposal',
                  payload: {
                    companyId,
                    transactionId: uniqueHashes[idx]!,
                    bankAccountId,
                    deterministicResult: resolution.deterministicResult,
                    aiProposal: resolution.aiProposal,
                    proposedEntity: resolution.aiProposal.proposedEntity ?? null,
                  },
                  requestedBy: userId,
                  status: 'pending',
                },
              });
            }

            return resolution;
          },
          direction,
          () =>
            consultActiveImportRule(
              {
                id: uniqueHashes[idx]!,
                date: txn.date,
                description: txn.description,
                amount: txn.amount,
                bankAccountId,
                reference: txn.reference,
              },
              bankRules,
              companyId,
            ),
        );

        const matchedRuleId = decision.matchedRuleId;
        const glAccountId = decision.glAccountId;

        // S20.3 — an ambiguous/incoherent KE classification no longer aborts the
        // whole file: the row is quarantined (never persisted, never posted)
        // and reported per row, while the rest of the statement imports.
        if (decision.source === 'ke_error') {
          rejectedRows.push({
            rowIndex: (rowIndexOfHash.get(uniqueHashes[idx]!) ?? idx) + 1,
            date: toDateString(txn.date),
            description: txn.description,
            amount: txn.amount,
            reason: 'ke_error',
            message: `KE_ERROR: Knowledge Engine no pudo clasificar "${txn.description}". Fila omitida.`,
          });
          continue;
        }

        if (matchedRuleId) autoCategorizedCount++;

        // §GAP8-2E — final decision source: KE final → KNOWLEDGE,
        // rule final → RULE, pending/no final GL → NO trace.
        if (glAccountId) {
          finalDecisionByHash.set(uniqueHashes[idx]!, {
            source: decision.source === 'ke' ? 'KNOWLEDGE' : 'RULE',
            matchedRuleId,
          });
        }
        if (decision.authorityConflict) {
          authorityConflictByHash.set(uniqueHashes[idx]!, decision.authorityConflict);
        }
        if (decision.legacyKeDivergence) {
          legacyDivergenceByHash.set(uniqueHashes[idx]!, decision.legacyKeDivergence);
        }

        if (decision.source !== 'pending' && shadowEnabled && shadowSummary) {
          const execResult = runShadowComparison(
            {
              id: uniqueHashes[idx],
              date: txn.date,
              description: txn.description,
              amount: txn.amount,
              bankAccountId,
              companyId,
            },
            shadowRules,
            matchedRuleId,
            { companyId, transactionId: uniqueHashes[idx] },
          );
          shadowSummary = accumulateShadowSummary(shadowSummary, execResult);

          if (execResult.ok) {
            const divergenceEvent = buildV2ShadowDivergenceEvent({
              transactionId: uniqueHashes[idx]!,
              companyId,
              productiveMode: getEngineMode(),
              productiveMatchedRuleId: matchedRuleId,
              v2Txn: {
                id: uniqueHashes[idx]!,
                date: txn.date,
                description: txn.description,
                amount: txn.amount,
                bankAccountId,
                reference: txn.reference,
              },
              bankRules: bankRules as PrismaBankRule[],
              precedenceResult: {
                reason: execResult.comparison.canonicalReason,
                winnerRuleId: execResult.comparison.canonicalWinnerId,
                ambiguous: execResult.comparison.canonicalAmbiguous,
              },
            });
            if (divergenceEvent) {
              logger.warn('[RULE ENGINE V2 DIVERGENCE]', { event: divergenceEvent });
            }
          }
        }

        transactionsToInsert.push({
          statementId: statement.id,
          // S19(f) — denormalized tenant key (defense in depth). The statement
          // already carries it, but keeping it on the row lets hot queries
          // filter by tenant without traversing statement → account.
          companyId,
          date: txn.date,
          description: txn.description,
          amount: txn.amount,
          reference: txn.reference || null,
          isReconciled: false,
          glAccountId: glAccountId || null,
          matchedRuleId: matchedRuleId || null,
          importHash: uniqueHashes[idx], // SHA-256 para idempotencia
        });
      }

      // Nothing importable (every row was quarantined): keep the fail-closed
      // contract — refuse the whole statement instead of persisting an empty
      // one, exactly as before per-row quarantine existed.
      if (transactionsToInsert.length === 0) {
        throw new AppError(
          500,
          `KE_ERROR: Knowledge Engine failed for every transaction in "${fileName}". Import rolled back.`,
          'KE_ERROR',
        );
      }

      // A quarantined row was never persisted, so it must not inflate the
      // statement totals either (in-file duplicates are already excluded from
      // the totals computed above). Only rows that actually reach the DB are
      // allowed to move the statement's money columns.
      if (rejectedRows.some((row) => row.reason === 'ke_error')) {
        const persistedCredits = transactionsToInsert
          .filter((t) => Number(t.amount) > 0)
          .reduce((sum, t) => sum.add(new Prisma.Decimal(Number(t.amount))), new Prisma.Decimal(0))
          .toNumber();
        const persistedDebits = transactionsToInsert
          .filter((t) => Number(t.amount) < 0)
          .reduce(
            (sum, t) => sum.add(new Prisma.Decimal(Number(t.amount)).abs()),
            new Prisma.Decimal(0),
          )
          .toNumber();
        await tx.bankStatement.update({
          where: { id: statement.id },
          data: {
            totalCredits: persistedCredits,
            totalDebits: persistedDebits,
            // A source-reported closing balance still wins (S20.4).
            ...(balanceInfo?.closingBalance === undefined && {
              closingBalance: openingBalance + persistedCredits - persistedDebits,
            }),
          },
        });
      }

      await tx.bankTransaction.createMany({
        data: transactionsToInsert,
      });

      // Level 1 + Level 2: Persist authority conflicts linked to real persisted
      // BankTransaction IDs before acquiring Level 3/4 locks.
      let persistedConflicts: ImportAuthorityConflictSummary[] = [];
      let conflictAuditRecords: Array<{
        approvalId: string;
        payload: AuthorityConflictPayload;
        userId: string;
        entityId: string;
      }> = [];
      if (authorityConflictByHash.size > 0) {
        const conflictTxns = await tx.bankTransaction.findMany({
          where: {
            statementId: statement.id,
            importHash: { in: [...authorityConflictByHash.keys()] },
          },
          select: { id: true, importHash: true },
        });
        const conflictInputs: CreateAuthorityConflictInput[] = [];
        for (const conflictTx of conflictTxns) {
          const hash = conflictTx.importHash;
          if (!hash) continue;
          const draft = authorityConflictByHash.get(hash);
          if (!draft) continue;
          conflictInputs.push({
            companyId,
            userId: userId ?? 'system',
            knowledgeId: draft.knowledgeCandidate.entityId,
            transactionId: conflictTx.id,
            importHash: hash,
            statementId: statement.id,
            bankAccountId,
            conflictReason: draft.conflictReason,
            ruleCandidate: draft.ruleCandidate,
            knowledgeCandidate: draft.knowledgeCandidate,
          });
        }
        const batchResult = await createAuthorityConflictsBatchIfEligible(
          tx as unknown as Prisma.TransactionClient,
          companyId,
          conflictInputs,
        );
        conflictAuditRecords = batchResult.createdConflicts;
        persistedConflicts = batchResult.createdConflicts.map((c) => ({
          approvalId: c.approvalId,
          transactionId: c.payload.transactionId,
          importHash: c.payload.importHash,
          conflictReason: c.payload.conflictReason,
          ruleCandidate: c.payload.ruleCandidate,
          knowledgeCandidate: c.payload.knowledgeCandidate,
        }));
      }

      // Wave 6 / S8 — collect the rule-classified rows for the post-commit
      // RuleExecutionAudit write. Rows with no matched rule are NOT audited.
      if (ruleById.size > 0) {
        const ruleMatchedTxns = await tx.bankTransaction.findMany({
          where: { statementId: statement.id, matchedRuleId: { not: null } },
          select: { id: true, matchedRuleId: true },
        });
        for (const ruleMatchedTx of ruleMatchedTxns) {
          const rule = ruleById.get(ruleMatchedTx.matchedRuleId!);
          if (!rule) continue;
          ruleAuditPayloads.push({
            transactionId: ruleMatchedTx.id,
            ruleId: rule.id,
            matchedConditions: ruleConditionsSnapshot(rule),
          });
        }
      }

      // Level 3: Create journal entries for transactions with auto-assigned GL accounts
      const createdTxs = await tx.bankTransaction.findMany({
        where: { statementId: statement.id, glAccountId: { not: null }, journalEntryId: null },
        select: { id: true, date: true, amount: true, description: true, glAccountId: true },
      });
      const affectedGlAccountIds = new Set<string>();
      for (const bt of createdTxs) {
        // A transaction falling in a locked/closed fiscal period must not be
        // posted. Abort the whole import (the $transaction rolls back).
        await assertActiveFiscalPeriod(companyId, bt.date, tx as any);

        await JournalEntryService.createFromBankTransaction(tx as any, {
          bankTxId: bt.id,
          bankTxDate: bt.date,
          bankTxAmount: Number(bt.amount),
          bankTxDescription: bt.description,
          bankGlAccountId,
          counterpartyGlAccountId: bt.glAccountId!,
          companyId,
          skipRecalculate: true,
        });
        affectedGlAccountIds.add(bankGlAccountId);
        affectedGlAccountIds.add(bt.glAccountId!);
      }
      for (const glAccountId of affectedGlAccountIds) {
        await JournalEntryService.recalculateBalance(tx as any, glAccountId);
      }

      // Level 4: Chained AuditLog writes at the tail of tx (strict lock order Level 1 → 2 → 3 → 4)
      if (finalDecisionByHash.size > 0) {
        const traceTxns = await tx.bankTransaction.findMany({
          where: {
            statementId: statement.id,
            importHash: { in: [...finalDecisionByHash.keys()] },
            glAccountId: { not: null },
          },
          select: { id: true, importHash: true },
        });
        for (const traceTx of traceTxns) {
          const decision = finalDecisionByHash.get(traceTx.importHash ?? '');
          if (!decision) continue;
          await recordFinalDecisionTrace(
            {
              companyId,
              transactionId: traceTx.id,
              source: decision.source,
              userId,
              matchedRuleId: decision.matchedRuleId,
            },
            tx as unknown as Prisma.TransactionClient,
          );
        }
      }

      if (legacyDivergenceByHash.size > 0) {
        const divTxns = await tx.bankTransaction.findMany({
          where: {
            statementId: statement.id,
            importHash: { in: [...legacyDivergenceByHash.keys()] },
          },
          select: { id: true, importHash: true },
        });
        for (const divTx of divTxns) {
          const div = legacyDivergenceByHash.get(divTx.importHash ?? '');
          if (!div) continue;
          await createAuditLogWithRetry(
            {
              companyId,
              userId: userId ?? null,
              action: IMPORT_RULE_OVER_LEGACY_KE_DIVERGENCE_ACTION,
              entity: 'BankTransaction',
              entityId: divTx.id,
              details: JSON.stringify(div),
            },
            tx as unknown as Prisma.TransactionClient,
          );
        }
      }

      for (const cAudit of conflictAuditRecords) {
        await createAuditLogWithRetry(
          {
            companyId,
            userId: cAudit.userId,
            action: IMPORT_AUTHORITY_CONFLICT_AUDIT_ACTION,
            entity: 'BankTransaction',
            entityId: cAudit.entityId,
            details: JSON.stringify({ approvalId: cAudit.approvalId, ...cAudit.payload }),
          },
          tx as unknown as Prisma.TransactionClient,
        );
      }

      await ImportService.recalculateBalances(tx as any, bankAccountId);

      return {
        statementId: statement.id,
        autoCategorizedCount,
        insertedCount: transactionsToInsert.length,
        authorityConflicts: persistedConflicts,
        conflicts: ruleConflicts,
      };
    });

    // ─── Wave 6 / S8 — RuleExecutionAudit on the productive path ─────
    // Committed already: the writes below are fire-and-forget and can only
    // ever be lost (logged), never fail the import.
    persistImportRuleExecutionAudits(companyId, ruleAuditPayloads);

    // ─── Persistir resumen shadow post-commit ──────────────────────
    if (shadowSummary) {
      await persistShadowSummaryBestEffort({
        companyId,
        userId,
        statementId: result.statementId,
        summary: shadowSummary,
      });
    }

    // ─── S7-09: Operational Policy Observation (best-effort, inline) ───
    let policyObservation: PolicyObservationResponse | undefined;

    if (isOperationalPolicyImportObservationEnabled() && shadowSummary) {
      try {
        const provider = new ShadowMetricsReader(
          new PrismaAuditLogRepository(db),
        );
        const metricsWindow = buildObservationWindow(
          new Date(),
          IMPORT_OBSERVATION_CONFIG.windowDays,
        );

        const metricsQuery: ShadowMetricsQuery = {
          ...IMPORT_OBSERVATION_CONFIG.metricsQueryTemplate,
          companyId,
          from: metricsWindow.from,
          to: metricsWindow.to,
        };

        const decision = await evaluateOperationalPolicy(
          { context: 'IMPORT' as const, metricsQuery },
          IMPORT_OBSERVATION_CONFIG.criteria,
          provider,
          IMPORT_OBSERVATION_CONFIG.profile,
        );

        policyObservation = { status: 'AVAILABLE', decision };

        await persistImportPolicyObservation({
          companyId,
          entityId: result.statementId,
          decision,
          metricsWindow,
        });
      } catch (error) {
        policyObservation = {
          status: 'UNAVAILABLE',
          errorCode: classifyImportPolicyObservationError(error),
        };
      }
    }

    return {
      statementId: result.statementId,
      transactionCount: result.insertedCount,
      autoCategorizedCount: result.autoCategorizedCount,
      duplicatesSkipped,
      ...(rejectedRows.length > 0 && { rejectedRows }),
      ...(result.authorityConflicts.length > 0 && {
        authorityConflicts: result.authorityConflicts,
      }),
      ...(result.conflicts.length > 0 && { conflicts: result.conflicts }),
      ...(policyObservation !== undefined && { policyObservation }),
    };
  }

  /**
   * S2 — one import file = one transaction.
   *
   * The file commits or rolls back as a unit (that is what makes a multi-file
   * batch per-file atomic), and the statement budget is applied with SET LOCAL
   * to THIS transaction only, so a long import can never leak a session-wide
   * statement timeout onto the pooled connection.
   *
   * With IMPORT_STATEMENT_TIMEOUT_MS unset, nothing changes: no SET LOCAL and
   * no transaction options are passed.
   */
  private static async inImportTransaction<T>(
    work: (tx: ImportTransactionClient) => Promise<T>,
  ): Promise<T> {
    const statementTimeoutMs = resolveImportStatementTimeoutMs();

    if (statementTimeoutMs === null) {
      try {
        return await db.$transaction(work);
      } catch (error) {
        throw toImportTransactionError(error);
      }
    }

    const withBudget = async (tx: ImportTransactionClient): Promise<T> => {
      // Integer-validated above, so this cannot carry SQL from the environment.
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${statementTimeoutMs}`);
      return work(tx);
    };

    try {
      return await db.$transaction(withBudget, {
        // The configured value is the per-statement budget. Prisma's interactive
        // transaction budget must never be tightened below its own default (5s),
        // and a value above it lifts the budget too — otherwise a large file is
        // still killed at 5s and rolled back in full.
        timeout: Math.max(statementTimeoutMs, PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS),
      });
    } catch (error) {
      throw toImportTransactionError(error);
    }
  }

  private static extractBankNameFromFilename(fileName: string): string {
    const base = fileName.replace(/\.[^.]+$/, '');
    const parts = base.split(/[-_\s]+/).filter(Boolean);

    const bankKeywords = [
      'chase',
      'bank',
      'wells',
      'fargo',
      'citi',
      'america',
      'bofa',
      'hsbc',
      'paypal',
      'venmo',
      'cashapp',
    ];

    const matchingParts = parts.filter((p) =>
      bankKeywords.some((kw) => p.toLowerCase().includes(kw)),
    );

    if (matchingParts.length > 0) {
      return matchingParts
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1).toLowerCase())
        .join(' ');
    }

    if (parts.length > 0 && parts[0]!.length > 2) {
      return parts[0]!.charAt(0).toUpperCase() + parts[0]!.slice(1).toLowerCase();
    }

    return 'Cuenta Bancaria Importada';
  }

  public static async recalculateBalances(tx: Prisma.TransactionClient, bankAccountId: string) {
    const statements = await tx.bankStatement.findMany({
      where: { bankAccountId },
      orderBy: [{ startDate: 'asc' }, { endDate: 'asc' }],
    });

    if (statements.length === 0) return;

    const oldest = statements[0];
    const newest = statements[statements.length - 1];

    await tx.bankAccount.update({
      where: { id: bankAccountId },
      data: {
        initialBalance: oldest!.openingBalance,
        balance: newest!.closingBalance,
      },
    });
  }

}

// ─── S2 Helpers — import statement budget ───────────────────

/** Prisma's own default interactive-transaction budget (5s). */
const PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS = 5_000;

/** The transaction client `db.$transaction(async (tx) => …)` hands to a callback. */
type ImportTransactionClient = Parameters<Parameters<typeof db.$transaction>[0]>[0];

/**
 * S2 — statement budget (ms) for the import transaction.
 *
 * Unset or invalid → `null`, meaning "apply nothing" and keep the historical
 * behavior. When set, `inImportTransaction` applies it with SET LOCAL inside
 * the import transaction only.
 */
function resolveImportStatementTimeoutMs(): number | null {
  const raw = process.env.IMPORT_STATEMENT_TIMEOUT_MS;
  if (!raw) return null;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * Postgres cancels a statement that exceeds `statement_timeout` (57014) and
 * Prisma reports an expired interactive transaction (P2028) for the same cause.
 * Both must reach the caller as an actionable Spanish message instead of a raw
 * driver/ORM dump.
 */
function isImportTimeoutError(error: unknown): boolean {
  const meta = (error as { meta?: { code?: unknown } } | null)?.meta;
  if (meta?.code === '57014') return true;
  const message = error instanceof Error ? error.message : String(error);
  return /statement timeout|expired transaction|transaction.*timed out|timed out|Transaction already closed/i.test(
    message,
  );
}

/**
 * Only timeout-shaped failures are translated; every other error is returned
 * untouched so the existing contracts (CONFLICT, KE_ERROR, fiscal period guard,
 * BANK_CREATION_REQUIRED, ImportAiError) keep their exact behavior.
 */
function toImportTransactionError(error: unknown): unknown {
  if (error instanceof AppError) return error;
  if (!isImportTimeoutError(error)) return error;
  return new AppError(
    503,
    'La importación excedió el tiempo máximo permitido para procesar el archivo y no se guardó ningún dato. Divida el extracto en archivos más pequeños o aumente IMPORT_STATEMENT_TIMEOUT_MS e intente nuevamente.',
    'IMPORT_TIMEOUT',
  );
}

// ─── S7-09 Helpers ──────────────────────────────────────────

function buildObservationWindow(
  now: Date,
  windowDays: number,
): { from: Date; to: Date } {
  const from = new Date(now);
  from.setDate(from.getDate() - windowDays);
  from.setUTCHours(0, 0, 0, 0);

  const to = new Date(now);
  to.setUTCHours(23, 59, 59, 999);

  return { from, to };
}

function classifyImportPolicyObservationError(error: unknown): string {
  if (error instanceof ValidationError) {
    return 'POLICY_VALIDATION_ERROR';
  }
  if (error instanceof AppError) {
    return 'POLICY_PROVIDER_ERROR';
  }
  return 'POLICY_INTERNAL_ERROR';
}

async function persistImportPolicyObservation(params: {
  companyId: string;
  entityId: string;
  decision: OperationalPolicyDecision;
  metricsWindow: { from: Date; to: Date };
}): Promise<void> {
  const { companyId, entityId, decision, metricsWindow } = params;
  const payload = {
    policySchemaVersion: 1,
    context: 'IMPORT',
    profileId: decision.profileId,
    profileVersion: decision.profileVersion,
    action: decision.action,
    reasonCode: decision.reasons.reasonCode,
    readinessStatus: decision.readiness.status,
    metricsWindow: {
      from: metricsWindow.from.toISOString(),
      to: metricsWindow.to.toISOString(),
      source: 'IMPORT',
      trustPolicy: IMPORT_OBSERVATION_CONFIG.metricsQueryTemplate.trustPolicy,
    },
  };

  try {
    await db.auditLog.create({
      data: {
        companyId,
        action: 'OPERATIONAL_POLICY_OBSERVATION',
        entity: 'BankStatement',
        entityId,
        details: JSON.stringify(payload),
      },
    });
  } catch {
    // Best-effort: failure does NOT degrade AVAILABLE (I8)
  }
}
