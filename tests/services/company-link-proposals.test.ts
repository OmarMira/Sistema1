import { beforeEach, describe, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ record: {} as Record<string, any>, pending: {} as Record<string, any>, actor: 'proposer', writes: [] as string[] }));
vi.mock('@/lib/context-storage', () => ({ requireCurrentUserId: () => state.actor }));
vi.mock('@/lib/db', () => {
  const client: Record<string, any> = {
    companyKnowledge: {
      findUnique: vi.fn(async () => state.record),
      findMany: vi.fn(async () => []),
      update: vi.fn(async ({ data }: any) => { state.writes.push('knowledge'); state.record = { ...state.record, ...data }; return state.record; }),
    },
    pendingApproval: {
      create: vi.fn(async ({ data }: any) => { state.writes.push('proposal'); state.pending = { id: 'pending-1', ...data }; return state.pending; }),
      findFirst: vi.fn(async ({ where }: any) => state.pending.companyId === where.companyId ? state.pending : null),
      delete: vi.fn(async () => { state.writes.push('consume'); return state.pending; }),
    },
    knowledgeAudit: { create: vi.fn(async ({ data }: any) => { state.writes.push('audit'); return data; }) },
    $queryRaw: vi.fn(async () => [{ id: 'company-1' }]),
  };
  client.$transaction = vi.fn(async (run: any) => run(client));
  return { db: client };
});
import { proposeUpdate, confirmUpdate } from '@/internal/company-knowledge/entity/service';
beforeEach(() => {
  state.record = { id: 'identity-1', companyId: 'company-1', type: 'PERSON', canonicalName: 'Example Person', aliases: ['Bank Alias'], relationship: null, metadata: { notes: 'Keep original' }, source: 'company_knowledge', status: 'active', mergedIntoId: null, version: 1, createdAt: new Date(), updatedAt: new Date() };
  state.pending = {}; state.actor = 'proposer'; state.writes = [];
});
const propose = (companyLink: Record<string, unknown> = { ownershipPercent: 25 }) => proposeUpdate({ knowledgeId: 'identity-1', companyId: 'company-1', requestedBy: 'proposer', updates: { relationship: 'owner', companyLink } });
describe('company-linked person proposal uses existing approval authority', () => {
  it('proposes without activating the relationship, then a different reviewer applies only the link metadata against freshest notes', async () => {
    const proposal = await propose();
    expect(state.writes).toEqual(['proposal']);
    expect(state.record.relationship).toBeNull();
    expect(proposal.payload).toMatchObject({ after: { relationship: 'owner', metadata: { notes: 'Keep original', companyLink: { ownershipPercent: 25 } } } });
    state.record.metadata = { notes: 'Newer unrelated note' };
    state.actor = 'reviewer';
    const confirmed = await confirmUpdate({ pendingApprovalId: proposal.id, companyId: 'company-1', requireDistinctApprover: true });
    expect(confirmed.relationship).toBe('owner');
    expect(confirmed.metadata).toEqual({ notes: 'Newer unrelated note', companyLink: { ownershipPercent: 25 } });
    expect(state.writes).toEqual(['proposal', 'knowledge', 'audit', 'consume']);
  });
  it('preserves the existing four-eyes refusal without knowledge/audit writes', async () => {
    const proposal = await propose();
    const before = JSON.stringify(state.record);
    await expect(confirmUpdate({ pendingApprovalId: proposal.id, companyId: 'company-1', requireDistinctApprover: true })).rejects.toThrow();
    expect(JSON.stringify(state.record)).toBe(before); expect(state.writes).toEqual(['proposal']);
  });
  it('rejects invalid link metadata before any proposal write', async () => {
    await expect(propose({ ownershipPercent: 101 })).rejects.toThrow();
    expect(state.writes).toEqual([]);
  });
  it('keeps the legacy note-replacement update path unchanged when no companyLink was requested', async () => {
    // Existing internal contract uses lower-case domain types for this path.
    state.record.type = 'person';
    const proposal = await proposeUpdate({ knowledgeId: 'identity-1', companyId: 'company-1', requestedBy: 'proposer', updates: { metadata: { notes: 'Replacement' } } });
    state.actor = 'reviewer';
    const confirmed = await confirmUpdate({ pendingApprovalId: proposal.id, companyId: 'company-1', requireDistinctApprover: true });
    expect(confirmed.metadata).toEqual({ notes: 'Replacement' });
  });
});
