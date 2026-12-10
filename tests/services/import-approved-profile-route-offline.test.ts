import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({ importFile: vi.fn(), role: vi.fn(), entitlement: vi.fn() }));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (fn: Function) => fn }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({ companyId: 'tenant-a', userId: 'admin-a' }) }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: mocks.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
vi.mock('@/lib/services/import.service', () => ({ ImportService: { importFile: mocks.importFile } }));
vi.mock('@/lib/file-validation', () => ({ validateFile: () => 'pdf' }));
vi.mock('@/lib/metrics', () => ({ trackAPIResponseTime: vi.fn() }));
import { POST } from '@/app/api/import/route';
const makeRequest = (approvalId?: string, fileCount = 1) => {
  const data = new FormData();
  for (let i = 0; i < fileCount; i++) data.append('files', new File(['synthetic'], `test-${i}.pdf`, { type: 'application/pdf' }));
  if (approvalId) data.append('approvedProposalId', approvalId);
  return new NextRequest('http://localhost/api/import?companyId=tenant-a', { method: 'POST', body: data });
};
beforeEach(() => { vi.resetAllMocks(); mocks.importFile.mockResolvedValue({ statementId: 'synthetic', transactionCount: 1, duplicatesSkipped: 0 }); });
describe('single import profile approval binding', () => {
  it('forwards the approved proposal only to the current tenant single file import', async () => {
    const result = await POST(makeRequest('approval-a'), { params: Promise.resolve({}) });
    expect(result.status).toBe(200);
    expect(mocks.role).toHaveBeenCalledWith('tenant-a', ['company_admin']);
    expect(mocks.importFile).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'tenant-a', userId: 'admin-a', approvedProposalId: 'approval-a' }));
  });
  it('retains the ordinary single file import without an approval reference', async () => {
    expect((await POST(makeRequest(), { params: Promise.resolve({}) })).status).toBe(200);
    expect(mocks.importFile).toHaveBeenCalledWith(expect.not.objectContaining({ approvedProposalId: expect.anything() }));
  });
  it('rejects using a single approval for multiple files', async () => {
    await expect(POST(makeRequest('approval-a', 2), { params: Promise.resolve({}) })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(mocks.importFile).not.toHaveBeenCalled();
  });
});
