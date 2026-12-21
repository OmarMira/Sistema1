import { beforeEach, describe, expect, it, vi } from 'vitest';

// Fase 3 — Reglas bancarias: applying a rule to history must verify, BEFORE
// writing, that the exact movement set the user reviewed is still the current
// match set. Comparing the total is not enough: per-movement identity (ids).

const m = vi.hoisted(() => ({
  bankRuleFindFirst: vi.fn(),
  bankTransactionFindMany: vi.fn(),
  transaction: vi.fn(),
  matchReviewedRuleCandidate: vi.fn(),
  executeSingleRuleClassificationApply: vi.fn(),
  resolveApplyAllRule: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  db: {
    bankRule: { findFirst: m.bankRuleFindFirst },
    bankTransaction: { findMany: m.bankTransactionFindMany },
    $transaction: m.transaction,
  },
}));
vi.mock('@/lib/services/apply-all-engine', () => ({
  matchReviewedRuleCandidate: m.matchReviewedRuleCandidate,
}));
vi.mock('@/lib/services/single-rule-apply.service', () => ({
  executeSingleRuleClassificationApply: m.executeSingleRuleClassificationApply,
}));
// Real-engine seam mocks (mirrors tests/services/reviewed-rule-matching.test.ts):
// the resolver/entry writers are stubbed so the REAL apply-all-engine module can
// be exercised below through vi.importActual without a database.
vi.mock('@/lib/services/rule-precedence-apply-all-resolver', () => ({
  resolveApplyAllRule: m.resolveApplyAllRule,
}));
vi.mock('@/lib/services/journal-entry.service', () => ({ JournalEntryService: {} }));
vi.mock('@/lib/fiscal-period-guard', () => ({ assertActiveFiscalPeriod: vi.fn() }));
vi.mock('fs/promises', () => { const readFile = vi.fn(async () => JSON.stringify(['SOCIO', 'OTRO'])); return { default: { readFile }, readFile }; });

import { applyReviewedRule, reviewedApplyPreview } from '@/lib/services/reviewed-activation-service';
import type { RuleRecord } from '@/lib/services/rule-precedence-import-resolver';

const companyId = 'c1';
const userId = 'u1';
const ruleId = 'rule-1';
const txExecutor = { bankRule: { findFirst: m.bankRuleFindFirst }, bankTransaction: { findMany: m.bankTransactionFindMany } };

const activeRule = {
  id: ruleId,
  name: 'Regla WALMART',
  companyId,
  priority: 5,
  conditions: [
    { field: 'description', operator: 'contains', value: 'WALMART' },
    { field: 'bankAccountId', operator: 'equals', value: 'bank-1' },
  ],
  conditionType: 'contains',
  conditionValue: 'WALMART',
  transactionDirection: 'any',
  glAccountId: 'gl-1',
  debitGlAccountId: 'gl-1',
  creditGlAccountId: 'gl-1',
  isActive: true,
};

// Synthetic movements. A+B+C and A+B+D have the SAME TOTAL (0) but differ in
// one movement: only the exact id set may distinguish them.
const tx = (id: string, amount: number) => ({ id, amount, description: `Mov ${id}` });
const reviewedSet = [tx('tx-a', -100), tx('tx-b', -50), tx('tx-c', 150)];
const changedSameTotalSet = [tx('tx-a', -100), tx('tx-b', -50), tx('tx-d', 150)];

const matchOf = (transactions: Array<{ id: string; amount: number }>) => ({
  match: {
    matchedRules: [
      {
        rule: { id: ruleId, name: activeRule.name, priority: 5 },
        txIds: transactions.map((t) => t.id),
        confidenceDistribution: { high: transactions.length, medium: 0, low: 0 },
      },
    ],
    transactions,
    totalAmount: transactions.reduce((s, t) => s + t.amount, 0),
    totalCount: transactions.length,
    remaining: 0,
  },
});

describe('applyReviewedRule — verify the exact reviewed movement set before writing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.bankRuleFindFirst.mockReset().mockResolvedValue(activeRule);
    m.bankTransactionFindMany.mockImplementation(async (query) => [
      { id: 'tx-a', date: new Date('2026-01-05') },
      { id: 'tx-b', date: new Date('2026-01-12') },
      { id: 'tx-c', date: new Date('2026-01-20') },
      { id: 'tx-d', date: new Date('2026-02-03') },
    ].filter(row => query.where.id.in.includes(row.id)));
    m.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(txExecutor));
  });

  it('rejects classify-only rules before opening an accounting transaction', async () => {
    m.bankRuleFindFirst.mockResolvedValue({ ...activeRule, postingMode: 'classify_only' });
    await expect(applyReviewedRule(companyId, ruleId, userId)).rejects.toThrow('cannot post to history');
    expect(m.transaction).not.toHaveBeenCalled();
    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
  });

  it('rejects a rule switched to classify-only after review and before writing', async () => {
    m.bankRuleFindFirst.mockResolvedValueOnce(activeRule).mockResolvedValueOnce({ ...activeRule, postingMode: 'classify_only' });
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));
    await expect(applyReviewedRule(companyId, ruleId, userId, {
      reviewedTxIds: ['tx-a', 'tx-b', 'tx-c'],
    })).rejects.toThrow('Reviewed movements changed');
    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
  });

  it('blocks the posting batch before any movement write when it contains a classify-only rule', async () => {
    const engine = await vi.importActual<typeof import('@/lib/services/apply-all-engine')>('@/lib/services/apply-all-engine');
    const updateManyAndReturn = vi.fn();
    const executor = {
      bankRule: { findMany: vi.fn().mockResolvedValue([{ id: ruleId, postingMode: 'classify_only' }]) },
      bankTransaction: { updateManyAndReturn },
    };
    await expect(engine.executeApplyAll(companyId, executor, matchOf(reviewedSet).match as never))
      .rejects.toMatchObject({ code: 'RULE_CLASSIFY_ONLY' });
    expect(updateManyAndReturn).not.toHaveBeenCalled();
  });

  it('(c) confirming an unchanged list applies exactly that list and nothing else', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));
    m.executeSingleRuleClassificationApply.mockResolvedValue({
      actualMatched: 3,
      acquiredIds: ['tx-a', 'tx-b', 'tx-c'],
    });

    const result = await applyReviewedRule(companyId, ruleId, userId, {
      reviewedTxIds: ['tx-a', 'tx-b', 'tx-c'],
    });

    expect(result.status).toBe('APPLIED');
    expect(result.appliedCount).toBe(3);
    expect(result.preview).toBeUndefined();

    expect(m.executeSingleRuleClassificationApply).toHaveBeenCalledTimes(1);
    const [executor, input] = m.executeSingleRuleClassificationApply.mock.calls[0];
    expect(executor).toBe(txExecutor);
    // Debit (negative) / credit (non-negative) split covers exactly the reviewed set.
    expect(input.debitIds).toEqual(['tx-a', 'tx-b']);
    expect(input.creditIds).toEqual(['tx-c']);
    expect(m.matchReviewedRuleCandidate).toHaveBeenCalledWith(
      expect.anything(),
      companyId,
      expect.objectContaining({ id: ruleId }),
    );
  });

  it('(d) a different list with the SAME TOTAL writes nothing and returns a fresh preview', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(changedSameTotalSet));

    const result = await applyReviewedRule(companyId, ruleId, userId, {
      reviewedTxIds: ['tx-a', 'tx-b', 'tx-c'],
    });

    // Fail closed: no writes.
    expect(result.status).toBe('STALE_PREVIEW');
    expect(result.appliedCount).toBe(0);
    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
    expect(m.transaction).not.toHaveBeenCalled();

    // A fresh preview is returned for re-review, describing the NEW set.
    expect(result.preview).toBeDefined();
    expect(result.preview?.matchedRules[0].txIds).toEqual(['tx-a', 'tx-b', 'tx-d']);
    expect(result.preview?.totalCount).toBe(3);
    expect(result.preview?.totalAmount).toBe(0);
  });

  it('preserves the previous behavior when no reviewed set is provided (Fase 1/2 flow)', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));
    m.executeSingleRuleClassificationApply.mockResolvedValue({
      actualMatched: 3,
      acquiredIds: [],
    });

    const result = await applyReviewedRule(companyId, ruleId, userId);

    expect(result.appliedCount).toBe(3);
    expect(m.executeSingleRuleClassificationApply).toHaveBeenCalledTimes(1);
  });

  it('a matching period confirms the apply (period the preview reported)', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));
    m.executeSingleRuleClassificationApply.mockResolvedValue({
      actualMatched: 3,
      acquiredIds: ['tx-a', 'tx-b', 'tx-c'],
    });

    const result = await applyReviewedRule(companyId, ruleId, userId, {
      reviewedTxIds: ['tx-a', 'tx-b', 'tx-c'],
      period: '2026-01',
    });

    expect(result.status).toBe('APPLIED');
    expect(result.appliedCount).toBe(3);
    expect(m.executeSingleRuleClassificationApply).toHaveBeenCalledTimes(1);
  });

  it('a MISMATCHED period is rejected with no writes, even when the id set is identical', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));

    await expect(
      applyReviewedRule(companyId, ruleId, userId, {
        reviewedTxIds: ['tx-a', 'tx-b', 'tx-c'],
        period: '2026-02',
      }),
    ).rejects.toThrow(/period/i);

    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
    expect(m.transaction).not.toHaveBeenCalled();
  });
});

describe('reviewedApplyPreview — exposes the concrete movement list (date, description, amount) and period', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.bankRuleFindFirst.mockReset().mockResolvedValue(activeRule);
    m.bankTransactionFindMany.mockImplementation(async (query) => [
      { id: 'tx-a', date: new Date('2026-01-05') },
      { id: 'tx-b', date: new Date('2026-01-12') },
      { id: 'tx-c', date: new Date('2026-01-20') },
      { id: 'tx-d', date: new Date('2026-02-03') },
    ].filter(row => query.where.id.in.includes(row.id)));
  });

  it('returns movements with date/description/amount and the single period covered', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));

    const preview = await reviewedApplyPreview(companyId, ruleId);

    expect(preview.movements).toEqual([
      { id: 'tx-a', date: '2026-01-05', description: 'Mov tx-a', amount: -100 },
      { id: 'tx-b', date: '2026-01-12', description: 'Mov tx-b', amount: -50 },
      { id: 'tx-c', date: '2026-01-20', description: 'Mov tx-c', amount: 150 },
    ]);
    expect(preview.period).toBe('2026-01');
    // The reviewed id list stays available for the client confirm payload.
    expect(preview.matchedRules[0].txIds).toEqual(['tx-a', 'tx-b', 'tx-c']);
    expect(m.bankTransactionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['tx-a', 'tx-b', 'tx-c'] } } }),
    );
  });

  it('a stale preview (fail closed) carries the same movements/period shape', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(changedSameTotalSet));

    const result = await applyReviewedRule(companyId, ruleId, userId, {
      reviewedTxIds: ['tx-a', 'tx-b', 'tx-c'],
    });

    expect(result.status).toBe('STALE_PREVIEW');
    expect(result.preview?.movements.map((mv) => mv.id)).toEqual(['tx-a', 'tx-b', 'tx-d']);
    expect(result.preview?.period).toBe('2026-01..2026-02');
  });
});

// ─── Fase 3c — the REAL period filter (one server-side filter, preview AND apply) ───
const januaryRange = { gte: new Date(Date.UTC(2026, 0, 1)), lt: new Date(Date.UTC(2026, 1, 1)) };

describe('Fase 3c — the optional period scopes BOTH preview and apply through ONE parsed range', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    m.bankRuleFindFirst.mockReset().mockResolvedValue(activeRule);
    m.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(txExecutor));
  });

  it('reviewedApplyPreview forwards the parsed period range to the reviewed match', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));

    await reviewedApplyPreview(companyId, ruleId, '2026-01');

    expect(m.matchReviewedRuleCandidate).toHaveBeenCalledWith(
      expect.anything(),
      companyId,
      expect.objectContaining({ id: ruleId }),
      { periodRange: januaryRange },
    );
  });

  it('an absent period leaves the reviewed match unscoped (inert when absent)', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));

    await reviewedApplyPreview(companyId, ruleId);

    expect(m.matchReviewedRuleCandidate).toHaveBeenCalledTimes(1);
    // Exactly the legacy 3-argument call: byte-identical unscoped behavior.
    expect(m.matchReviewedRuleCandidate.mock.calls[0]).toHaveLength(3);
  });

  it('a malformed period is rejected 400 before any match runs', async () => {
    await expect(reviewedApplyPreview(companyId, ruleId, 'febrero')).rejects.toMatchObject({
      statusCode: 400,
    });
    await expect(reviewedApplyPreview(companyId, ruleId, '2026-13')).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(m.matchReviewedRuleCandidate).not.toHaveBeenCalled();
  });

  it('applyReviewedRule computes the fresh match IN-RANGE (same filter as the preview)', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValue(matchOf(reviewedSet));
    m.executeSingleRuleClassificationApply.mockResolvedValue({
      actualMatched: 3,
      acquiredIds: ['tx-a', 'tx-b', 'tx-c'],
    });

    const result = await applyReviewedRule(companyId, ruleId, userId, {
      reviewedTxIds: ['tx-a', 'tx-b', 'tx-c'],
      period: '2026-01',
    });

    expect(result.status).toBe('APPLIED');
    expect(m.matchReviewedRuleCandidate).toHaveBeenCalledWith(
      expect.anything(),
      companyId,
      expect.objectContaining({ id: ruleId }),
      { periodRange: januaryRange },
    );
    // Only verified in-range ids are written.
    const [, input] = m.executeSingleRuleClassificationApply.mock.calls[0];
    expect([...input.debitIds, ...input.creditIds]).toEqual(['tx-a', 'tx-b', 'tx-c']);
  });
});

// Real apply-all-engine through its public seam (no database): the optional
// reviewed period reaches the loaded-rows query as ONE conditional date clause
// and is INERT when absent.
describe('Fase 3c — real matchReviewedRuleCandidate honors the optional reviewed-period range', () => {
  const candidate: RuleRecord = {
    id: 'draft',
    name: 'Payment',
    companyId: 'c1',
    priority: 5,
    isActive: false,
    conditionType: 'equals',
    conditionValue: 'PAYMENT',
    transactionDirection: 'debit',
    glAccountId: 'gl-1',
    debitGlAccountId: 'gl-1',
    creditGlAccountId: null,
    conditions: [
      { field: 'description', operator: 'equals', value: 'PAYMENT' },
      { field: 'bankAccountId', operator: 'equals', value: 'Bank-A' },
    ],
  };

  const row = (id: string, date: Date) => ({
    id,
    statementId: 's1',
    description: 'PAYMENT',
    status: 'unreviewed',
    amount: -10,
    date,
    updatedAt: new Date(),
    importHash: null,
    isIgnored: false,
    isReconciled: false,
    glAccountId: null,
    journalEntryId: null,
    matchedRuleId: null,
  });

  // Minimal Prisma-where interpreter for the clauses the reviewed pass emits.
  const evalWhere = (rows: ReturnType<typeof row>[], where: unknown): ReturnType<typeof row>[] => {
    if (!where || typeof where !== 'object') return rows;
    const w = where as Record<string, any>;
    if (Array.isArray(w.AND)) return w.AND.reduce((acc: ReturnType<typeof row>[], clause: unknown) => evalWhere(acc, clause), rows);
    if (w.status?.in) return rows.filter((r) => w.status.in.includes(r.status));
    if (w.statementId?.in) return rows.filter((r) => w.statementId.in.includes(r.statementId));
    if (w.date) return rows.filter((r) => (!w.date.gte || r.date >= w.date.gte) && (!w.date.lt || r.date < w.date.lt));
    return rows;
  };

  const makeReader = (rows: ReturnType<typeof row>[]) => ({
    company: { findUnique: vi.fn(async () => ({ maxApplyTransactions: 200, entityFirstMode: false })) },
    bankRule: { findMany: vi.fn(async () => []) },
    bankStatement: { findMany: vi.fn(async () => [{ id: 's1', bankAccountId: 'Bank-A' }]) },
    bankTransaction: { findMany: vi.fn(async ({ where }: { where?: unknown }) => evalWhere(rows, where)) },
    pendingApproval: { findMany: vi.fn(async () => []) },
    entityContext: { findMany: vi.fn(async () => []) },
  });

  beforeEach(() => {
    m.resolveApplyAllRule.mockImplementation(async (tx: { description: string }, rules: RuleRecord[]) => {
      const winner = rules.find((r) => r.id === (tx.description === 'PAYMENT' ? 'draft' : 'other'));
      return winner ? { matchedRuleId: winner.id, resolvedRule: winner } : { matchedRuleId: null, resolvedRule: null };
    });
  });

  it('scopes the match to the requested period: a January request NEVER matches February rows', async () => {
    const engine = await vi.importActual<typeof import('@/lib/services/apply-all-engine')>(
      '@/lib/services/apply-all-engine',
    );
    const reader = makeReader([row('jan-tx', new Date('2026-01-05')), row('feb-tx', new Date('2026-02-03'))]);

    const result = await engine.matchReviewedRuleCandidate(
      reader as never,
      'c1',
      candidate,
      { periodRange: januaryRange },
    );

    expect(result.match.transactions.map((t) => t.id)).toEqual(['jan-tx']);
    expect(result.match.totalCount).toBe(1);
    // The range reached the loaded-rows query as a date clause.
    const where = reader.bankTransaction.findMany.mock.calls[0][0].where;
    const whereJson = JSON.stringify(where);
    expect(whereJson).toContain('"date"');
    expect(whereJson).toContain('2026-01-01');
  });

  it('is INERT when no period is requested: same rows matched, no date clause in the query', async () => {
    const engine = await vi.importActual<typeof import('@/lib/services/apply-all-engine')>(
      '@/lib/services/apply-all-engine',
    );
    const reader = makeReader([row('jan-tx', new Date('2026-01-05')), row('feb-tx', new Date('2026-02-03'))]);

    const result = await engine.matchReviewedRuleCandidate(reader as never, 'c1', candidate);

    expect(result.match.transactions.map((t) => t.id)).toEqual(['jan-tx', 'feb-tx']);
    const where = reader.bankTransaction.findMany.mock.calls[0][0].where;
    expect(JSON.stringify(where)).not.toContain('"date"');
  });
});
