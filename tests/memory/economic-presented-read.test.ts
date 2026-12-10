import { beforeEach, expect, it, vi } from 'vitest';
import { presentEconomicSuggestion, readVerifiedEconomicPresentation } from '@/memory/economic-presented';
import { authorizedScope, hashParts, lockVerifiedEconomicDelivery } from '@/memory/economic-delivered';
import { createAuditLogWithRetry } from '@/lib/audit';
import { db } from '@/lib/db';

vi.mock('@/lib/db', () => ({ db: { $transaction: vi.fn() } }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: vi.fn() }));
vi.mock('@/memory/economic-delivered', async original => ({ ...(await original<typeof import('@/memory/economic-delivered')>()),
  authorizedScope: vi.fn(), lockVerifiedEconomicDelivery: vi.fn(), hasSeal: (row: { hash: string }) => row.hash === 'sealed' }));
const scope = { companyId: 'company', actorId: 'actor', recipientId: 'actor' };
const emissionId = `economic-suggestion-prepared:v1:${'1'.repeat(64)}`;
const source = { deliveryId: `economic-suggestion-delivered:v1:${'2'.repeat(64)}`, preparedHash: '3'.repeat(64), deliveredHash: '4'.repeat(64) };
const ns = 'economic-suggestion-presented:v1';
const id = `${ns}:${hashParts([ns, emissionId])}`;
const createdAt = new Date();
const details = { ...source, ...scope, format: 1, emissionId, candidateIds: [], presentedAt: createdAt.toISOString() };
const row = { id, entity: 'EconomicSuggestionEmission', action: 'PRESENTED', entityId: emissionId, companyId: scope.companyId,
  userId: scope.actorId, hash: 'sealed', createdAt, details: JSON.stringify(details) };
const tx = { $queryRaw: vi.fn() };
beforeEach(() => { vi.resetAllMocks(); vi.mocked(authorizedScope).mockResolvedValue(scope);
  vi.mocked(lockVerifiedEconomicDelivery).mockResolvedValue({ ...source, candidateIds: [] }); });
it.each(['valid', 'absent', 'wrong link', 'bad seal'])('reads without writing: %s', async mode => {
  tx.$queryRaw.mockResolvedValue(mode === 'absent' ? [] : [{ ...row, ...(mode === 'bad seal' ? { hash: '' } : {}),
    details: JSON.stringify({ ...details, ...(mode === 'wrong link' ? { deliveredHash: '0'.repeat(64) } : {}) }) }]);
  const result = readVerifiedEconomicPresentation(tx, emissionId);
  if (mode === 'valid') await expect(result).resolves.toMatchObject({ id, emissionId, candidateIds: [], status: 'PRESENTED' });
  else if (mode === 'absent') await expect(result).resolves.toBeNull();
  else await expect(result).rejects.toThrow();
  expect(lockVerifiedEconomicDelivery).toHaveBeenCalledWith(tx, emissionId, scope);
  expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
  expect(tx.$queryRaw.mock.calls[0][0].join('?')).toMatch(/^SELECT .* FOR SHARE$/);
  expect(createAuditLogWithRetry).not.toHaveBeenCalled(); expect(db.$transaction).not.toHaveBeenCalled();
});
const candidates = ['1', '2', '3'].map(n => `economic-suggestion-candidate:v1:${n.repeat(64)}`);
it.each([['subset', [candidates[1]]], ['undelivered', [candidates[2]]],
  ['duplicate', [candidates[0], candidates[0]]], ['reversed', [candidates[1], candidates[0]]]] as const)(
  'verifies the persisted candidate list: %s', async (mode, candidateIds) => {
    vi.mocked(lockVerifiedEconomicDelivery).mockResolvedValue({ ...source, candidateIds: candidates.slice(0, 2) });
    tx.$queryRaw.mockResolvedValue([{ ...row, details: JSON.stringify({ ...details, candidateIds }) }]);
    const result = readVerifiedEconomicPresentation(tx, emissionId);
    if (mode === 'subset') await expect(result).resolves.toMatchObject({ candidateIds });
    else await expect(result).rejects.toThrow();
    expect(tx.$queryRaw.mock.calls[0][1]).toBe(id);
    expect(createAuditLogWithRetry).not.toHaveBeenCalled();
  });
it('still acknowledges an existing identical presentation without rewriting', async () => {
  tx.$queryRaw.mockResolvedValue([row]); vi.mocked(db.$transaction).mockImplementation(async (fn: any) => fn(tx));
  await expect(presentEconomicSuggestion({ emissionId, candidateIds: [] })).resolves.toMatchObject({ id, status: 'PRESENTED' });
  expect(createAuditLogWithRetry).not.toHaveBeenCalled();
});
