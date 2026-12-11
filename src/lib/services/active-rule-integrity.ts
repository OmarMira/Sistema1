import { db } from '@/lib/db';
import { validateDirectionProfile } from '@/lib/services/direction-validation';

export interface ActiveRuleAccountingState {
  companyId: string;
  transactionDirection?: string | null;
  glAccountId?: string | null;
  debitGlAccountId?: string | null;
  creditGlAccountId?: string | null;
}

type GlLookupClient = {
  glAccount?: {
    findMany: typeof db.glAccount.findMany;
  };
};

export type MovementDirection = 'debit' | 'credit';

/**
 * Derives movement direction from a signed transaction amount using the
 * import/accounting invariant (`amount < 0` => `'debit'`, `amount > 0` => `'credit'`).
 * Zero or non-finite amounts have unknown direction and return `undefined`.
 */
export function deriveMovementDirection(amount: number): MovementDirection | undefined {
  if (!Number.isFinite(amount) || amount === 0) return undefined;
  return amount < 0 ? 'debit' : 'credit';
}

/**
 * Single source of truth for resolving a BankRule's effective GL account ID
 * for a validated movement direction:
 * - If any bifurcated field (`debitGlAccountId` or `creditGlAccountId`) is set,
 *   the destination comes strictly from that direction's field (no legacy fallback).
 * - Otherwise falls back to legacy `glAccountId`.
 * - Unknown/invalid direction never infers a GL account (`null`).
 */
export function resolveEffectiveRuleGlAccountId(
  rule: Pick<ActiveRuleAccountingState, 'glAccountId' | 'debitGlAccountId' | 'creditGlAccountId'>,
  direction: MovementDirection | null | undefined,
): string | null {
  if (direction !== 'debit' && direction !== 'credit') {
    return null;
  }

  const hasBifurcated = Boolean(rule.debitGlAccountId || rule.creditGlAccountId);
  const legacyFallback = !hasBifurcated ? rule.glAccountId || null : null;

  if (direction === 'debit') {
    return rule.debitGlAccountId || legacyFallback;
  }
  return rule.creditGlAccountId || legacyFallback;
}

/**
 * Enforces accounting integrity for any BankRule that will persist as `isActive: true`.
 *
 * Guarantees that every direction the active rule can execute has an active,
 * company-owned GL account and passes `validateDirectionProfile` (Option A +
 * strict fail-closed profile resolution). Never invoked for inactive drafts or
 * rule deactivation.
 */
export async function validateActiveRuleAccountingIntegrity(
  state: ActiveRuleAccountingState,
  client?: GlLookupClient,
): Promise<void> {
  const direction = state.transactionDirection || 'any';
  if (direction !== 'debit' && direction !== 'credit' && direction !== 'any') {
    throw new Error(`Invalid transactionDirection for active rule: ${direction}`);
  }

  let effectiveDebit: string | null = null;
  let effectiveCredit: string | null = null;

  if (direction === 'debit') {
    effectiveDebit = resolveEffectiveRuleGlAccountId(state, 'debit');
    if (!effectiveDebit) {
      throw new Error('Active debit rule requires a valid debit GL account.');
    }
    effectiveCredit = state.creditGlAccountId || null;
  } else if (direction === 'credit') {
    effectiveCredit = resolveEffectiveRuleGlAccountId(state, 'credit');
    if (!effectiveCredit) {
      throw new Error('Active credit rule requires a valid credit GL account.');
    }
    effectiveDebit = state.debitGlAccountId || null;
  } else {
    effectiveDebit = resolveEffectiveRuleGlAccountId(state, 'debit');
    effectiveCredit = resolveEffectiveRuleGlAccountId(state, 'credit');
    if (!effectiveDebit) {
      throw new Error('Active "any" rule requires a valid debit GL account.');
    }
    if (!effectiveCredit) {
      throw new Error('Active "any" rule requires a valid credit GL account.');
    }
  }

  const uniqueIds = Array.from(
    new Set([effectiveDebit, effectiveCredit].filter((id): id is string => Boolean(id))),
  );

  const glClient = client?.glAccount ?? db.glAccount;
  const activeAccounts = await glClient.findMany({
    where: { id: { in: uniqueIds }, companyId: state.companyId, isActive: true },
    select: { id: true },
  });
  const activeIdSet = new Set(activeAccounts.map((a) => a.id));
  for (const id of uniqueIds) {
    if (!activeIdSet.has(id)) {
      throw new Error(
        'Active rule references a GL account that is missing, inactive, or does not belong to this company.',
      );
    }
  }

  await validateDirectionProfile(state.companyId, effectiveDebit, effectiveCredit);
}
