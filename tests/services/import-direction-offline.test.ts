import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryAdapter } from '@/memory/adapter';

const m = vi.hoisted(() => ({
  bankRules: vi.fn(), entities: vi.fn(), items: vi.fn(), insert: vi.fn(), rule: vi.fn(), consult: vi.fn(), evidence: vi.fn(),
  journal: vi.fn(), trace: vi.fn(), approval: vi.fn(), parse: vi.fn(), shadow: vi.fn(),
  statement: vi.fn(), audit: vi.fn(), readTransactions: vi.fn(), fetch: vi.fn(), committed: vi.fn(),
}));
vi.mock('@/lib/db', () => {
  const db = {
    company: { findUnique: vi.fn().mockResolvedValue(null) },
    companyKnowledge: { findMany: m.entities }, memoryItem: { findMany: m.items },
    bankAccount: { findFirst: vi.fn().mockResolvedValue({ id: 'bank', accountNo: 'synthetic', glAccountId: 'bank-gl' }) },
    bankRule: { findMany: m.bankRules },
    bankStatement: { findFirst: vi.fn().mockResolvedValue(null), create: m.statement, findMany: vi.fn().mockResolvedValue([]) },
    bankTransaction: { findMany: m.readTransactions, createMany: m.insert },
    pendingApproval: { create: m.approval }, ruleExecutionAudit: { createMany: m.audit },
  };
  return { db: { ...db, $transaction: vi.fn(async (fn: Function) => {
    const result = await fn(db);
    m.committed();
    return result;
  }) } };
});
vi.mock('@/memory/classification-knowledge', async (original) => ({
  ...await original<typeof import('@/memory/classification-knowledge')>(),
  recordRuleExecutionEvidence: m.evidence,
}));
vi.mock('@/lib/ofx-parser', () => ({ parseOFX: m.parse }));
vi.mock('@/lib/pdf-processor', () => ({ parsePDFAsync: vi.fn() }));
vi.mock('@/lib/services/bank-profile-proposal.service', () => ({ createBankProfileProposal: vi.fn(), resolveApprovedBankProfile: vi.fn() }));
vi.mock('@/lib/services/journal-entry.service', () => ({ JournalEntryService: { createFromBankTransaction: m.journal, recalculateBalance: vi.fn() } }));
vi.mock('@/lib/services/rule-precedence-import-resolver', () => ({
  resolveImportRule: m.rule,
  consultActiveImportRule: m.consult,
}));
vi.mock('@/lib/final-decision-trace', () => ({ recordFinalDecisionTrace: m.trace }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: vi.fn() }));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));
vi.mock('@/lib/services/rule-precedence-shadow', () => ({
  isRulePrecedenceShadowEnabled: () => true, toRulePrecedenceRule: (rule: unknown) => rule,
  runShadowComparison: m.shadow, accumulateShadowSummary: (summary: unknown) => summary,
  persistShadowSummaryBestEffort: vi.fn(), createEmptyShadowImportSummary: () => ({}),
}));
vi.mock('@/lib/rule-engine/flag', () => ({ isOperationalPolicyImportObservationEnabled: () => false, getEngineMode: () => 'v2' }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { ImportService, resolveImportDecision } from '@/lib/services/import.service';

const pending = { source: 'pending', glAccountId: null, matchedRuleId: null };
const fallback = { source: 'rule_engine', glAccountId: 'fallback-gl', matchedRuleId: 'rule' };
const ke = (glAccountId: string) => ({ source: 'ke', glAccountId, matchedRuleId: null });
const error = { source: 'ke_error', glAccountId: null, matchedRuleId: null };
const item = (direction: unknown, glAccountId: string, confidence = 'certain') => ({
  id: glAccountId, status: 'active', confidence, sourceAuthor: 'human', sourceName: 'correction',
  content: JSON.stringify({ entityId: 'entity', direction, glAccountId, source: 'user_correction' }),
});
const pattern = (direction: string, glAccountId: string, confidence = 'certain') => ({
  ...item(direction, glAccountId, confidence),
  sourceAuthor: 'human',
  sourceName: 'pattern_authorization',
  content: JSON.stringify({ companyId: 'company', entityId: 'entity', direction, glAccountId,
    segments: [{ kind: 'stable', value: 'synthetic' }], observationIds: ['observation'],
    sourceCandidateId: 'candidate', authorizedBy: 'human', authorizedAt: '2026-01-01T00:00:00Z' }),
});
let read: ReturnType<typeof vi.fn>;
let mutate: ReturnType<typeof vi.fn>;
let adapter: MemoryAdapter;
let rule: ReturnType<typeof vi.fn>;
function seed(exact: unknown[] = [], structural: unknown[] = []) {
  read.mockImplementation(async (_company: string, type: string) =>
    type === 'classification' ? exact : structural);
  m.items.mockImplementation(async ({ where }: { where: { type: string } }) =>
    where.type === 'classification' ? exact : structural);
}
const decide = (direction?: unknown) => resolveImportDecision(adapter, 'company', 'Synthetic', rule, direction as 'debit');

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', m.fetch.mockRejectedValue(new Error('Network forbidden')));
  m.entities.mockResolvedValue([{ id: 'entity', canonicalName: 'Synthetic', aliases: [] }]);
  read = vi.fn().mockResolvedValue([]);
  mutate = vi.fn(() => { throw new Error('Unexpected memory mutation'); });
  adapter = { getByType: read, record: mutate, update: mutate, updateConfidence: mutate } as unknown as MemoryAdapter;
  rule = vi.fn().mockResolvedValue({ glAccountId: 'fallback-gl', matchedRuleId: 'rule' });
  m.rule.mockResolvedValue({ glAccountId: null, matchedRuleId: null });
  m.consult.mockResolvedValue({
    engineMode: 'v2',
    status: 'no_match',
    matchedRuleId: null,
    glAccountId: null,
    evidence: { candidateRuleIds: [], reason: 'no_match' },
  });
  m.items.mockResolvedValue([]);
  m.bankRules.mockResolvedValue([{ id: 'rule', conditions: null }]);
  m.statement.mockResolvedValue({ id: 'statement' });
  m.readTransactions.mockResolvedValue([]);
  m.shadow.mockReturnValue({ ok: false });
  m.audit.mockResolvedValue({});
});

describe('direction-scoped import classification', () => {
  it.each(['debit', 'credit'] as const)('selects the correct %s account for the same entity', async (direction) => {
    seed([item('debit', 'debit-gl'), item('credit', 'credit-gl')]);
    expect(await decide(direction)).toEqual(ke(`${direction}-gl`));
    expect(rule).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });
  it.each(['debit', 'credit'] as const)('excludes opposite exact and structural treatments for %s', async (direction) => {
    const opposite = direction === 'debit' ? 'credit' : 'debit';
    seed([item(opposite, 'wrong-gl')], [pattern(opposite, 'wrong-pattern-gl')]);
    expect(await decide(direction)).toEqual(fallback);
    expect(rule).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
  });
  it.each(['debit', 'credit'] as const)('forwards %s into structural fallback', async (direction) => {
    seed([], [pattern('debit', 'debit-gl'), pattern('credit', 'credit-gl')]);
    expect(await decide(direction)).toEqual(ke(`${direction}-gl`));
    expect(rule).not.toHaveBeenCalled();
  });
  it.each(['exact', 'structural'])('retains intentional stored any compatibility: %s', async (kind) => {
    seed(kind === 'exact' ? [item('any', 'any-gl')] : [], kind === 'structural' ? [pattern('any', 'any-gl')] : []);
    expect(await decide('debit')).toEqual(ke('any-gl'));
    expect(rule).not.toHaveBeenCalled();
  });
  it.each([undefined, null, '', 'any', 'mixed', 0, -0, NaN, Infinity, -Infinity])('unknown direction %s is pending before reads or fallback', async (direction) => {
    seed([item('any', 'unsafe-gl')]);
    expect(await decide(direction)).toEqual(pending);
    expect(m.entities).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(rule).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
    expect(m.fetch).not.toHaveBeenCalled();
  });
  it.each(['certain', 'tentative', 'uncertain'])('preserves exact confidence %s authority boundary', async (confidence) => {
    seed([item('debit', 'exact-gl', confidence)], [pattern('debit', 'pattern-gl')]);
    expect(await decide('debit')).toEqual(confidence === 'certain' ? ke('exact-gl') : fallback);
    expect(read).toHaveBeenCalledTimes(1);
    expect(rule).toHaveBeenCalledTimes(confidence === 'certain' ? 0 : 1);
  });
  it.each(['certain', 'tentative', 'uncertain'])('preserves structural confidence %s authority boundary', async (confidence) => {
    seed([], [pattern('debit', 'pattern-gl', confidence)]);
    expect(await decide('debit')).toEqual(confidence === 'certain' ? ke('pattern-gl') : fallback);
  });
  it.each(['identity', 'lookup', 'ambiguous', 'structural'])('preserves known-direction %s errors without fallback', async (failure) => {
    seed(failure === 'ambiguous' ? [item('debit', 'a'), item('debit', 'b')] : [], failure === 'structural' ? [{ status: 'active', content: '{' }] : []);
    if (failure === 'identity') m.entities.mockRejectedValue(new Error('synthetic failure'));
    if (failure === 'lookup') read.mockRejectedValue(new Error('synthetic failure'));
    expect(await decide('debit')).toEqual(error);
    expect(rule).not.toHaveBeenCalled();
    expect(mutate).not.toHaveBeenCalled();
  });
});

describe('production import path (synthetic transaction mocks, not PostgreSQL)', () => {
  const run = async (amount: number) => {
    m.parse.mockReturnValue({ bankName: 'Synthetic', transactions: [{ date: new Date('2026-01-01'), description: 'Synthetic', amount }] });
    return ImportService.importFile({ companyId: 'company', bankAccountId: 'bank', fileName: 'synthetic.ofx', extension: 'ofx', buffer: Buffer.from('synthetic'), content: 'synthetic', userId: 'human' });
  };

  function seedMatchedRuleForAudit() {
    m.readTransactions.mockImplementation(async ({ where }) =>
      where?.matchedRuleId ? [{ id: 'synthetic-tx', matchedRuleId: 'rule' }] : []);
  }

  it('preserves the account of a classify-only rule without posting a journal', async () => {
    m.bankRules.mockResolvedValue([{ id: 'rule', conditions: null, postingMode: 'classify_only' }]);
    m.rule.mockResolvedValue({ glAccountId: 'fallback-gl', matchedRuleId: 'rule' });
    m.consult.mockResolvedValue({ engineMode: 'v2', status: 'matched', matchedRuleId: 'rule', glAccountId: 'fallback-gl', evidence: { candidateRuleIds: ['rule'] } });
    m.readTransactions.mockImplementation(async ({ where }) => {
      if (where?.matchedRuleId) return [{ id: 'synthetic-tx', matchedRuleId: 'rule' }];
      if (!where?.glAccountId) return [];
      const tx = m.insert.mock.calls[0]?.[0].data[0];
      return tx?.glAccountId ? [{ ...tx, id: 'synthetic-tx' }] : [];
    });
    const result = await run(-12);
    expect(m.insert.mock.calls[0][0].data[0]).toMatchObject({ glAccountId: 'fallback-gl', matchedRuleId: 'rule' });
    expect(m.journal).not.toHaveBeenCalled();
    // One rule matched for reporting; no journal entry was created.
    expect(result.autoCategorizedCount).toBe(1);
  });

  it('records the productive rule match before the import commits', async () => {
    seedMatchedRuleForAudit();
    m.audit.mockImplementationOnce(async () => {
      expect(m.insert).toHaveBeenCalledTimes(1);
      expect(m.committed).not.toHaveBeenCalled();
      return { count: 1 };
    });
    await run(-12);
    expect(m.committed).toHaveBeenCalledTimes(1);
    expect(m.audit).toHaveBeenCalledExactlyOnceWith({
      data: [expect.objectContaining({
        companyId: 'company', transactionId: 'synthetic-tx', result: 'MATCHED', winnerRuleId: 'rule',
      })],
    });
  });

  it('does not commit the import if the productive rule audit fails', async () => {
    seedMatchedRuleForAudit();
    const failure = new Error('Synthetic rule audit failure');
    m.audit.mockRejectedValueOnce(failure);
    await expect(run(-12)).rejects.toBe(failure);
    expect(m.insert).toHaveBeenCalledTimes(1);
    expect(m.committed).not.toHaveBeenCalled();
  });
  it.each([-12, 12])('forwards signed amount %s to the real lookup', async (amount) => {
    seed([item('debit', 'debit-gl'), item('credit', 'credit-gl')]);
    const result = await run(amount);
    expect(result).toMatchObject({ transactionCount: 1, autoCategorizedCount: 0 });
    expect(result).not.toHaveProperty('rejectedRows');
    expect(m.insert.mock.calls[0][0].data[0]).toMatchObject({ amount, glAccountId: amount < 0 ? 'debit-gl' : 'credit-gl', matchedRuleId: null });
    expect(m.consult).toHaveBeenCalledOnce();
    expect(m.rule).not.toHaveBeenCalled();
    expect(m.evidence).not.toHaveBeenCalled();
  });
  it.each([-12, 12])('records accurate directional rule evidence for %s', async (amount) => {
    await run(amount);
    expect(m.rule).toHaveBeenCalledOnce();
    expect(m.evidence).toHaveBeenCalledWith(expect.anything(), 'company', expect.objectContaining({ kind: 'RULE_NOT_MATCHED', direction: amount < 0 ? 'debit' : 'credit' }));
  });
  it.each([NaN, Infinity, -Infinity])('rejects invalid financial amount %s before persistence', async (amount) => {
    await expect(run(amount)).rejects.toThrow('El importe del movimiento debe ser un número finito.');
    for (const fn of [m.insert, m.statement, m.entities, m.rule, m.evidence, m.approval, m.journal, m.fetch]) expect(fn).not.toHaveBeenCalled();
  });
  it.each([0, -0])('keeps zero %s imported but pending, without classification side effects', async (amount) => {
    seed([item('any', 'unsafe-gl')]);
    const result = await run(amount);
    expect(result).toMatchObject({ transactionCount: 1, autoCategorizedCount: 0, duplicatesSkipped: 0 });
    expect(result).not.toHaveProperty('rejectedRows');
    expect(m.insert.mock.calls[0][0].data).toEqual([expect.objectContaining({ amount, glAccountId: null, matchedRuleId: null })]);
    expect(m.entities).not.toHaveBeenCalled();
    expect(m.items).not.toHaveBeenCalled();
    for (const fn of [m.rule, m.evidence, m.shadow, m.approval, m.trace, m.audit, m.journal, m.fetch]) expect(fn).not.toHaveBeenCalled();
  });
  it('leaves a valid nonzero no-account result unclassified and unposted', async () => {
    const result = await run(-12);
    expect(result.autoCategorizedCount).toBe(0);
    expect(m.insert.mock.calls[0][0].data[0]).toMatchObject({ glAccountId: null, matchedRuleId: null });
    expect(m.rule).toHaveBeenCalledOnce();
    for (const fn of [m.approval, m.trace, m.audit, m.journal, m.fetch]) expect(fn).not.toHaveBeenCalled();
    expect(m.readTransactions).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ glAccountId: { not: null }, journalEntryId: null }) }));
  });
});
