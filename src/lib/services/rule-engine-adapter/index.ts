import { evaluateRules, evaluateRulesPure, evaluateRulesWithAiFallback } from '@/lib/rule-engine'
import type { RuleInput, BankRule, RuleEngineExecution, EntityResolution, RuleCondition } from '@/lib/rule-engine/types'
import type { AiFallbackProposal } from '@/lib/rule-engine/ai-bridge'
import { hasBankAccountScope } from '@/lib/rule-engine/bank-account-scope'
import { normalize, NormalizationError } from './conditions-normalizer'
import {
  deriveMovementDirection,
  resolveEffectiveRuleGlAccountId,
  type MovementDirection,
} from '../active-rule-integrity'
import type { MatchResult, ParsedTransaction, PrismaBankRule, AiProposalData } from './types'

export function buildEngineRule(rule: PrismaBankRule, txDirection?: MovementDirection): BankRule {
  let conditions: RuleCondition[];
  try {
    conditions = normalize(rule.conditions);
  } catch (error) {
    if (hasBankAccountScope(rule.conditions)) throw error // Never discard a source-account guard.
    // Decision #2 - legacy-column fallback: when \conditions\ is not usable,
    // normalize conditionType/conditionValue to the canonical model.
    if (rule.conditionType && rule.conditionValue != null) {
      const field =
        rule.conditionType === 'amount_greater' || rule.conditionType === 'amount_less'
          ? 'amount'
          : 'description';
      conditions = normalize([{ field, operator: rule.conditionType, value: rule.conditionValue }]);
    } else {
      // Fail closed: never mis-evaluate a rule with no usable representation.
      throw new NormalizationError('No usable conditions or legacy columns');
    }
  }
  const direction = rule.transactionDirection === 'debit' || rule.transactionDirection === 'credit'
    ? rule.transactionDirection
    : undefined

  return {
    id: rule.id,
    companyId: rule.companyId,
    priority: rule.priority,
    conditions,
    direction,
    action: {
      glAccountId: resolveEffectiveRuleGlAccountId(rule, txDirection) ?? undefined,
    },
    isActive: rule.isActive,
    lifecycleStatus: rule.isActive ? 'active' : 'archived',
  }
}

function mapDecisionToResult(
  execution: RuleEngineExecution,
  aiProposal?: AiFallbackProposal | null,
): MatchResult {
  const { decision } = execution.output

  if (!decision) {
    return { outcome: 'pending' }
  }

  if (decision.result === 'winner') {
    if (decision.classification?.glAccountId && decision.ruleId) {
      return {
        outcome: 'matched',
        classification: {
          glAccountId: decision.classification.glAccountId,
          entityId: decision.classification.entityId,
          category: decision.classification.category,
        },
        matchedRuleId: decision.ruleId,
        deterministicResult: 'winner',
      }
    }

    return {
      outcome: 'pending',
      classification: decision.classification,
      deterministicResult: 'winner',
    }
  }

  // NO_MATCH or AMBIGUOUS
  const proposalData: AiProposalData | undefined = aiProposal
    ? {
        role: aiProposal.role,
        glAccountCode: aiProposal.glAccountCode,
        glAccountId: aiProposal.glAccountId,
        conditions: aiProposal.conditions,
        suggestSubAccount: aiProposal.suggestSubAccount,
        subAccountName: aiProposal.subAccountName,
      }
    : undefined

  return {
    outcome: 'pending',
    classification: decision.classification,
    deterministicResult: decision.result,
    ...(proposalData ? { aiProposal: proposalData } : {}),
  }
}

export interface RunRuleEngineV2Options {
  persistAudit?: boolean;
}

function buildRuleInput(
  txn: ParsedTransaction,
  bankRules: PrismaBankRule[],
  entityResolution: EntityResolution,
  companyId: string,
): RuleInput {
  const activeRules = bankRules.filter((r) => r.isActive)
  const txDirection = deriveMovementDirection(txn.amount)
  const engineRules: BankRule[] = activeRules.map((rule) => buildEngineRule(rule, txDirection))

  return {
    transaction: {
      id: txn.id,
      date: txn.date,
      description: txn.description,
      amount: txn.amount,
      bankAccountId: txn.bankAccountId,
      companyId,
    },
    context: {
      availableRules: engineRules,
      entityContexts: [],
      historicalMatches: [],
      entityResolution,
    },
  }
}

export async function runRuleEngineV2(
  txn: ParsedTransaction,
  bankRules: PrismaBankRule[],
  entityResolution: EntityResolution,
  companyId: string,
  opts?: RunRuleEngineV2Options,
): Promise<MatchResult> {
  try {
    const { execution, aiProposal } = await evaluateRulesWithAiFallback(
      buildRuleInput(txn, bankRules, entityResolution, companyId),
      opts,
    )
    return mapDecisionToResult(execution, aiProposal)
  } catch (error) {
    if (error instanceof NormalizationError) {
      return { outcome: 'pending', errorCode: 'conditions_normalization_failed' }
    }
    return { outcome: 'pending', errorCode: 'engine_execution_error' }
  }
}

export function runRuleEngineV2Shadow(
  txn: ParsedTransaction,
  bankRules: PrismaBankRule[],
  entityResolution: EntityResolution,
  companyId: string,
): MatchResult {
  try {
    const execution = evaluateRulesPure(buildRuleInput(txn, bankRules, entityResolution, companyId))
    return mapDecisionToResult(execution)
  } catch (error) {
    if (error instanceof NormalizationError) {
      return { outcome: 'pending', errorCode: 'conditions_normalization_failed' }
    }
    return { outcome: 'pending', errorCode: 'engine_execution_error' }
  }
}

export type { ParsedTransaction, PrismaBankRule, MatchResult } from './types'
