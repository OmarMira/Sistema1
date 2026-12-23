import { computeReviewedSnapshot } from '@/lib/services/reviewed-activation-service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Fase 3 — Reglas bancarias: the REAL "Aplicar al historial" button route
// (POST /api/bank-rules/[id]/apply) must enforce exact-set verification. The
// route is tested as a plain function (Next route handlers are functions),
// with the auth session and the database mocked — synthetic data only.
//
// Contract under test:
//  (a) identical reviewed list + same period → appliedCount = matched list;
//      writes happen ONLY for those ids;
//  (b) different list with the SAME TOTAL → zero writes, HTTP 200 with a
//      fresh preview (status 'STALE_PREVIEW');
//  (c) request WITHOUT the reviewed list (like the old button sent) →
//      rejected with NO writes (the old unverified path is dead);
//  (d) same reviewed list but MISMATCHED period → rejected with NO writes.
//
// Fase 3c — the REAL period filter: the user's picked month shapes the very
// FIRST preview and the verified writes through ONE server-side filter.
//  (e) two matching movements (one January, one February); the user picks
//      January → the PREVIEW shows ONLY January (February absent from the
//      very first render); confirming applies ONLY that movement;
//  (f) the January list changes before confirm → NO writes + a fresh
//      January-scoped preview for re-review (February never re-enters);
//  (g) February selection is symmetric;
//  (h) (a)-(d) keep passing. SEMANTIC SHIFT (documented, still fail-closed
//      with zero writes): (b)'s fresh preview is now January-scoped — the
//      confirm's period scopes the fresh match, so February's t3 never
//      re-enters the re-review list. (d) keeps its 409.

const m = vi.hoisted(() => ({
  context: vi.fn(),
  role: vi.fn(),
  entitlement: vi.fn(),
  find: vi.fn(),
  findTx: vi.fn(),
  transaction: vi.fn(),
  audit: vi.fn(),
  matchReviewedRuleCandidate: vi.fn(),
  executeSingleRuleClassificationApply: vi.fn(),
  fiscalPeriodFindFirst: vi.fn(),
}));

vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: m.context }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: m.role }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: m.entitlement }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: m.audit }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn() } }));
vi.mock('@/lib/services/apply-all-engine', () => ({
  matchReviewedRuleCandidate: m.matchReviewedRuleCandidate,
}));
vi.mock('@/lib/services/single-rule-apply.service', () => ({
  executeSingleRuleClassificationApply: m.executeSingleRuleClassificationApply,
}));

vi.mock('@/lib/db', () => ({
  db: {
    bankRule: { findFirst: m.find },
    bankTransaction: { findMany: m.findTx },
    fiscalPeriod: { findFirst: m.fiscalPeriodFindFirst },
    $transaction: m.transaction,
  },
}));

import { POST as apply } from '@/app/api/bank-rules/[id]/apply/route';
import { POST as applyPreview } from '@/app/api/bank-rules/[id]/apply-preview/route';

const ruleId = 'r1';
const companyId = 'c1';
const date = new Date('2026-01-01');
const activeRule = {
  id: ruleId,
  companyId,
  name: 'Regla WALMART',
  isActive: true,
  priority: 10,
  conditions: [
    { field: 'description', operator: 'contains', value: 'WALMART' },
    { field: 'bankAccountId', operator: 'equals', value: 'Bank-A' },
  ],
  conditionType: 'contains',
  conditionValue: 'WALMART',
  transactionDirection: 'any',
  glAccountId: 'gl-1',
  debitGlAccountId: 'gl-1',
  creditGlAccountId: 'gl-1',
  createdAt: date,
  updatedAt: date,
};

// Synthetic movements with calendar dates. Fase 3c — the match set is
// period-scoped: t1/t2 (and t4) are January, t3 is February. The review
// showed t1+t2 (period 2026-01); the changed set t1+t3 keeps the SAME TOTAL
// (-50) but a different movement.
const reviewedIds = ['t1', 't2'];
const januaryRange = { gte: new Date(Date.UTC(2026, 0, 1)), lt: new Date(Date.UTC(2026, 1, 1)) };
const februaryRange = { gte: new Date(Date.UTC(2026, 1, 1)), lt: new Date(Date.UTC(2026, 2, 1)) };
const janRow = { id: 't1', amount: -100, description: 'WALMART compra', date: new Date('2026-01-05') };
const janRow2 = { id: 't2', amount: 50, description: 'WALMART devolución', date: new Date('2026-01-20') };
const febRow = { id: 't3', amount: 50, description: 'WALMART nueva compra', date: new Date('2026-02-03') };
const janNewRow = { id: 't4', amount: -30, description: 'WALMART enero adicional', date: new Date('2026-01-25') };
let currentSet = [janRow, janRow2];

// The mocked engine honours the optional reviewed-period range EXACTLY like
// the real one: rows outside the range never enter the match.
const inRange = (row: { date: Date }, range?: { gte: Date; lt: Date }) =>
  !range || (row.date >= range.gte && row.date < range.lt);
const txDates = [
  { id: 't1', date: new Date('2026-01-05') },
  { id: 't2', date: new Date('2026-01-20') },
  { id: 't3', date: new Date('2026-02-03') },
  { id: 't4', date: new Date('2026-01-25') },
];

const matchOf = (transactions: Array<{ id: string; amount: number; description: string }>) => ({
  match: {
    matchedRules: [
      {
        rule: { id: ruleId, name: activeRule.name, priority: 10 },
        txIds: transactions.map((t) => t.id),
        confidenceDistribution: { high: transactions.length, medium: 0, low: 0 },
      },
    ],
    transactions,
    totalAmount: transactions.reduce((s, t) => s + t.amount, 0),
    totalCount: transactions.length,
    remaining: 0,
  },
  snapshot: {},
});

const req = (body: { reviewedTxIds?: string[]; period?: string; previewSnapshot?: string | null }) => {
  const snapshot = body.previewSnapshot === undefined
    ? computeReviewedSnapshot(companyId, ruleId, body.period ?? null,
        [janRow, janRow2, febRow, janNewRow].filter(row => body.reviewedTxIds?.includes(row.id))
          .map(row => ({ ...row, date: row.date.toISOString().slice(0,10) })), activeRule)
    : body.previewSnapshot;
  return new NextRequest('http://localhost/api/bank-rules/r1/apply', {
    method: 'POST',
    body: JSON.stringify({ ...body, previewSnapshot: snapshot }),
    headers: { 'Content-Type': 'application/json' },
  });
};
const params = Promise.resolve({ id: ruleId });
const previewParams = Promise.resolve({ id: ruleId });

beforeEach(() => {
  vi.resetAllMocks();
  m.context.mockReturnValue({ companyId, userId: 'u1' });
  m.role.mockResolvedValue(undefined);
  m.entitlement.mockResolvedValue(undefined);
  m.find.mockResolvedValue(activeRule);
  m.findTx.mockImplementation(async ({ where }: any) => {
    const ids: string[] = where.id.in;
    return txDates.filter((t) => ids.includes(t.id));
  });
  m.transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn({ bankRule: { findFirst: m.find }, bankTransaction: { findMany: m.findTx }, fiscalPeriod: { findFirst: m.fiscalPeriodFindFirst } }));
  m.audit.mockResolvedValue(undefined);
  // The reviewed apply asserts the active fiscal period before writing (the
  // same guard as the single-rule path). A null row means the locked-period
  // lookup found nothing → the period is OPEN, so nothing is blocked here.
  m.fiscalPeriodFindFirst.mockResolvedValue(null);
  currentSet = [janRow, janRow2];
  m.matchReviewedRuleCandidate.mockImplementation(
    async (
      _reader: unknown,
      _companyId: unknown,
      _candidate: unknown,
      opts?: { periodRange?: { gte: Date; lt: Date } },
    ) => {
      const scoped = currentSet.filter((row) => inRange(row, opts?.periodRange));
      return matchOf(scoped.map(({ date: _date, ...rest }) => rest));
    },
  );
  m.executeSingleRuleClassificationApply.mockImplementation(
    async (_tx: unknown, input: { debitIds: string[]; creditIds: string[] }) => ({
      actualMatched: input.debitIds.length + input.creditIds.length,
      acquiredIds: [...input.debitIds, ...input.creditIds],
    }),
  );
});

describe('POST /api/bank-rules/[id]/apply — exact-set verification (reviewed "Aplicar al historial")', () => {
  it('(a) identical reviewed list and same period applies exactly that list', async () => {
    const res = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01' }), { params });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('APPLIED');
    expect(body.appliedCount).toBe(2);

    // Writes happen ONLY for the reviewed ids, split by sign.
    expect(m.executeSingleRuleClassificationApply).toHaveBeenCalledTimes(1);
    const [, input] = m.executeSingleRuleClassificationApply.mock.calls[0];
    expect(input.debitIds).toEqual(['t1']);
    expect(input.creditIds).toEqual(['t2']);
    expect([...input.debitIds, ...input.creditIds].sort()).toEqual([...reviewedIds].sort());

    expect(input.reviewedPeriod).toBe('2026-01');
  });

  it('refuses when the reviewed set changes at the transaction boundary', async () => {
    m.matchReviewedRuleCandidate.mockResolvedValueOnce(matchOf([janRow, janRow2]));
    currentSet = [janRow, janNewRow];
    const res = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01' }), { params });
    expect(res.status).toBe(409);
    expect(m.transaction.mock.calls[0][1]).toMatchObject({ isolationLevel: 'Serializable' });
    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('throws inside the transaction before reporting success if only part of the reviewed set is acquired', async () => {
    m.executeSingleRuleClassificationApply.mockResolvedValueOnce({ actualMatched: 1, acquiredIds: ['t1'] });
    const res = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01' }), { params });
    expect(res.status).toBe(409);
    expect(m.executeSingleRuleClassificationApply).toHaveBeenCalledOnce();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it.each([{ amount: -101 }, { description: 'same ID updated description' }])(
    'returns a fresh preview if an existing movement changed before POST',
    async mutation => {
      currentSet = [{ ...janRow, ...mutation }, janRow2];
      const res = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01' }), { params });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ status: 'STALE_PREVIEW', appliedCount: 0 });
      expect(m.transaction).not.toHaveBeenCalled();
    },
  );

  it('returns a fresh preview for a date change within the same reviewed month', async () => {
    m.findTx.mockImplementation(async ({ where }) =>
      txDates.filter(row => where.id.in.includes(row.id)).map(row =>
        row.id === 't1' ? { ...row, date: new Date('2026-01-06') } : row),
    );
    const res = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01' }), { params });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'STALE_PREVIEW', appliedCount: 0 });
    expect(m.transaction).not.toHaveBeenCalled();
  });

  it.each([{ debitGlAccountId: 'ordinary-debit-edit' }, { creditGlAccountId: 'ordinary-credit-edit' }])(
    'rejects a confirmation after editing either destination account',
    async edit => {
      const p = await applyPreview(req({ period: '2026-01' }), { params: previewParams });
      const reviewed = await p.json();
      m.find.mockResolvedValue({ ...activeRule, ...edit });
      const result = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01', previewSnapshot: reviewed.previewSnapshot }), { params });
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ status: 'STALE_PREVIEW', appliedCount: 0 });
      expect(m.transaction).not.toHaveBeenCalled();
    },
  );

  it('rejects a changed fallback destination when the rule has no separate debit or credit account', async () => {
    const legacy = { ...activeRule, debitGlAccountId: null, creditGlAccountId: null };
    m.find.mockResolvedValue(legacy);
    const p = await applyPreview(req({ period: '2026-01' }), { params: previewParams });
    const reviewed = await p.json();
    m.find.mockResolvedValue({ ...legacy, glAccountId: 'ordinary-base-edit' });
    const result = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01', previewSnapshot: reviewed.previewSnapshot }), { params });
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ status: 'STALE_PREVIEW', appliedCount: 0 });
    expect(m.transaction).not.toHaveBeenCalled();
  });

  it('rejects without a snapshot even when IDs and period are valid', async () => {
    const res = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01', previewSnapshot: null }), { params });
    expect(res.status).toBe(400);
    expect(m.transaction).not.toHaveBeenCalled();
  });

  it('(b) different list with the SAME TOTAL writes nothing and returns a fresh preview with HTTP 200', async () => {
    currentSet = [janRow, febRow];

    const res = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-01' }), { params });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('STALE_PREVIEW');
    expect(body.appliedCount).toBe(0);

    // Fail closed: no writes at all.
    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
    expect(m.transaction).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();

    // Fase 3c semantic shift (documented, still fail-closed): the confirmed
    // period scopes the fresh match, so the re-review preview shows ONLY the
    // in-range January movements — February's t3 never re-enters the review.
    expect(body.preview).toBeDefined();
    expect(body.preview.totalCount).toBe(1);
    expect(body.preview.totalAmount).toBe(-100);
    expect(body.preview.matchedRules[0].txIds).toEqual(['t1']);
    expect(body.preview.movements).toEqual([
      { id: 't1', date: '2026-01-05', description: 'WALMART compra', amount: -100 },
    ]);
    expect(body.preview.period).toBe('2026-01');
  });

  it('(c) request WITHOUT the reviewed list is rejected with NO writes (old unverified path is dead)', async () => {
    const res = await apply(req({}), { params });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBeTruthy();

    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
    expect(m.transaction).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('(d) same reviewed list but MISMATCHED period is rejected with NO writes', async () => {
    const res = await apply(req({ reviewedTxIds: reviewedIds, period: '2026-02' }), { params });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toBeTruthy();

    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
    expect(m.transaction).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });

  it('(e) picking January shapes the FIRST preview (February absent) and confirming applies ONLY January — zero February writes', async () => {
    // Two matching movements: one January, one February. The user picks enero.
    currentSet = [janRow, febRow];

    // The FIRST preview request already carries the chosen period.
    const pre = await applyPreview(req({ period: '2026-01' }), { params: previewParams });
    expect(pre.status).toBe(200);
    const preBody = await pre.json();
    // February absent from the very first render.
    expect(preBody.movements.map((mv: { id: string }) => mv.id)).toEqual(['t1']);
    expect(preBody.period).toBe('2026-01');
    expect(preBody.totalCount).toBe(1);
    expect(preBody.totalAmount).toBe(-100);
    // The engine received the parsed January range.
    expect(m.matchReviewedRuleCandidate.mock.calls[0][3]).toEqual({ periodRange: januaryRange });

    // Confirming applies ONLY the reviewed January movement.
    const res = await apply(req({ reviewedTxIds: ['t1'], period: '2026-01' }), { params });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('APPLIED');
    expect(body.appliedCount).toBe(1);
    expect(m.executeSingleRuleClassificationApply).toHaveBeenCalledTimes(1);
    const [, input] = m.executeSingleRuleClassificationApply.mock.calls[0];
    expect(input.debitIds).toEqual(['t1']);
    expect(input.creditIds).toEqual([]);
    // Zero February writes: t3 appears in no write list.
    expect([...input.debitIds, ...input.creditIds]).not.toContain('t3');
    expect(input.reviewedPeriod).toBe('2026-01');
  });

  it('(f) January list changes before confirm → NO writes + fresh January-scoped preview for re-review', async () => {
    currentSet = [janRow, febRow];
    await applyPreview(req({ period: '2026-01' }), { params: previewParams });

    // A new January matching row appears before the user confirms.
    currentSet = [janRow, janNewRow, febRow];
    const res = await apply(req({ reviewedTxIds: ['t1'], period: '2026-01' }), { params });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('STALE_PREVIEW');
    expect(body.appliedCount).toBe(0);

    // Fail closed: no writes at all.
    expect(m.executeSingleRuleClassificationApply).not.toHaveBeenCalled();
    expect(m.transaction).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();

    // The fresh preview is January-scoped: February never re-enters review.
    expect(body.preview.movements.map((mv: { id: string }) => mv.id)).toEqual(['t1', 't4']);
    expect(body.preview.period).toBe('2026-01');
  });

  it('(g) February selection is symmetric: preview shows ONLY February and confirming applies ONLY it — zero January writes', async () => {
    currentSet = [janRow, febRow];

    const pre = await applyPreview(req({ period: '2026-02' }), { params: previewParams });
    expect(pre.status).toBe(200);
    const preBody = await pre.json();
    expect(preBody.movements.map((mv: { id: string }) => mv.id)).toEqual(['t3']);
    expect(preBody.period).toBe('2026-02');
    expect(m.matchReviewedRuleCandidate.mock.calls[0][3]).toEqual({ periodRange: februaryRange });

    const res = await apply(req({ reviewedTxIds: ['t3'], period: '2026-02' }), { params });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('APPLIED');
    expect(body.appliedCount).toBe(1);
    const [, input] = m.executeSingleRuleClassificationApply.mock.calls[0];
    expect(input.creditIds).toEqual(['t3']);
    expect(input.debitIds).toEqual([]);
    // Zero January writes: t1 appears in no write list.
    expect([...input.debitIds, ...input.creditIds]).not.toContain('t1');
  });

  it('(h) preview WITHOUT a period is unscoped — inert when the period is absent', async () => {
    currentSet = [janRow, febRow];
    const res = await applyPreview(req({}), { params: previewParams });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.movements.map((mv: { id: string }) => mv.id)).toEqual(['t1', 't3']);
    expect(body.period).toBe('2026-01..2026-02');
    // No 4th engine argument at all: byte-identical unscoped behavior.
    expect(m.matchReviewedRuleCandidate.mock.calls[0]).toHaveLength(3);
  });

  it('(h) preview with a MALFORMED period is rejected 400 before any match', async () => {
    const res = await applyPreview(req({ period: 'febrero' }), { params: previewParams });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBeTruthy();
    expect(m.matchReviewedRuleCandidate).not.toHaveBeenCalled();
  });
});
