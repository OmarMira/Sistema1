import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ identities: vi.fn(), lock: vi.fn(), save: vi.fn(), memory: vi.fn(), rule: vi.fn() }));
vi.mock('@/lib/db', () => {
  const client: Record<string, any> = { companyKnowledge: { findMany: mocks.identities }, $queryRaw: mocks.lock,
    bankRule: { create: mocks.rule, update: mocks.rule, findMany: vi.fn() } };
  client.$transaction = vi.fn(async (run: any) => run(client));
  return { db: client };
});
vi.mock('@/lib/services/entity-context-service', () => ({ saveContext: mocks.save }));
vi.mock('@/memory/classification-knowledge', () => ({ createAdapter: vi.fn(() => ({})), recordEntityRoleKnowledge: mocks.memory }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }));
import { classifyEntity } from '@/lib/services/entity-classifier';
beforeEach(() => {
  vi.clearAllMocks(); mocks.lock.mockResolvedValue([{ id: 'company-1' }]);
  mocks.identities.mockResolvedValue([{ id: 'identity-1', companyId: 'company-1', canonicalName: 'Canonical Example', aliases: ['Bank Alias'], status: 'active', source: 'company_knowledge', mergedIntoId: null }]);
  mocks.save.mockImplementation(async (data: any) => ({ id: 'context-1', pattern: data.pattern, role: data.role, roles: null }));
  mocks.memory.mockResolvedValue({ status: 'OK' });
});
const input = { companyId: 'company-1', pattern: 'Bank Alias', role: 'SOCIO', source: 'user' as const, userId: 'actor-1', entityId: 'identity-1', createRule: false };
describe('explicit canonical identity binding in relationship review', () => {
  it('saves the canonical projection and attaches the selected identity to role memory without a rule', async () => {
    await classifyEntity(input);
    expect(mocks.lock).toHaveBeenCalledTimes(1);
    expect(mocks.identities).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: 'company-1', status: 'active' } }));
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ pattern: 'Canonical Example', role: 'SOCIO' }), expect.anything());
    expect(mocks.memory).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ entityId: 'identity-1', source: 'user_confirmed', actor: 'actor-1' }));
    expect(mocks.rule).not.toHaveBeenCalled();
  });
  it('rejects missing or foreign identities before any context, memory or rule writes', async () => {
    mocks.identities.mockResolvedValue([]);
    await expect(classifyEntity(input)).rejects.toThrow('Identity must be confirmed for this company');
    expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.memory).not.toHaveBeenCalled(); expect(mocks.rule).not.toHaveBeenCalled();
  });
  it.each(['ai', 'archived', 'merged', 'foreign', 'ambiguous', 'wrong-name', 'company-missing'])('rejects %s identity evidence before any writes', async variant => {
    const row = { id: 'identity-1', companyId: 'company-1', canonicalName: 'Canonical Example', aliases: ['Bank Alias'], status: 'active', source: 'company_knowledge', mergedIntoId: null as string | null };
    if (variant === 'ai') row.source = 'ai';
    if (variant === 'archived') row.status = 'archived';
    if (variant === 'merged') row.mergedIntoId = 'target';
    if (variant === 'foreign') row.companyId = 'other-company';
    if (variant === 'wrong-name') row.aliases = ['Different Alias'];
    if (variant === 'company-missing') mocks.lock.mockResolvedValue([]);
    mocks.identities.mockResolvedValue(variant === 'ambiguous' ? [row, { ...row, id: 'other-identity' }] : [row]);
    await expect(classifyEntity(input)).rejects.toThrow('Identity must be confirmed for this company');
    expect(mocks.save).not.toHaveBeenCalled(); expect(mocks.memory).not.toHaveBeenCalled(); expect(mocks.rule).not.toHaveBeenCalled();
  });

  it.each(['ERROR', 'throw'])('does not report identity-bound success on memory %s', async mode => {
    if (mode === 'ERROR') mocks.memory.mockResolvedValueOnce({ status: 'ERROR', error: 'Role memory unavailable' });
    else mocks.memory.mockRejectedValueOnce(new Error('Role memory unavailable'));
    await expect(classifyEntity(input)).rejects.toThrow('Role memory unavailable');
    expect(mocks.rule).not.toHaveBeenCalled();
  });

  it('retains the previous name-only path and null identity memory pointer when no identity was supplied', async () => {
    await classifyEntity({ ...input, entityId: undefined });
    expect(mocks.lock).not.toHaveBeenCalled(); expect(mocks.identities).not.toHaveBeenCalled();
    expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({ pattern: 'Bank Alias' }), expect.anything());
    expect(mocks.memory).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ entityId: null }));
  });
});
