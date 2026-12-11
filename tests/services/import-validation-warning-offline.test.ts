import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({ parse: vi.fn(), company: vi.fn() }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (fn: Function) => fn }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({ companyId: 'tenant-a', userId: 'user-a' }) }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { company: { findUnique: mocks.company } } }));
vi.mock('@/lib/file-validation', () => ({ validateFile: () => 'pdf' }));
vi.mock('@/lib/pdf-processor', () => ({ parsePDFAsync: mocks.parse }));
import { POST } from '@/app/api/import/validate/route';
const call = () => { const form = new FormData(); form.append('files', new File(['synthetic'], 'synthetic.pdf', { type: 'application/pdf' })); return POST(new NextRequest('http://localhost/api/import/validate', { method: 'POST', body: form }), { params: Promise.resolve({}) }); };
beforeEach(() => { vi.resetAllMocks(); mocks.company.mockResolvedValue({ legalName: 'Synthetic' }); });
describe('statement security warning in validation', () => {
  it('exposes a warning when the parser detects suspicious text without blocking validation', async () => {
    mocks.parse.mockResolvedValue({ accountHolder: 'Synthetic', suspiciousInstruction: true });
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).results[0]).toMatchObject({ suspiciousInstruction: true, requiresApproval: false });
  });
  it('keeps the previous response shape for ordinary statements', async () => {
    mocks.parse.mockResolvedValue({ accountHolder: 'Synthetic', suspiciousInstruction: false });
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).results[0]).not.toHaveProperty('suspiciousInstruction');
  });
});
