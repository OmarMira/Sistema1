// E-CLASSIFY-ROLE — the REAL POST /api/learning/classify-entity handler must carry
// the observed name role into the classifier.
//
// The client builds the confirm payload from the candidate's provisional identity,
// so the role has to survive the route's body parsing. Like the advisory handling in
// POST /api/bank-rules, an unrecognised role is ignored (treated as absent) instead of
// failing the request: the role is advisory metadata, never a reason for a 4xx.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const harness = vi.hoisted(() => ({
  context: { userId: 'user-1', companyId: 'company-a' } as { userId: string; companyId: string },
}));

vi.mock('@/lib/api-handler', () => ({
  apiHandler: (handler: (request: NextRequest, context: unknown) => Promise<Response>) => handler,
}));

vi.mock('@/lib/module-entitlement-guard', () => ({
  requireModuleEntitlement: vi.fn(async () => undefined),
}));

vi.mock('@/lib/context-storage', () => ({
  requireCompanyContext: vi.fn(() => harness.context),
}));

vi.mock('@/lib/rbac', () => ({
  requireCompanyRole: vi.fn(async () => undefined),
}));

vi.mock('@/lib/services/audit-service', () => ({
  safeAuditLog: vi.fn(async () => ({})),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/services/entity-classifier', () => ({
  classifyEntity: vi.fn(),
  getEntityCandidates: vi.fn(),
}));

vi.mock('@/lib/services/conversational-service', () => ({
  parseConversationalContext: vi.fn(),
}));

vi.mock('@/lib/server-i18n', () => ({
  serverT: vi.fn((locale: string, key: string) => `${locale}:${key}`),
}));

vi.mock('@/lib/db', () => ({ db: {} }));

// ─── Imports after mocks ─────────────────────────────────────────

import { POST } from '@/app/api/learning/classify-entity/route';
import { classifyEntity } from '@/lib/services/entity-classifier';

const mockClassify = classifyEntity as ReturnType<typeof vi.fn>;

const CLASSIFY_RESULT = {
  context: {
    id: 'ctx-1',
    companyId: 'company-a',
    pattern: 'ACME CORP',
    role: 'PROVEEDOR',
  },
};

function postRequest(body: Record<string, unknown>) {
  return new NextRequest('http://localhost/api/learning/classify-entity', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function confirm(extra: Record<string, unknown>) {
  return postRequest({
    pattern: 'ACME CORP',
    role: 'PROVEEDOR',
    transactionDirection: 'debit',
    ...extra,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockClassify.mockResolvedValue(CLASSIFY_RESULT);
});

describe('POST /api/learning/classify-entity forwards observedNameRole', () => {
  it.each(['PAYER', 'PAYEE', 'MENTIONED_ONLY', 'MIXED', 'UNKNOWN'] as const)(
    'forwards the valid role %s to the classifier',
    async (role) => {
      const res = await POST(confirm({ observedNameRole: role }), { params: Promise.resolve({}) });

      expect(res.status).toBe(200);
      expect(mockClassify).toHaveBeenCalledTimes(1);
      expect(mockClassify).toHaveBeenCalledWith(expect.objectContaining({ observedNameRole: role }));
    },
  );

  it('treats a missing role as absent instead of failing', async () => {
    const res = await POST(confirm({}), { params: Promise.resolve({}) });

    expect(res.status).toBe(200);
    expect(mockClassify).toHaveBeenCalledWith(expect.objectContaining({ observedNameRole: null }));
  });

  it.each(['payee', 'SENDER', '', 42, true, { role: 'PAYEE' }])(
    'ignores the invalid role %s instead of failing the request',
    async (observedNameRole) => {
      const res = await POST(confirm({ observedNameRole }), { params: Promise.resolve({}) });

      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty('error');
      expect(mockClassify).toHaveBeenCalledWith(expect.objectContaining({ observedNameRole: null }));
    },
  );

  it('keeps the payload that already reached the classifier', async () => {
    const res = await POST(
      confirm({ observedNameRole: 'PAYEE', glAccountCode: '6101', intent: 'RENT_PAYMENT', createRule: true }),
      { params: Promise.resolve({}) },
    );

    expect(res.status).toBe(200);
    expect(mockClassify).toHaveBeenCalledWith(expect.objectContaining({
      pattern: 'ACME CORP',
      role: 'PROVEEDOR',
      glAccountCode: '6101',
      intent: 'RENT_PAYMENT',
      createRule: true,
      transactionDirection: 'debit',
      observedNameRole: 'PAYEE',
    }));
  });
});
