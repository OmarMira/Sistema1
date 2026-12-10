// BR-01 disposable-cluster simulation comparison (user's controlled order).
// Synthetic data only; the dedicated runner provisions a throwaway loopback
// PostgreSQL container built from repository migrations. No production code is
// modified and the suites exercise the real handlers/services, not reimplemented
// engines. Mode identification is explicit per execution block (order §A) and
// the modern block activates the adapter mode only through the existing
// environment contract of src/lib/rule-engine/flag.ts.
import { NextRequest } from 'next/server';
import { afterEach, expect, it, vi } from 'vitest';
import { createSession } from '@/lib/sessions';
import { db } from '@/lib/db';
import { POST as learningSimulateRoute } from '@/app/api/learning/rules/simulate/route';
import { POST as bankRulesSimulateRoute } from '@/app/api/bank-rules/simulate/route';
import { getEngineMode, isRuleEngineAdapterEnabled, isRuleEngineV2Enabled } from '@/lib/rule-engine/flag';
import { createTestBankStatement, createTestBankTransaction, createTestCompany, createTestCompanyMember, createTestGlAccount, createTestBankAccount, createTestUser } from '../helpers/factories';

type LearningSimulateResult = { success: boolean; matchCount: number; samples: Array<{ date: Date | string; amount: number; description: string; reference?: string | null }> };
type BankSimulateResult = { matchResult: { matchedRules: Array<{ rule: { id: string; name: string; priority: number }; txIds: string[] }>; transactions: Array<{ id: string; amount: number }>; totalCount: number; totalAmount: number; remaining: number }; readOnly: boolean; recordCreated: boolean };

const condition = (field: 'description' | 'bankAccountId', operator: string, value: string) => ({ field, operator, value });
const scaffold = async () => {
  const user = await createTestUser(`br01-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`);
  const company = await createTestCompany(`BR01 ${Date.now()}`);
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);
  const bankGl = await createTestGlAccount({ companyId: company.id, code: '9001', name: 'BR01 Cash', accountType: 'asset', normalBalance: 'debit' });
  const expenseGl = await createTestGlAccount({ companyId: company.id, code: '9002', name: 'BR01 Expense', accountType: 'expense', normalBalance: 'debit' });
  const incomeGl = await createTestGlAccount({ companyId: company.id, code: '9003', name: 'BR01 Income', accountType: 'revenue', normalBalance: 'credit' });
  const accountA = await createTestBankAccount(company.id, bankGl.id, 'BR01 Bank A');
  const accountB = await createTestBankAccount(company.id, bankGl.id, 'BR01 Bank B');
  const statementA = await createTestBankStatement(company.id, accountA.id);
  const statementB = await createTestBankStatement(company.id, accountB.id);
  return { user, company, token, bankGl, expenseGl, incomeGl, accountA, accountB, statementA, statementB };
};
const mode = () => ({ mode: getEngineMode(), adapter: isRuleEngineAdapterEnabled(), v2: isRuleEngineV2Enabled() });

afterEach(() => vi.unstubAllEnvs());

it('BR-01 legacy mode: six cases with concrete winners per the legacy contract', async () => {
  // ── §A: mode identification — flags are under test control here. ──
  const resolvedMode = mode();
  expect(resolvedMode).toEqual({ mode: 'legacy', adapter: false, v2: false });
  const ctx = await scaffold();
  const seed = (statementId: string, date: string, description: string, amount: number) => createTestBankTransaction(ctx.company.id, statementId, { description, amount, date });

  // Derivable legacy-matched rows (contains 'BR01-X' AND |amount| > 10, base eligibility only).
  const base = await seed(ctx.statementA.id, '2026-07-01', 'BR01-X monthly service', -20);
  const debitB = await seed(ctx.statementB.id, '2026-07-01', 'BR01-X other account debit', -20);
  const creditA = await seed(ctx.statementA.id, '2026-07-01', 'BR01-X refund credit', 20);
  await seed(ctx.statementA.id, '2026-07-02', 'BR01-X boundary amount', -10);              // |amount| = 10 → legacy excludes
  const textControl = await seed(ctx.statementA.id, '2026-07-02', 'BR02 unrelated control text', -20);
  await seed(ctx.statementA.id, '2026-07-02', 'BR01-X dominated competitor', -20);
  const reconciled = await seed(ctx.statementA.id, '2026-07-03', 'BR01-X already reconciled', -20);
  const decided = await seed(ctx.statementA.id, '2026-07-03', 'BR01-X pending human decision', -20);
  const excludedByHash = await seed(ctx.statementA.id, '2026-07-03', 'BR01-X excluded control', -20);
  // Case 5 (legacy form): two SAME-priority claimants over disjoint 'BR01-TIE' rows
  // → the legacy contract resolves by the deterministic rule-ID ordinal.
  const tieShared1 = await seed(ctx.statementA.id, '2026-07-02', 'BR01-TIE contested claim one', -20);
  const tieShared2 = await seed(ctx.statementA.id, '2026-07-02', 'BR01-TIE contested claim two', -20);

  await db.bankTransaction.update({ where: { id: reconciled.id }, data: { isReconciled: true } });
  const governed = async (txId: string) => {
    const importHash = `br01-guard-${txId}`;
    await db.bankTransaction.update({ where: { id: txId }, data: { importHash } });
    await db.pendingApproval.create({ data: {
      companyId: ctx.company.id, action: 'ai_classification_proposal', status: 'pending', requestedBy: ctx.user.id,
      payload: { transactionId: importHash, deterministicResult: { matchedRuleId: null, glAccountId: null }, aiProposal: { glAccountId: ctx.expenseGl.id, confidence: 0.7 } },
    } });
  };
  await governed(decided.id);
  await governed(excludedByHash.id);

  // DB priority decides before any ID tie-break; scoped rules override only where
  // their lower priority beats the generic rule; the credit rule lower still.
  const genericLow = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 generic priority 1', conditionType: 'contains', conditionValue: 'BR01-X',
    transactionDirection: 'any', glAccountId: ctx.expenseGl.id, priority: 1, isActive: true,
    conditions: [condition('description', 'contains', 'BR01-X')],
  } });
  const scopedB = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 scoped B priority 0', conditionType: 'contains', conditionValue: 'BR01-X',
    transactionDirection: 'debit', glAccountId: ctx.incomeGl.id, priority: 0, isActive: true,
    conditions: [condition('description', 'contains', 'BR01-X'), condition('bankAccountId', 'equals', ctx.accountB.id)],
  } });
  const scopedA = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 scoped A priority 3', conditionType: 'contains', conditionValue: 'BR01-X',
    transactionDirection: 'debit', glAccountId: ctx.expenseGl.id, priority: 3, isActive: true,
    conditions: [condition('description', 'contains', 'BR01-X'), condition('bankAccountId', 'equals', ctx.accountA.id)],
  } });
  const creditRule = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 credit priority 0', conditionType: 'contains', conditionValue: 'refund credit',
    transactionDirection: 'credit', glAccountId: ctx.incomeGl.id, priority: 0, isActive: true,
    conditions: [condition('description', 'contains', 'refund credit')],
  } });
  // Case 5 pair: identical priority (1), only these two claim the BR01-TIE rows,
  // never colliding with BR01-X rows; distinct GL destinations.
  const goldTieOne = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 tie gold one', conditionType: 'contains', conditionValue: 'BR01-TIE',
    transactionDirection: 'any', glAccountId: ctx.expenseGl.id, priority: 1, isActive: true,
    conditions: [condition('description', 'contains', 'BR01-TIE')],
  } });
  const goldTieTwo = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 tie gold two', conditionType: 'contains', conditionValue: 'BR01-TIE',
    transactionDirection: 'any', glAccountId: ctx.incomeGl.id, priority: 1, isActive: true,
    conditions: [condition('description', 'contains', 'BR01-TIE')],
  } });
  const genericHigh = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 generic priority 9', conditionType: 'contains', conditionValue: 'BR01-X',
    transactionDirection: 'any', glAccountId: ctx.incomeGl.id, priority: 9, isActive: true,
    conditions: [condition('description', 'contains', 'BR01-X')],
  } });

  const persisted = (await db.bankRule.findMany({ where: { companyId: ctx.company.id } })).map(r => r.id).sort();
  expect(persisted).toEqual([genericLow.id, scopedB.id, scopedA.id, creditRule.id, goldTieOne.id, goldTieTwo.id, genericHigh.id].sort());

  const bankRequest = new NextRequest(`http://localhost/api/bank-rules/simulate?companyId=${ctx.company.id}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.token}` }, body: JSON.stringify({}) });
  const bankResponse = await bankRulesSimulateRoute(bankRequest);
  expect(bankResponse.status).toBe(200);
  const bank = await bankResponse.json() as BankSimulateResult;
  expect(bank.readOnly).toBe(true);
  expect(bank.recordCreated).toBe(false);

  const learningRequest = new NextRequest('http://localhost/api/learning/rules/simulate', { method: 'POST', headers: { authorization: `Bearer ${ctx.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ companyId: ctx.company.id, conditions: [
    { field: 'description', operator: 'contains', value: 'BR01-X' },
    { field: 'amount', operator: 'greater_than', value: '10' },
  ] }) });
  const learningResponse = await learningSimulateRoute(learningRequest, { params: Promise.resolve({}) });
  expect(learningResponse.status).toBe(200);
  const learning = await learningResponse.json() as LearningSimulateResult;
  expect(learning.success).toBe(true);

  const judged = new Map<string, string[]>();
  for (const entry of bank.matchResult.matchedRules) for (const txId of entry.txIds) {
    judged.set(txId, [...judged.get(txId) ?? [], entry.rule.id]);
  }
  const winnerOf = (txId: string) => judged.get(txId) ?? [];
  const single = (txId: string) => winnerOf(txId).length === 1 ? winnerOf(txId)[0] : undefined;
  const ruleEntry = (id: string) => bank.matchResult.matchedRules.find(entry => entry.rule.id === id);
  console.log('BR01_LEGACY_UPLOADS', JSON.stringify({
    company: ctx.company.id, mode: resolvedMode,
    learning: { matchCount: learning.matchCount, sampleCount: learning.samples.length, sampleDescriptions: learning.samples.map(s => s.description) },
    engine: { totalCount: bank.matchResult.totalCount, totals: bank.matchResult.totalAmount, remaining: bank.matchResult.remaining,
      winnerByTransaction: Object.fromEntries(judged),
      rules: bank.matchResult.matchedRules.map(entry => ({ id: entry.rule.id, name: entry.rule.name, priority: entry.rule.priority, txIds: entry.txIds.length })) },
  }));

  // ── Case 1: exact legacy count and sample set (insertion-order first five). ──
  expect(learning.matchCount).toBe(6);
  expect(learning.samples.length).toBe(5);
  expect(learning.samples.map(s => s.description)).toEqual([
    'BR01-X monthly service', 'BR01-X other account debit', 'BR01-X refund credit',
    'BR01-X dominated competitor', 'BR01-X pending human decision',
  ]);
  expect(learning.samples.some(s => s.description === 'BR01-X boundary amount')).toBe(false);   // abs 10 → not strictly greater
  expect(learning.samples.some(s => s.description === 'BR02 unrelated control text')).toBe(false); // different text
  expect(learning.samples.some(s => s.description === 'BR01-X already reconciled')).toBe(false);   // ineligible
  expect(learning.samples.some(s => s.description === 'BR01-X excluded control')).toBe(false);     // sample cap (still counted)

  // ── Case 2: direction, positive and negative ──
  expect(single(creditA.id)).toBe(creditRule.id);              // dedicated credit rule wins the credit row.
  expect(winnerOf(creditA.id)).not.toContain(scopedA.id);      // debit-only rules never judge it
  expect(winnerOf(creditA.id)).not.toContain(scopedB.id);
  expect(single(base.id)).toBe(genericLow.id);                 // debit row still judged concretely.

  // ── Case 3: account scope, positive and negative ──
  expect(single(debitB.id)).toBe(scopedB.id);                  // account-B-scoped rule wins by lower priority
  expect(winnerOf(debitB.id)).not.toContain(scopedA.id);       // and never the account-A rule.
  expect(winnerOf(base.id)).not.toContain(scopedB.id);         // base is on A; the B rule does not reach it.

  // ── Case 4: effective precedence with the expected winner ──
  expect(single(base.id)).toBe(genericLow.id);
  expect(ruleEntry(genericHigh.id)).toBeUndefined();           // priority 9 never collects a row here.

  // ── Case 5 (legacy contract): deterministic tie by priority + rule ID ordinal. ──
  // Both tie rows go to exactly one same-priority claimant, and it is the same
  // one for both rows (ID ordinal decides, not row order). No ambiguity signal
  // exists in this mode; the endpoint cannot express it (observability note).
  expect(winnerOf(tieShared1.id)).toHaveLength(1);
  expect(winnerOf(tieShared2.id)).toHaveLength(1);
  expect(single(tieShared1.id)).toBe(single(tieShared2.id));
  expect([goldTieOne.id, goldTieTwo.id]).toContain(single(tieShared1.id));
  const tieWinner = single(tieShared1.id);
  const tieLoser = tieWinner === goldTieOne.id ? goldTieTwo.id : goldTieOne.id;
  expect(Object.values(judged).flat()).not.toContain(tieLoser);

  // ── Case 6: exclusions, engine side; legacy difference already asserted. ──
  expect(single(reconciled.id)).toBeUndefined();
  expect(single(decided.id)).toBeUndefined();
  expect(single(excludedByHash.id)).toBeUndefined();
  expect(winnerOf(textControl.id)).toHaveLength(0);
  expect(learning.matchCount).toBe(6);   // legacy counts both pending-decision rows (not reconciled)
  // Engine universe over the 10 seeded rows: outset = 7 judgments. The engine
  // evaluates the RULES' conditions (no amount threshold), so the boundary row
  // IS judged by generic priority 1; base + boundary + dominated competitor are
  // its 3 rows. Eligibility excludes reconciled + both PendingApproval rows;
  // the tie pair goes to its own rule; credit to its own; debitB is scoped B.
  expect(bank.matchResult.totalCount).toBe(7);
  expect(bank.matchResult.totalAmount).toBe(-90);   // -20×5 + 20 − 10
  expect(bank.matchResult.transactions.map(tx => tx.id).sort()).toEqual([...judged.keys()].sort());
});

it('BR-01 modern mode: genuine equal-condition ambiguity is not auto-adjudicated', async () => {
  // ── §A: activate the adapter mode only via its existing environment contract. ──
  vi.stubEnv('RULE_ENGINE_ADAPTER_ENABLED', '1');
  const resolvedMode = mode();
  expect(resolvedMode).toEqual({ mode: 'precedence', adapter: true, v2: false });

  const ctx = await scaffold();
  const seed = (statementId: string, date: string, description: string, amount: number) => createTestBankTransaction(ctx.company.id, statementId, { description, amount, date });
  const ambiguousOne = await seed(ctx.statementA.id, '2026-08-01', 'BR01-AMBIG shared token alpha', -20);
  const ambiguousTwo = await seed(ctx.statementA.id, '2026-08-01', 'BR01-AMBIG shared token beta', -20);
  const decidable = await seed(ctx.statementA.id, '2026-08-01', 'BR01-AMBIG unique decidable row', -30);

  // Two identical-condition rules: same operator/value, same priority, same
  // direction, equal specificity and match quality, different GL destinations.
  // No third rule claims the ambiguity markers; only these two apply.
  const conditionValue = 'BR01-AMBIG shared token';
  const ambigA = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 ambiguity alpha', conditionType: 'contains', conditionValue,
    transactionDirection: 'any', glAccountId: ctx.expenseGl.id, priority: 1, isActive: true,
    conditions: [condition('description', 'contains', conditionValue)],
  } });
  const ambigB = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 ambiguity beta', conditionType: 'contains', conditionValue,
    transactionDirection: 'any', glAccountId: ctx.incomeGl.id, priority: 1, isActive: true,
    conditions: [condition('description', 'contains', conditionValue)],
  } });
  const unique = await db.bankRule.create({ data: {
    companyId: ctx.company.id, name: 'BR01 decidable unique', conditionType: 'contains', conditionValue: 'unique decidable',
    transactionDirection: 'any', glAccountId: ctx.expenseGl.id, priority: 5, isActive: true,
    conditions: [condition('description', 'contains', 'unique decidable')],
  } });

  const bankRequest = new NextRequest(`http://localhost/api/bank-rules/simulate?companyId=${ctx.company.id}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.token}` }, body: JSON.stringify({}) });
  const bankResponse = await bankRulesSimulateRoute(bankRequest);
  expect(bankResponse.status).toBe(200);
  const bank = await bankResponse.json() as BankSimulateResult;
  expect(bank.readOnly).toBe(true);

  const judged = new Map<string, string[]>();
  for (const entry of bank.matchResult.matchedRules) for (const txId of entry.txIds) {
    judged.set(txId, [...judged.get(txId) ?? [], entry.rule.id]);
  }
  console.log('BR01_MODERN_UPLOADS', JSON.stringify({
    company: ctx.company.id, mode: resolvedMode,
    engine: { totalCount: bank.matchResult.totalCount, totals: bank.matchResult.totalAmount, remaining: bank.matchResult.remaining,
      winnerByTransaction: Object.fromEntries(judged),
      rules: bank.matchResult.matchedRules.map(entry => ({ id: entry.rule.id, name: entry.rule.name, priority: entry.rule.priority, txIds: entry.txIds.length })) },
  }));

  // Contract: equal tier/weight/priority with match-quality delta below the
  // 0.10 threshold is ambiguous → no automatic winner; the row stays out of the
  // forecast. The observable endpoint cannot expose the ambiguity list; that
  // observability limit is documented here, not asserted.
  expect(judged.get(ambiguousOne.id)).toBeUndefined();
  expect(judged.get(ambiguousTwo.id)).toBeUndefined();
  // Positive control: a row with a single claimant still gets its concrete winner.
  expect(judged.get(decidable.id)).toEqual([unique.id]);
  expect(bank.matchResult.totalCount).toBe(1);
  expect(bank.matchResult.transactions.map(tx => tx.id)).toEqual([decidable.id]);
});
