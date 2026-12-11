import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  parse: vi.fn(), proposal: vi.fn(), resolve: vi.fn(), write: vi.fn(), company: vi.fn(),
  audit: vi.fn(), role: vi.fn(), entitlement: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: {
  user: { findUnique: vi.fn(async () => ({ platformRole: 'user' })) },
  company: { findUnique: mocks.company },
  bankAccount: { create: mocks.write, update: mocks.write, upsert: mocks.write },
  bankStatement: { create: mocks.write }, bankTransaction: { create: mocks.write, createMany: mocks.write },
  auditLog: { create: mocks.write }, $transaction: mocks.write,
} }));
vi.mock('@/lib/pdf-processor', () => ({ parsePDFAsync: mocks.parse }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));
vi.mock('@/lib/services/bank-profile-proposal.service', () => ({ createBankProfileProposal: mocks.proposal, resolveApprovedBankProfile: mocks.resolve }));
vi.mock('@/lib/sessions', () => ({ getSessionUserId: async () => 'admin-a' }));
vi.mock('@/lib/rbac', () => ({ requireActiveTenantAccess: vi.fn(), requireCompanyRole: mocks.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
// Isolate runtime filesystem admission and rate-limit state, not the HTTP serializer.
vi.mock('@/lib/backup-runtime-maintenance', () => ({ acquireNormalOperation: () => ({ run: (fn: () => unknown) => fn(), release: () => {} }) }));
vi.mock('@/lib/security/rate-limiter', () => ({ checkRateLimit: () => ({ allowed: true, limit: 100, remaining: 99, resetAt: 123 }) }));

import { POST } from '@/app/api/import/route';
import { ImportService } from '@/lib/services/import.service';
import { BankProfileRegexError } from '@/lib/security/bank-profile-regex';
import { ImportAiError, type ImportAiErrorCode } from '@/lib/ai-import-error';
import { AppError, MathMismatchError } from '@/lib/api-error';

const safeMessage = 'No se pudo leer el perfil bancario de forma segura. Revisá el perfil antes de volver a importar.';
const reasons = ['TIMEOUT', 'BUSY', 'LIMIT', 'INVALID', 'WORKER', 'CANCELLED'] as const;
const input = { companyId: 'tenant-a', userId: 'admin-a', bankAccountId: null, fileName: 'synthetic.pdf', extension: 'pdf', buffer: Buffer.from('%PDF-1.7\nsynthetic'), content: '' };
function request(count = 1) {
  const body = new FormData();
  for (let i = 0; i < count; i++) body.append('files', new File([input.buffer], `synthetic-${i}.pdf`, { type: 'application/pdf' }));
  return new NextRequest('http://localhost/api/import?companyId=tenant-a', { method: 'POST', body });
}
function noWrites() {
  for (const fn of [mocks.proposal, mocks.write, mocks.audit, mocks.company]) expect(fn).not.toHaveBeenCalled();
}
beforeEach(() => { vi.resetAllMocks(); });

describe('typed regex errors across actual import service and route', () => {
  it.each(reasons)('preserves %s at the service boundary without writes', async reason => {
    const error = new BankProfileRegexError(reason);
    mocks.parse.mockRejectedValue(error);
    await expect(ImportService.importFile(input)).rejects.toBe(error);
    expect(error).toMatchObject({ statusCode: 422, code: `BANK_PROFILE_REGEX_${reason}`, message: safeMessage });
    noWrites();
  });
  it.each(reasons)('serializes %s through the real apiHandler', async reason => {
    mocks.parse.mockRejectedValue(new BankProfileRegexError(reason));
    const response = await POST(request(), { params: Promise.resolve({}) });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: safeMessage, code: `BANK_PROFILE_REGEX_${reason}` });
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(mocks.parse).toHaveBeenCalledTimes(1);
    noWrites();
  });
  it.each(reasons)('retains the batch 200 failed-file envelope for %s', async reason => {
    mocks.parse.mockRejectedValue(new BankProfileRegexError(reason));
    const response = await POST(request(2), { params: Promise.resolve({}) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'failed', results: [0, 1].map(i => ({
      fileName: `synthetic-${i}.pdf`, status: 'failed', reason: safeMessage, transactionCount: 0, duplicatesSkipped: 0,
    })) });
    expect(mocks.parse).toHaveBeenCalledTimes(2);
    noWrites();
  });
  it.each([
    new Error('Synthetic PDF parse failure'),
    new AppError(422, 'Synthetic arbitrary typed failure', 'UNRELATED_ERROR'),
  ])('keeps unrelated parse errors as validation 400 ($message)', async error => {
    mocks.parse.mockRejectedValue(error);
    const response = await POST(request(), { params: Promise.resolve({}) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: error.message, code: 'VALIDATION_ERROR' });
    noWrites();
  });
  it.each<ImportAiErrorCode>(['AI_CONFIG_MISSING', 'AI_CONFIG_UNAVAILABLE', 'AI_PROVIDER_RECONFIGURATION_REQUIRED', 'AI_PROVIDER_UNAVAILABLE', 'AI_PROFILE_GENERATION_FAILED'])('preserves governed AI error %s', async code => {
    const error = new ImportAiError(code);
    mocks.parse.mockRejectedValue(error);
    const response = await POST(request(), { params: Promise.resolve({}) });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: error.message, code });
    noWrites();
  });
  it('preserves the existing math mismatch contract', async () => {
    const details = { transactions: [], mismatch: 1 };
    mocks.parse.mockRejectedValue(new MathMismatchError('Synthetic mismatch', details));
    const response = await POST(request(), { params: Promise.resolve({}) });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Synthetic mismatch', code: 'MATH_MISMATCH', details });
    noWrites();
  });
});
