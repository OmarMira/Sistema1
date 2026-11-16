import { detectConcepts, needsBreakdownClarification } from '@/lib/services/concept-clarification';

/** A loan payment with unspecified composition, or explicit mixed concepts. */
export function requiresMovementBreakdown(description: string): boolean {
  const detection = detectConcepts([description]);
  return (detection.hasLoanContext || detection.concepts.length === 2)
    && needsBreakdownClarification([description], 'en').needs;
}

export function isUnclassifiedMovement(transaction: {
  isReconciled?: boolean; isIgnored?: boolean; glAccountId?: string | null;
  matchedRuleId?: string | null; journalEntryId?: string | null;
}): boolean {
  return !transaction.isReconciled && !transaction.isIgnored && !transaction.glAccountId
    && !transaction.matchedRuleId && !transaction.journalEntryId;
}
