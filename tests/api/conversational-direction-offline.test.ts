import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({ parse: vi.fn(), classify: vi.fn(), audit: vi.fn(), account: vi.fn() }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (fn: unknown) => fn }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({ companyId: 'fictional-co', userId: 'fictional-user' }) }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: vi.fn() }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: vi.fn() }));
vi.mock('@/lib/services/conversational-service', () => ({ parseConversationalContext: mocks.parse }));
vi.mock('@/lib/services/entity-classifier', () => ({ classifyEntity: mocks.classify, getEntityCandidates: vi.fn() }));
vi.mock('@/lib/services/audit-service', () => ({ safeAuditLog: mocks.audit }));
vi.mock('@/lib/db', () => ({ db: { glAccount: { findFirst: mocks.account } } }));
vi.mock('@/lib/config-loader', () => ({ readJsonConfig: vi.fn().mockResolvedValue({}) }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
import { POST as parseRoute } from '@/app/api/learning/conversational-parse/route';
import { POST as classifyRoute } from '@/app/api/learning/classify-entity/route';

const clarification = 'Select debit or credit for this movement and provide its context before proposing an account.';
const pending = { role: '', glAccountCode: '', glAccountId: null, confidence: 0, confidenceLabel: 'low', explanation: clarification, uncertaintyReasons: [clarification] };
const post = (handler: typeof parseRoute, body: object) => handler(new NextRequest('http://localhost/api/learning/test', { method: 'POST', headers: { 'content-type': 'application/json', 'x-locale': 'en' }, body: JSON.stringify(body) }), {} as never);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.parse.mockImplementation(async (...args) => args[6] ? { ...pending, role: 'PROVEEDOR', glAccountCode: 'fictional-code' } : pending);
  mocks.classify.mockResolvedValue({ context: { id: 'fictional-context' } });
  mocks.audit.mockResolvedValue(undefined);
  mocks.account.mockResolvedValue(null);
});

describe('conversational route direction boundary', () => {
  it.each([
    [{ creditPct: 0.9, debitPct: 0.1 }, undefined],
    [{ creditPct: 0.5, debitPct: 0.5 }, undefined],
    [{ creditPct: 0, debitPct: 0 }, undefined],
    [{ creditPct: 1, debitPct: 0 }, 'credit'],
    [{ creditPct: 0, debitPct: 1 }, 'debit'],
  ])('profile %j scopes only wholly-one direction', async (directionProfile, direction) => {
    const response = await post(parseRoute, { pattern: 'Fictional', userInput: 'supplies', directionProfile });
    expect(response.status).toBe(200);
    expect(mocks.parse.mock.calls[0][6]).toBe(direction);
    if (!direction) {
      expect(await response.json()).toEqual({ success: true, data: pending });
      expect(mocks.account).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    }
  });

  it.each(['debit', 'credit'])('explicit movement direction %s overrides mixed profile', async (transactionDirection) => {
    const response = await post(parseRoute, { pattern: 'Fictional', userInput: 'supplies', directionProfile: { creditPct: 0.5, debitPct: 0.5 }, transactionDirection });
    expect(response.status).toBe(200);
    expect(mocks.parse.mock.calls[0][6]).toBe(transactionDirection);
  });

  it.each(['any', 'mixed', '', 4, null])('invalid direction %j rejects without effects', async (transactionDirection) => {
    for (const handler of [parseRoute, classifyRoute]) {
      const response = await post(handler, { pattern: 'Fictional', role: 'PROVEEDOR', userInput: 'supplies', directionProfile: { creditPct: 1, debitPct: 0 }, transactionDirection });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: 'Movement direction must be debit or credit.' });
    }
    expect(mocks.parse).not.toHaveBeenCalled();
    expect(mocks.classify).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
    expect(mocks.account).not.toHaveBeenCalled();
  });

  it.each([{ creditPct: 1, debitPct: 1 }, { creditPct: 0.5, debitPct: -1 }])('invalid profile rejects without effects', async (directionProfile) => {
    const response = await post(parseRoute, { pattern: 'Fictional', userInput: 'supplies', directionProfile });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Movement direction proportions must be between zero and one and total no more than one.' });
    expect(mocks.parse).not.toHaveBeenCalled();
    expect(mocks.account).not.toHaveBeenCalled();
    expect(mocks.classify).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});

describe('classification no-write clarification', () => {
  it.each([{}, { autoAssign: true }, { role: 'PROVEEDOR', autoAssign: true }, { role: 'PROVEEDOR', autoAssign: 'true' }, { role: 'PROVEEDOR', createRule: true, intent: 'OPERATING_EXPENSE', glAccountCode: 'fictional-code' }])('unknown direction %j never saves or auto assigns', async (extra) => {
    const response = await post(classifyRoute, { pattern: 'Fictional', ...extra });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: clarification });
    expect(mocks.parse).not.toHaveBeenCalled();
    expect(mocks.classify).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it.each(['debit', 'credit'])('forwards explicit %s for role inference', async (transactionDirection) => {
    const response = await post(classifyRoute, { pattern: 'Fictional', transactionDirection });
    expect(response.status).toBe(200);
    expect(mocks.parse.mock.calls[0][6]).toBe(transactionDirection);
    expect(mocks.classify).toHaveBeenCalledWith(expect.objectContaining({ role: 'PROVEEDOR', transactionDirection }));
  });
  it('empty inferred role is clarification, not a stored context', async () => {
    mocks.parse.mockResolvedValue(pending);
    const response = await post(classifyRoute, { pattern: 'Fictional', transactionDirection: 'debit' });
    expect(response.status).toBe(400);
    expect(mocks.classify).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
  it('preserves explicit role-only relationship save without direction', async () => {
    const response = await post(classifyRoute, { pattern: 'Fictional', role: 'PROVEEDOR' });
    expect(response.status).toBe(200);
    expect(mocks.parse).not.toHaveBeenCalled();
    expect(mocks.classify).toHaveBeenCalledWith(expect.objectContaining({ role: 'PROVEEDOR', transactionDirection: undefined, createRule: false }));
    expect(mocks.audit).toHaveBeenCalledTimes(1);
  });
});
