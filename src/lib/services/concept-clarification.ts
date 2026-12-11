import type { GuidanceAccount } from '@/lib/services/entity-account-guidance';

// Concept-specific treatment, pure and offline. S8/S9 (odd/tasks/precision-contable.md):
// - a concept is an interpretation aid; the entity never determines the account alone;
// - when capital and interest coexist without a breakdown, ask — never invent an allocation;
// - proposed accounts must resolve against the company's ACTIVE Plan de Cuentas,
//   never against universal codes or fixed name associations (ROLE_ACCOUNT_MAP stays
//   untouched legacy until a dedicated deprecation task);
// - no accuracy percentage is ever claimed here (S9: not measured).

export type ConceptId = 'loan-principal' | 'loan-interest';

export interface ConceptDetection {
  concepts: ConceptId[];
  hasLoanContext: boolean;
}

export interface BreakdownClarification {
  needs: boolean;
  question: string | null;
}

export interface ActivePlanSelection {
  accepted: GuidanceAccount[];
  rejected: string[];
}

export interface ConceptTreatment {
  concepts: ConceptId[];
  needsBreakdownClarification: boolean;
  question: string | null;
  acceptedAccountCodes: string[];
  rejectedAccountCodes: string[];
}

const PRINCIPAL_SIGNAL = /\b(capital|principal|amortizaci[oó]n\w*|amorti[zs]ar|amorti[zs]ation)\b/i;
const INTEREST_SIGNAL = /(inter[eé]s\w*|interest)\b/i;
const LOAN_CONTEXT = /\b(pr[eé]stamo\w*|loan\w*)\b/i;

export function detectConcepts(samples: string[]): ConceptDetection {
  const text = samples.join(' ');
  const concepts: ConceptId[] = [];
  if (PRINCIPAL_SIGNAL.test(text)) concepts.push('loan-principal');
  if (INTEREST_SIGNAL.test(text)) concepts.push('loan-interest');
  return { concepts, hasLoanContext: LOAN_CONTEXT.test(text) };
}

export function needsBreakdownClarification(
  samples: string[],
  locale: 'es' | 'en',
): BreakdownClarification {
  const { concepts } = detectConcepts(samples);
  const hasPrincipal = concepts.includes('loan-principal');
  const hasInterest = concepts.includes('loan-interest');

  if (hasPrincipal && hasInterest) {
    return {
      needs: true,
      question: locale === 'es'
        ? 'Este pago parece incluir capital e intereses. ¿Cuál es el desglose?'
        : 'This payment seems to include principal and interest. What is the breakdown?',
    };
  }
  if (concepts.length === 0) {
    return {
      needs: true,
      question: locale === 'es'
        ? '¿Qué representa este movimiento? Aclará el concepto antes de sugerir una cuenta.'
        : 'What does this movement represent? Clarify the concept before suggesting an account.',
    };
  }
  return { needs: false, question: null };
}

export function selectActivePlanAccounts(
  proposedCodes: unknown[],
  activeAccounts: GuidanceAccount[],
): ActivePlanSelection {
  const byCode = new Map(activeAccounts.map((account) => [account.code, account]));
  const accepted: GuidanceAccount[] = [];
  const rejected: string[] = [];
  for (const raw of proposedCodes) {
    const code = String(raw).trim();
    const match = code ? byCode.get(code) : undefined;
    if (match) {
      if (!accepted.includes(match)) accepted.push(match);
    } else {
      rejected.push(code);
    }
  }
  return { accepted, rejected };
}

export function resolveConceptTreatment(input: {
  samples: string[];
  proposedAccountCodes?: unknown[];
  activeAccounts: GuidanceAccount[];
  locale: 'es' | 'en';
}): ConceptTreatment {
  const { concepts } = detectConcepts(input.samples);
  const breakdown = needsBreakdownClarification(input.samples, input.locale);
  const selection = selectActivePlanAccounts(input.proposedAccountCodes ?? [], input.activeAccounts);
  return {
    concepts,
    needsBreakdownClarification: breakdown.needs,
    question: breakdown.question,
    acceptedAccountCodes: selection.accepted.map((account) => account.code),
    rejectedAccountCodes: selection.rejected,
  };
}
