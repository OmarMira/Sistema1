import type { Prisma } from '@prisma/client';
import {
  importAdapter,
  type ImportRuleResolution,
} from './rule-precedence-adapters';
import {
  getEngineMode,
  isRuleEngineV2Enabled,
  type EngineMode,
} from '@/lib/rule-engine/flag';
import { evaluateTransactionAgainstRules } from './rule-precedence-engine';
import { toRulePrecedenceRule } from './rule-precedence-shadow';
import { runRuleEngineV2, runRuleEngineV2Shadow } from '@/lib/services/rule-engine-adapter';
import type {
  ParsedTransaction,
  PrismaBankRule,
} from '@/lib/services/rule-engine-adapter';
import {
  findMatchingRule,
  inspectMatchingRule,
  type Transaction,
  type MatchingRule,
} from './rule-matching-engine';
import { logger } from '@/lib/logger';
import { deriveMovementDirection } from './active-rule-integrity';

export type { ImportRuleResolution } from './rule-precedence-adapters';

export interface ResolveImportRuleParams {
  id: string;
  date: Date;
  description: string;
  amount: number;
  bankAccountId: string;
  reference?: string;
}

export interface RuleRecord {
  id: string;
  name: string;
  companyId: string;
  priority: number;
  conditions: Prisma.JsonValue;
  conditionType: string | null;
  conditionValue: string | null;
  transactionDirection: string | null;
  glAccountId: string | null;
  debitGlAccountId: string | null;
  creditGlAccountId: string | null;
  isActive: boolean;
}

async function resolveWithAdapter(
  txData: ResolveImportRuleParams,
  rules: RuleRecord[],
): Promise<ImportRuleResolution> {
  const canonicalRules = rules.map((r) => toRulePrecedenceRule(r));
  const match = await evaluateTransactionAgainstRules(
    {
      id: txData.id,
      date: txData.date,
      description: txData.description,
      amount: txData.amount,
      bankAccountId: txData.bankAccountId,
    },
    canonicalRules,
  );
  return importAdapter(match, canonicalRules, deriveMovementDirection(txData.amount));
}

async function resolveWithV2(
  txData: ResolveImportRuleParams,
  rules: RuleRecord[],
  companyId: string,
): Promise<ImportRuleResolution> {
  const v2txn: ParsedTransaction = {
    id: txData.id,
    date: txData.date,
    description: txData.description,
    amount: txData.amount,
    bankAccountId: txData.bankAccountId,
    reference: txData.reference,
  };
  const result = await runRuleEngineV2(
    v2txn,
    rules as PrismaBankRule[],
    { status: 'not_run' },
    companyId,
  );

  if (result.outcome === 'matched') {
    return {
      matchedRuleId: result.matchedRuleId,
      glAccountId: result.classification.glAccountId,
      deterministicResult: result.deterministicResult,
    };
  }

  if (result.outcome === 'pending' && result.errorCode) {
    logger.warn('Rule Engine v2 import evaluation failed', {
      errorCode: result.errorCode,
      companyId,
      bankAccountId: txData.bankAccountId,
      transactionId: txData.id,
    });
  }

  return {
    matchedRuleId: null,
    glAccountId: null,
    deterministicResult: result.deterministicResult,
    ...(result.outcome === 'pending' && result.aiProposal
      ? { aiProposal: result.aiProposal }
      : {}),
  };
}

async function resolveWithLegacy(
  txData: ResolveImportRuleParams,
  rules: RuleRecord[],
  companyId: string,
): Promise<ImportRuleResolution> {
  const result = await findMatchingRule(
    { description: txData.description, amount: txData.amount, bankAccountId: txData.bankAccountId } as Transaction,
    rules as unknown as MatchingRule[],
    companyId,
  );
  return {
    matchedRuleId: result.matchedRuleId,
    glAccountId: result.glAccountId,
  };
}

export async function resolveImportRule(
  txData: ResolveImportRuleParams,
  bankRules: RuleRecord[],
  companyId: string,
): Promise<ImportRuleResolution> {
  switch (getEngineMode()) {
    case 'precedence':
      return resolveWithAdapter(txData, bankRules);
    case 'v2':
      return resolveWithV2(txData, bankRules, companyId);
    case 'legacy':
      return resolveWithLegacy(txData, bankRules, companyId);
  }
}

export type ActiveRuleConsultationStatus =
  | 'matched'
  | 'no_match'
  | 'ambiguous'
  | 'invalid'
  | 'unavailable';

export type ActiveRuleConsultationReason =
  | 'matched'
  | 'no_match'
  | 'ambiguous'
  | 'missing_effective_gl'
  | 'invalid_direction'
  | 'engine_disabled'
  | 'engine_error';

export interface ActiveRuleConsultation {
  engineMode: EngineMode;
  status: ActiveRuleConsultationStatus;
  matchedRuleId: string | null;
  glAccountId: string | null;
  evidence: {
    candidateRuleIds: string[];
    reason: ActiveRuleConsultationReason;
    errorCode?: string;
  };
}

/**
 * Pure informational consultation of which active BankRule would win for a movement
 * and what effective V1/V2 GL account it resolves, without emitting execution audits,
 * AI fallback calls, pending approvals, rule learning, or ledger writes.
 */
export async function consultActiveImportRule(
  txData: ResolveImportRuleParams,
  bankRules: RuleRecord[],
  companyId: string,
): Promise<ActiveRuleConsultation> {
  const engineMode = getEngineMode();

  if (engineMode === 'v2' && !isRuleEngineV2Enabled()) {
    return {
      engineMode,
      status: 'unavailable',
      matchedRuleId: null,
      glAccountId: null,
      evidence: {
        candidateRuleIds: [],
        reason: 'engine_disabled',
      },
    };
  }

  const direction = deriveMovementDirection(txData.amount);
  if (!direction) {
    return {
      engineMode,
      status: 'invalid',
      matchedRuleId: null,
      glAccountId: null,
      evidence: {
        candidateRuleIds: [],
        reason: 'invalid_direction',
      },
    };
  }

  const activeRules = bankRules.filter((rule) => rule.isActive && rule.companyId === companyId);

  switch (engineMode) {
    case 'precedence': {
      const canonicalRules = activeRules.map((rule) => toRulePrecedenceRule(rule));
      const match = evaluateTransactionAgainstRules(
        {
          id: txData.id,
          date: txData.date,
          description: txData.description,
          amount: txData.amount,
          bankAccountId: txData.bankAccountId,
          companyId,
        },
        canonicalRules,
      );
      const candidateRuleIds = match.candidates.map((candidate) => candidate.ruleId);

      if (match.reason === 'NO_MATCH') {
        return {
          engineMode,
          status: 'no_match',
          matchedRuleId: null,
          glAccountId: null,
          evidence: {
            candidateRuleIds,
            reason: 'no_match',
          },
        };
      }

      if (match.reason === 'AMBIGUOUS') {
        return {
          engineMode,
          status: 'ambiguous',
          matchedRuleId: null,
          glAccountId: null,
          evidence: {
            candidateRuleIds,
            reason: 'ambiguous',
          },
        };
      }

      const resolved = importAdapter(match, canonicalRules, direction);
      if (resolved.matchedRuleId && resolved.glAccountId) {
        return {
          engineMode,
          status: 'matched',
          matchedRuleId: resolved.matchedRuleId,
          glAccountId: resolved.glAccountId,
          evidence: {
            candidateRuleIds,
            reason: 'matched',
          },
        };
      }

      return {
        engineMode,
        status: 'invalid',
        matchedRuleId: null,
        glAccountId: null,
        evidence: {
          candidateRuleIds,
          reason: 'missing_effective_gl',
        },
      };
    }

    case 'v2': {
      const v2txn: ParsedTransaction = {
        id: txData.id,
        date: txData.date,
        description: txData.description,
        amount: txData.amount,
        bankAccountId: txData.bankAccountId,
        reference: txData.reference,
      };
      const result = runRuleEngineV2Shadow(
        v2txn,
        activeRules as PrismaBankRule[],
        { status: 'not_run' },
        companyId,
      );

      if (result.outcome === 'matched') {
        if (result.matchedRuleId && result.classification?.glAccountId) {
          return {
            engineMode,
            status: 'matched',
            matchedRuleId: result.matchedRuleId,
            glAccountId: result.classification.glAccountId,
            evidence: {
              candidateRuleIds: [result.matchedRuleId],
              reason: 'matched',
            },
          };
        }

        return {
          engineMode,
          status: 'invalid',
          matchedRuleId: null,
          glAccountId: null,
          evidence: {
            candidateRuleIds: [],
            reason: 'missing_effective_gl',
          },
        };
      }

      if (result.outcome === 'pending' && result.errorCode) {
        return {
          engineMode,
          status: 'unavailable',
          matchedRuleId: null,
          glAccountId: null,
          evidence: {
            candidateRuleIds: [],
            reason: 'engine_error',
            errorCode: result.errorCode,
          },
        };
      }

      if (result.deterministicResult === 'winner') {
        return {
          engineMode,
          status: 'invalid',
          matchedRuleId: null,
          glAccountId: null,
          evidence: {
            candidateRuleIds: [],
            reason: 'missing_effective_gl',
          },
        };
      }

      if (result.deterministicResult === 'ambiguous') {
        return {
          engineMode,
          status: 'ambiguous',
          matchedRuleId: null,
          glAccountId: null,
          evidence: {
            candidateRuleIds: [],
            reason: 'ambiguous',
          },
        };
      }

      return {
        engineMode,
        status: 'no_match',
        matchedRuleId: null,
        glAccountId: null,
        evidence: {
          candidateRuleIds: [],
          reason: 'no_match',
        },
      };
    }

    case 'legacy': {
      const inspection = await inspectMatchingRule(
        {
          description: txData.description,
          amount: txData.amount,
          bankAccountId: txData.bankAccountId,
        } as Transaction,
        activeRules as unknown as MatchingRule[],
        companyId,
      );

      return {
        engineMode,
        status: inspection.status,
        matchedRuleId: inspection.matchedRuleId,
        glAccountId: inspection.glAccountId,
        evidence: {
          candidateRuleIds: inspection.candidateRuleIds,
          reason: inspection.reason,
        },
      };
    }
  }
}
