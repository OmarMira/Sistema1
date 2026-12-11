import { beforeEach, describe, expect, it, vi } from 'vitest';
import layout from '@/lib/bank-profiles/boa-standard.json';

const mocks = vi.hoisted(() => ({
  approvalCreate: vi.fn(), approvalFind: vi.fn(), approvalUpdate: vi.fn(),
  profileFind: vi.fn(), profileCreate: vi.fn(), profileUpdate: vi.fn(), invalidate: vi.fn(), audit: vi.fn(),
}));
vi.mock('@/lib/db', () => ({ db: {
  pendingApproval: { create: mocks.approvalCreate, findFirst: mocks.approvalFind },
  bankProfile: { findUnique: mocks.profileFind },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({
    pendingApproval: { findFirst: mocks.approvalFind, updateMany: mocks.approvalUpdate },
    bankProfile: { findUnique: mocks.profileFind, create: mocks.profileCreate, updateMany: mocks.profileUpdate },
  }),
} }));
vi.mock('@/lib/bank-profile-service', () => ({ invalidateProfileCache: mocks.invalidate }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.audit }));

import { createBankProfileProposal, decideBankProfileProposal, getBankProfileProposal, resolveApprovedBankProfile } from '@/lib/services/bank-profile-proposal.service';

const companyId = 'synthetic-company';
const proposal = {
  bankId: 'synthetic-format', bankName: 'Synthetic', fingerprints: ['synthetic-one', 'synthetic-two'],
  config: layout, requiresReview: true, isActive: false, id: 'transient-synthetic',
  createdAt: new Date('2026-01-01T00:00:00Z'), updatedAt: new Date('2026-01-01T00:00:00Z'),
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.profileFind.mockResolvedValue(null);
  mocks.approvalUpdate.mockResolvedValue({ count: 1 });
  mocks.profileCreate.mockResolvedValue({ id: 'synthetic-profile' });
  mocks.profileUpdate.mockResolvedValue({ count: 1 });
  mocks.approvalCreate.mockImplementation(async ({ data }) => ({ id: 'synthetic-approval', ...data }));
});

async function pending() {
  const result = await createBankProfileProposal({ companyId, userId: 'synthetic-user', proposal, statementDigest: 'a'.repeat(64) });
  const data = mocks.approvalCreate.mock.calls[0]![0].data;
  mocks.approvalFind.mockResolvedValue({ id: result.approvalId, ...data, status: 'pending' });
  return result;
}

describe('bank profile proposal authority, offline', () => {
  it('stores a tenant-scoped pending proposal without activating or overwriting a profile', async () => {
    const result = await pending();
    expect(result.approvalId).toBe('synthetic-approval');
    expect(result.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(mocks.approvalCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ companyId, requestedBy: 'synthetic-user', status: 'pending' }) }));
    expect(mocks.profileCreate).not.toHaveBeenCalled();
    expect(mocks.profileUpdate).not.toHaveBeenCalled();
  });

  it('returns the exact tenant-scoped proposal and digest for human review', async () => {
    const result = await pending();
    const view = await getBankProfileProposal({ companyId, approvalId: result.approvalId });
    expect(view).toEqual({ status: 'OK', digest: result.digest, proposal: expect.objectContaining({ companyId, bankId: proposal.bankId, config: expect.any(Object), statementDigest: 'a'.repeat(64) }) });
    expect(mocks.approvalFind).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ companyId, id: result.approvalId, status: 'pending' }) }));
  });

  it('accepts only the exact reviewed payload and company, and creates the profile atomically', async () => {
    const result = await pending();
    expect(await decideBankProfileProposal({ companyId, userId: "synthetic-reviewer", approvalId: result.approvalId, digest: 'b'.repeat(64), decision: 'accept' })).toEqual({ status: 'STALE_PROPOSAL' });
    expect(mocks.approvalUpdate).not.toHaveBeenCalled();
    expect(mocks.profileCreate).not.toHaveBeenCalled();
    expect(await decideBankProfileProposal({ companyId, userId: "synthetic-reviewer", approvalId: result.approvalId, digest: result.digest, decision: 'accept' })).toEqual({ status: 'ACCEPTED' });
    expect(mocks.approvalFind).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ companyId, id: result.approvalId }) }));
    expect(mocks.approvalUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ companyId, status: 'pending', payload: expect.anything() }) }));
    expect(mocks.profileCreate).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ companyId, bankId: proposal.bankId, isActive: true, requiresReview: false }) }));
    expect(mocks.invalidate).toHaveBeenCalledWith(proposal.bankId, companyId);
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ companyId, userId: 'synthetic-reviewer', action: 'BANK_PROFILE_APPROVED', entityId: result.approvalId }), expect.any(Object), 1);
  });

  it('resolves an approved profile only for the same company, exact document and unchanged configuration', async () => {
    const result = await pending();
    const data = mocks.approvalCreate.mock.calls[0]![0].data;
    mocks.approvalFind.mockResolvedValue({ id: result.approvalId, ...data, status: 'accepted' });
    mocks.profileFind.mockResolvedValue({ id: 'saved-profile', companyId, bankId: proposal.bankId, bankName: proposal.bankName,
      fingerprints: JSON.stringify(proposal.fingerprints), config: JSON.stringify(proposal.config), isActive: true, requiresReview: false,
      createdAt: proposal.createdAt, updatedAt: proposal.updatedAt });
    expect(await resolveApprovedBankProfile({ companyId, approvalId: result.approvalId, statementDigest: 'a'.repeat(64) })).toMatchObject({ bankId: proposal.bankId, config: { layoutType: proposal.config.layoutType }, isActive: true });
    expect(await resolveApprovedBankProfile({ companyId, approvalId: result.approvalId, statementDigest: 'b'.repeat(64) })).toBeNull();
    expect(await resolveApprovedBankProfile({ companyId: 'tenant-other', approvalId: result.approvalId, statementDigest: 'a'.repeat(64) })).toBeNull();
    mocks.profileFind.mockResolvedValue({ id: 'changed', bankName: 'Changed', fingerprints: '[]', config: '{}', isActive: true, requiresReview: false });
    expect(await resolveApprovedBankProfile({ companyId, approvalId: result.approvalId, statementDigest: 'a'.repeat(64) })).toBeNull();
  });

  it('rejects a missing or foreign proposal without writes', async () => {
    mocks.approvalFind.mockResolvedValue(null);
    expect(await decideBankProfileProposal({ companyId, userId: "synthetic-reviewer", approvalId: 'foreign', digest: 'a'.repeat(64), decision: 'accept' })).toEqual({ status: 'NOT_FOUND' });
    expect(mocks.approvalUpdate).not.toHaveBeenCalled();
    expect(mocks.profileCreate).not.toHaveBeenCalled();
  });

  it('rejects a proposal without activating a profile', async () => {
    const result = await pending();
    expect(await decideBankProfileProposal({ companyId, userId: "synthetic-reviewer", approvalId: result.approvalId, digest: result.digest, decision: 'reject' })).toEqual({ status: 'REJECTED' });
    expect(mocks.approvalUpdate).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'rejected' } }));
    expect(mocks.profileCreate).not.toHaveBeenCalled();
    expect(mocks.profileUpdate).not.toHaveBeenCalled();
    expect(mocks.invalidate).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({ companyId, userId: 'synthetic-reviewer', action: 'BANK_PROFILE_REJECTED' }), expect.any(Object), 1);
  });

  it('updates an unchanged existing company profile only after the exact proposal is accepted', async () => {
    const existing = { id: 'existing', bankName: 'Original', fingerprints: '["old"]', config: '{}', isActive: true, requiresReview: false };
    mocks.profileFind.mockResolvedValue(existing);
    const result = await pending();
    expect(mocks.profileUpdate).not.toHaveBeenCalled();
    expect(await decideBankProfileProposal({ companyId, userId: "synthetic-reviewer", approvalId: result.approvalId, digest: result.digest, decision: 'accept' })).toEqual({ status: 'ACCEPTED' });
    expect(mocks.profileUpdate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ ...existing, companyId, bankId: proposal.bankId }), data: expect.objectContaining({ isActive: true, requiresReview: false }) }));
    expect(mocks.profileCreate).not.toHaveBeenCalled();
  });

  it('rejects a stale existing profile and an already-consumed decision without profile writes', async () => {
    const result = await pending();
    mocks.profileFind.mockResolvedValue({ id: 'changed', bankName: 'Changed', fingerprints: '[]', config: '{}', isActive: true, requiresReview: false });
    expect(await decideBankProfileProposal({ companyId, userId: "synthetic-reviewer", approvalId: result.approvalId, digest: result.digest, decision: 'accept' })).toEqual({ status: 'STALE_PROFILE' });
    expect(mocks.approvalUpdate).not.toHaveBeenCalled();
    mocks.profileFind.mockResolvedValue(null);
    mocks.approvalUpdate.mockResolvedValue({ count: 0 });
    expect(await decideBankProfileProposal({ companyId, userId: "synthetic-reviewer", approvalId: result.approvalId, digest: result.digest, decision: 'accept' })).toEqual({ status: 'NOT_PENDING' });
    expect(mocks.profileCreate).not.toHaveBeenCalled();
    expect(mocks.profileUpdate).not.toHaveBeenCalled();
  });
});
