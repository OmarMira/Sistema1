import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  buildReviewedCandidate,
  previewKey,
  submitReviewedCandidate,
} from '@/components/learning/reviewed-rule-candidate';
import type { ReviewedRuleContext } from '@/components/learning/ConversationalRuleBuilder';
import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';
import type { ObservedNameRole } from '@/lib/services/movement-group-interpretation';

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

// The persisted enum mirrors the ObservedNameRole union in uppercase.
const PERSISTED_ROLES = ['PAYER', 'PAYEE', 'MENTIONED_ONLY', 'MIXED', 'UNKNOWN'] as const;

function reviewedContext(overrides: { observedNameRole?: ObservedNameRole } = {}): ReviewedRuleContext {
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

/**
 * Local restatement of the enum rule, used only to assert on the candidate body below.
 * The route's own parsing and its persistence are covered against the real handler and a
 * real database in reviewed-rule-observed-name-role-route.test.ts.
 */
function routeObservedNameRole(body: Record<string, unknown>) {
  const result = z.enum(PERSISTED_ROLES).safeParse(body.observedNameRole);
  return result.success ? result.data : null;
}

function responseFor(body: Record<string, unknown>, id: string) {
  return new Response(JSON.stringify({
    data: {
      id,
      companyId,
      isActive: false,
      name: body.name,
      transactionDirection: body.transactionDirection,
      debitGlAccountId: body.debitGlAccountId,
      creditGlAccountId: body.creditGlAccountId,
      conditions: (body.conditions as Record<string, unknown>[]).map(c => ({ ...c })),
    },
  }), { status: 201, headers: { 'Content-Type': 'application/json' } });
}

describe('reviewed rule candidate carries the observed name role', () => {
  it.each([
    ['payer', 'PAYER'],
    ['payee', 'PAYEE'],
    ['mentioned_only', 'MENTIONED_ONLY'],
    ['mixed', 'MIXED'],
    ['unknown', 'UNKNOWN'],
  ] as const)('persists %s as %s', (observed, persisted) => {
    const candidate = buildOk(reviewedContext({ observedNameRole: observed }));
    expect(candidate.body.observedNameRole).toBe(persisted);
    expect(routeObservedNameRole(candidate.body)).toBe(persisted);
  });

  it('omits the key when the reviewed group has no observed role', () => {
    const candidate = buildOk(reviewedContext());
    expect('observedNameRole' in candidate.body).toBe(false);
    expect(routeObservedNameRole(candidate.body)).toBeNull();
  });

  it('drops an unrecognised role instead of sending it', () => {
    const candidate = buildOk({
      ...reviewedContext(),
      observedNameRole: 'sender' as ObservedNameRole,
    });
    expect('observedNameRole' in candidate.body).toBe(false);
    expect(routeObservedNameRole(candidate.body)).toBeNull();
  });

  it('does not pass the lowercase value through unchanged', () => {
    const candidate = buildOk({ ...reviewedContext(), observedNameRole: 'PAYEE' as ObservedNameRole });
    expect('observedNameRole' in candidate.body).toBe(false);
  });

  it('posts the role in the request body the route parses', async () => {
    let captured: Record<string, unknown> | null = null;
    const request = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      captured = body;
      return responseFor(body, 'rule-1');
    };

    const id = await submitReviewedCandidate(
      companyId,
      buildOk(reviewedContext({ observedNameRole: 'payee' })),
      request,
    );

    expect(id).toBe('rule-1');
    if (!captured) throw new Error('no request captured');
    const body: Record<string, unknown> = captured;
    expect(body.observedNameRole).toBe('PAYEE');
    expect(routeObservedNameRole(body)).toBe('PAYEE');
  });

  it('never sends the key when the role is unrecognised', async () => {
    let captured: Record<string, unknown> | null = null;
    const request = async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      captured = body;
      return responseFor(body, 'rule-2');
    };

    await submitReviewedCandidate(
      companyId,
      buildOk({ ...reviewedContext(), observedNameRole: 'sender' as ObservedNameRole }),
      request,
    );

    if (!captured) throw new Error('no request captured');
    const body: Record<string, unknown> = captured;
    expect('observedNameRole' in body).toBe(false);
    expect(routeObservedNameRole(body)).toBeNull();
  });
});
