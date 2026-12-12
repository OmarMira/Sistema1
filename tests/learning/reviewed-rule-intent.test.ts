import { describe, expect, it } from 'vitest';
import { transactionIntentSchema, type TransactionIntent } from '@/lib/constants/transaction-intent';
import {
  buildReviewedCandidate,
  previewKey,
  submitReviewedCandidate,
} from '@/components/learning/reviewed-rule-candidate';
import type { ReviewedRuleContext } from '@/components/learning/ConversationalRuleBuilder';
import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';

const companyId = 'company-1';

const group: EntityMovementGroup = {
  id: 'group-rent',
  bankAccountId: 'bank-account-1',
  direction: 'debit',
  description: 'RENTA MAYO',
  concept: null,
  occurrences: 1,
  amountCents: -150000,
  complete: true,
  members: [
    { transactionId: 'tx-1', description: 'RENTA MAYO', date: '2026-05-01', amountCents: -150000 },
  ],
};

const condition = { field: 'description', operator: 'equals', value: 'RENTA MAYO' };

function reviewedContext(overrides: { intent?: TransactionIntent } = {}): ReviewedRuleContext {
  return {
    entityId: 'entity-1',
    entityName: 'Inmobiliaria Sur',
    group,
    account: { id: 'gl-1', code: '6101', name: 'Rent expense' },
    meaning: 'Monthly office rent',
    ...overrides,
  };
}

function buildOk(context: ReviewedRuleContext) {
  const candidate = buildReviewedCandidate(
    companyId,
    context,
    condition,
    previewKey(companyId, context, condition),
  );
  if (!candidate.ok) throw new Error(`expected a valid candidate, got ${candidate.reason}`);
  return candidate;
}

/** Mirrors the parse the POST /api/bank-rules handler performs on the request body. */
function routeIntent(body: Record<string, unknown>) {
  const intent = body.intent;
  const intentResult = intent == null ? null : transactionIntentSchema.safeParse(intent);
  if (intentResult !== null && !intentResult.success) return { rejected: true } as const;
  return { rejected: false, parsedIntent: intentResult === null ? null : intentResult.data } as const;
}

describe('reviewed rule candidate carries the chosen transaction intent', () => {
  it('includes the intent in the body when the reviewed context carries one', () => {
    const candidate = buildOk(reviewedContext({ intent: 'RENT_PAYMENT' }));
    expect(candidate.body.intent).toBe('RENT_PAYMENT');
    expect(routeIntent(candidate.body)).toEqual({ rejected: false, parsedIntent: 'RENT_PAYMENT' });
  });

  it('omits the intent key when the reviewed context has none', () => {
    const candidate = buildOk(reviewedContext());
    expect('intent' in candidate.body).toBe(false);
    expect(routeIntent(candidate.body)).toEqual({ rejected: false, parsedIntent: null });
  });

  it('omits an unparseable intent instead of sending it', () => {
    const candidate = buildOk({
      ...reviewedContext(),
      intent: 'NOT_A_TRANSACTION_INTENT' as TransactionIntent,
    });
    expect('intent' in candidate.body).toBe(false);
  });

  it('posts the intent in the request body the route parses', async () => {
    let captured: { url: string; body: Record<string, unknown> } | null = null;
    const request = async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      captured = { url, body };
      return new Response(JSON.stringify({
        data: {
          id: 'rule-1',
          companyId,
          isActive: false,
          name: body.name,
          transactionDirection: body.transactionDirection,
          debitGlAccountId: body.debitGlAccountId,
          creditGlAccountId: body.creditGlAccountId,
          conditions: (body.conditions as Record<string, unknown>[]).map(c => ({ ...c })),
        },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    };

    const id = await submitReviewedCandidate(
      companyId,
      buildOk(reviewedContext({ intent: 'RENT_PAYMENT' })),
      request,
    );

    expect(id).toBe('rule-1');
    if (!captured) throw new Error('no request captured');
    expect(captured.url).toBe(`/api/bank-rules?companyId=${encodeURIComponent(companyId)}`);
    expect(captured.body.intent).toBe('RENT_PAYMENT');
    expect(routeIntent(captured.body)).toEqual({ rejected: false, parsedIntent: 'RENT_PAYMENT' });
  });

  it('posts a body without an intent key when there is no chosen intent', async () => {
    let captured: { body: Record<string, unknown> } | null = null;
    const request = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      captured = { body };
      return new Response(JSON.stringify({
        data: {
          id: 'rule-2',
          companyId,
          isActive: false,
          name: body.name,
          transactionDirection: body.transactionDirection,
          debitGlAccountId: body.debitGlAccountId,
          creditGlAccountId: body.creditGlAccountId,
          conditions: (body.conditions as Record<string, unknown>[]).map(c => ({ ...c })),
        },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    };

    await submitReviewedCandidate(companyId, buildOk(reviewedContext()), request);

    if (!captured) throw new Error('no request captured');
    expect('intent' in captured.body).toBe(false);
    expect(routeIntent(captured.body)).toEqual({ rejected: false, parsedIntent: null });
  });
});
