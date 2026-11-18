import { inspectRuleAccountScope, withScopedBankAccount, ScopedRuleWriteError } from './scoped-bank-rule-write';
import { matchReviewedRuleCandidate, type MatchResult } from './apply-all-engine';
import { db } from '@/lib/db';
import { type RuleRecord } from '@/lib/services/rule-precedence-import-resolver';
import { executeSingleRuleClassificationApply, type SingleRuleApplyInput } from './single-rule-apply.service';

export interface ReviewedActivationResult {
  rule: {
    id: string;
    name: string;
    isActive: boolean;
    conditions: unknown;
    glAccountId: string | null;
    debitGlAccountId: string | null;
    creditGlAccountId: string | null;
    transactionDirection: string | null;
  };
  matchedPreviewCount: number;
}

export interface ReviewedApplyPreviewResult {
  totalCount: number;
  totalAmount: number;
  matchedRules: Array<{ id: string; name: string; priority: number | null; txIds: string[] }>;
  remaining: number;
}

export async function activateReviewedRule(
  companyId: string,
  ruleId: string,
  userId: string,
): Promise<ReviewedActivationResult> {
  const existing = await db.bankRule.findFirst({ where: { id: ruleId, companyId } });
  if (!existing) throw new ScopedRuleWriteError('Rule not found', 404);

  const scope = inspectRuleAccountScope(existing.conditions);
  if (scope.error || !scope.bankAccountId) {
    throw new ScopedRuleWriteError('This rule is not account-scoped; review activation requires the reviewed flow', 400);
  }
  if (existing.isActive) {
    throw new ScopedRuleWriteError('Rule is already active', 409);
  }

  const updated = await withScopedBankAccount(companyId, scope.bankAccountId, async (tx) => {
    const fresh = await tx.bankRule.findFirst({ where: { id: ruleId, companyId } });
    if (!fresh) throw new ScopedRuleWriteError('Rule not found during scoped activation', 404);

    const freshScope = inspectRuleAccountScope(fresh.conditions);
    if (
      freshScope.error ||
      !freshScope.bankAccountId ||
      freshScope.bankAccountId !== scope.bankAccountId
    ) {
      throw new ScopedRuleWriteError('Scope changed since preview; activation blocked', 409);
    }

    return tx.bankRule.update({
      where: { id: ruleId },
      data: { isActive: true },
    });
  });

  const candidate = toCandidate(updated);
  const { match } = await matchReviewedRuleCandidate(db, companyId, candidate);

  return {
    rule: formatRule(updated),
    matchedPreviewCount: match.totalCount,
  };
}

export async function reviewedApplyPreview(companyId: string, ruleId: string): Promise<ReviewedApplyPreviewResult> {
  const existing = await db.bankRule.findFirst({ where: { id: ruleId, companyId } });
  if (!existing) throw new ScopedRuleWriteError('Rule not found', 404);

  const candidate = toCandidate(existing);
  const { match } = await matchReviewedRuleCandidate(db, companyId, candidate);

  return formatMatchResult(match, existing.id, existing.name, existing.priority);
}

export async function applyReviewedRule(
  companyId: string,
  ruleId: string,
  userId: string,
): Promise<{ appliedCount: number }> {
  const existing = await db.bankRule.findFirst({ where: { id: ruleId, companyId } });
  if (!existing) throw new ScopedRuleWriteError('Rule not found', 404);
  if (!existing.isActive) throw new ScopedRuleWriteError('Rule must be active to apply', 409);

  const candidate = toCandidate(existing);
  const { match } = await matchReviewedRuleCandidate(db, companyId, candidate);

  const debitIds = match.transactions
    .filter((tx) => Number(tx.amount) < 0)
    .map((tx) => tx.id);
  const creditIds = match.transactions
    .filter((tx) => Number(tx.amount) >= 0)
    .map((tx) => tx.id);

  const applyInput: SingleRuleApplyInput = {
    companyId,
    userId,
    rule: {
      id: existing.id,
      name: existing.name,
      glAccountId: existing.glAccountId ?? null,
      debitGlAccountId: existing.debitGlAccountId ?? null,
      creditGlAccountId: existing.creditGlAccountId ?? null,
    },
    debitIds,
    creditIds,
  };

  const result = await db.$transaction(async (tx) => {
    return executeSingleRuleClassificationApply(tx, applyInput);
  });

  return { appliedCount: result.actualMatched };
}

function toCandidate(rule: {
  id: string;
  name: string;
  companyId: string;
  priority: number | null;
  conditions: unknown;
  conditionType: string | null;
  conditionValue: string | null;
  transactionDirection: string | null;
  glAccountId: string | null;
  debitGlAccountId: string | null;
  creditGlAccountId: string | null;
  isActive: boolean;
}): RuleRecord {
  return {
    id: rule.id,
    name: rule.name,
    companyId: rule.companyId,
    priority: rule.priority ?? 0,
    conditions: rule.conditions as any,
    conditionType: rule.conditionType ?? null,
    conditionValue: rule.conditionValue ?? null,
    transactionDirection: rule.transactionDirection ?? null,
    glAccountId: rule.glAccountId ?? null,
    debitGlAccountId: rule.debitGlAccountId ?? null,
    creditGlAccountId: rule.creditGlAccountId ?? null,
    isActive: rule.isActive,
  };
}

function formatMatchResult(
  match: MatchResult,
  ruleId: string,
  ruleName: string,
  rulePriority: number | null,
): ReviewedApplyPreviewResult {
  const txIds = match.transactions.map((tx) => tx.id);
  return {
    totalCount: match.totalCount,
    totalAmount: match.totalAmount,
    matchedRules: [
      {
        id: ruleId,
        name: ruleName,
        priority: rulePriority ?? null,
        txIds,
      },
    ],
    remaining: match.remaining ?? 0,
  };
}

function formatRule(rule: any) {
  return {
    id: rule.id,
    name: rule.name,
    isActive: rule.isActive,
    conditions: rule.conditions,
    glAccountId: rule.glAccountId ?? null,
    debitGlAccountId: rule.debitGlAccountId ?? null,
    creditGlAccountId: rule.creditGlAccountId ?? null,
    transactionDirection: rule.transactionDirection ?? null,
  };
}
