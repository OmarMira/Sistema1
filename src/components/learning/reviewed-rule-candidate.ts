import type { ReviewedRuleContext } from './ConversationalRuleBuilder';
import { transactionIntentSchema } from '@/lib/constants/transaction-intent';

type Condition = { field: string; operator: string; value: string };
const present = (s: unknown): s is string => typeof s === 'string' && !!s.trim();

// The bank rule stores the name role as an uppercase enum (prisma/schema.prisma).
// The reviewed context carries the ObservedNameRole union, so the value is
// translated here and an unrecognised role is dropped instead of sent.
export type PersistedObservedNameRole = 'PAYER' | 'PAYEE' | 'MENTIONED_ONLY' | 'MIXED' | 'UNKNOWN';
const PERSISTED_NAME_ROLES: Record<string, PersistedObservedNameRole> = {
  payer: 'PAYER', payee: 'PAYEE', mentioned_only: 'MENTIONED_ONLY', mixed: 'MIXED', unknown: 'UNKNOWN',
};

export function persistedObservedNameRole(value: unknown): PersistedObservedNameRole | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PERSISTED_NAME_ROLES, value)
    ? PERSISTED_NAME_ROLES[value] : null;
}

export function previewKey(companyId: string, context: ReviewedRuleContext, condition: Condition) {
  return JSON.stringify([companyId, context, condition]);
}

export function reviewedEvidence(companyId: string, { group }: ReviewedRuleContext, condition: Condition) {
  const { bankAccountId, members } = group;
  if (!present(companyId) || !present(bankAccountId) || group.complete !== true ||
      !Array.isArray(members) || !members.length || members.length !== group.occurrences ||
      condition.field !== 'description' || !['contains', 'equals'].includes(condition.operator) || !present(condition.value)) return null;
  if (!members.every((m): m is typeof m & { transactionId: string; amountCents: number } =>
    present(m?.transactionId) && present(m.description) && present(m.date) && Number.isFinite(Date.parse(m.date)) &&
    m.amountCents !== null && Number.isSafeInteger(m.amountCents) &&
    group.direction === (m.amountCents > 0 ? 'credit' : m.amountCents < 0 ? 'debit' : 'zero'))) return null;
  if (new Set(members.map(m => m.transactionId)).size !== members.length || !Number.isSafeInteger(group.amountCents) ||
      members.reduce((sum, m) => sum + m.amountCents, 0) !== group.amountCents) return null;
  return { members, bankAccountId };
}

// Only a validated candidate can enter the integrated submit path.
export async function submitReviewedCandidate(companyId: string, candidate: Extract<ReturnType<typeof buildReviewedCandidate>, { ok: true }>, request: (url: string, init: RequestInit) => Promise<Response> = fetch) {
  const { body } = candidate;
  const response = await request(`/api/bank-rules?companyId=${encodeURIComponent(companyId)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (response.status !== 201) throw Error('Creation not confirmed');
  const { data } = await response.json();
  const expectedDebitGlAccountId = 'debitGlAccountId' in body ? body.debitGlAccountId : undefined;
  const expectedCreditGlAccountId = 'creditGlAccountId' in body ? body.creditGlAccountId : undefined;
  if (!present(data?.id) || data.companyId !== companyId || data.isActive !== false || data.name !== body.name ||
      data.transactionDirection !== body.transactionDirection || (data.debitGlAccountId ?? undefined) !== expectedDebitGlAccountId ||
      (data.creditGlAccountId ?? undefined) !== expectedCreditGlAccountId || !Array.isArray(data.conditions) || data.conditions.length !== body.conditions.length ||
      !body.conditions.every((c, i) => { const saved = data.conditions[i]; return saved && Object.keys(saved).length === 3 && c.field === saved.field && c.value === saved.value && c.operator === saved.operator; })) throw Error('Unexpected creation receipt');
  return data.id as string;
}

export function buildReviewedCandidate(companyId: string, context: ReviewedRuleContext, condition: Condition, preview: string | null) {
  if (preview !== previewKey(companyId, context, condition)) return { ok: false, reason: 'preview-required' } as const;
  const evidence = reviewedEvidence(companyId, context, condition);
  const { group, entityId, entityName, account, meaning, intent, observedNameRole } = context;
  // The reviewed group's intent travels with the rule only when it is a real value.
  const parsedIntent = transactionIntentSchema.safeParse(intent);
  const parsedNameRole = persistedObservedNameRole(observedNameRole);
  if (!evidence || evidence.bankAccountId.includes('*') || !present(group.id) ||
      (group.direction !== 'credit' && group.direction !== 'debit')) return { ok: false, reason: 'invalid-evidence' } as const;
  if (!present(entityId) || !present(entityName) || !present(meaning) || !present(account?.id)) return { ok: false, reason: 'confirmation-required' } as const;
  return { ok: true, body: {
    name: `${entityName} · ${meaning}`, transactionDirection: group.direction, isActive: false,
    ...(group.direction === 'debit' ? { debitGlAccountId: account.id } : { creditGlAccountId: account.id }),
    ...(parsedIntent.success ? { intent: parsedIntent.data } : {}),
    ...(parsedNameRole ? { observedNameRole: parsedNameRole } : {}),
    conditions: [{ field: 'description', operator: condition.operator, value: condition.value },
      { field: 'bankAccountId', operator: 'equals', value: evidence.bankAccountId }],
  } } as const;
}
