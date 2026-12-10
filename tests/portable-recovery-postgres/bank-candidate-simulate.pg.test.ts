// BR-02 — faithful forecast for an UNSAVED candidate rule (user order, risk 3).
//
// The suite runs only inside the disposable PostgreSQL cluster provisioned by
// tests/portable-recovery-postgres/run.mjs (default discovery), so it never sees
// the owner's database, the network, or a production credential. It calls the
// REAL route handler and the REAL matching engine; nothing is reimplemented
// here.
//
// AUDIT GUARD (order §AUDIT GUARD): every scenario installs write sensors on the
// Prisma delegates of the six tables named by the order plus the raw-execute
// entry points. A recorded write is a test failure with the exact method name;
// the guard is never bypassed and no scenario is skipped because of it.
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createSession } from '@/lib/sessions';
import { db } from '@/lib/db';
import { POST as candidateSimulateRoute } from '@/app/api/bank-rules/simulate/candidate/route';
import { POST as bankSimulateRoute } from '@/app/api/bank-rules/simulate/route';
import { simulateApply } from '@/lib/services/rule-simulation.service';
import { matchTransactions } from '@/lib/services/apply-all-engine';
import {
  getEngineMode,
  isRuleEngineAdapterEnabled,
  isRuleEngineV2Enabled,
} from '@/lib/rule-engine/flag';
import {
  createTestBankAccount,
  createTestBankStatement,
  createTestBankTransaction,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestUser,
} from '../helpers/factories';

type Condition = { field: string; operator: string; value: string };

type MatchView = {
  matchedRules: Array<{ rule: { id: string; name: string; priority: number | null }; txIds: string[] }>;
  transactions: Array<{ id: string; amount: number; description: string }>;
  totalAmount: number;
  totalCount: number;
  remaining: number;
  ambiguousTransactions?: Array<{
    transactionId: string;
    candidates: Array<{ ruleId: string; ruleName: string }>;
  }>;
};

type CandidateSimulationBody = {
  candidate: {
    id: string;
    name: string;
    priority: number;
    transactionDirection: string;
    conditions: Condition[];
    glAccountId: string | null;
    debitGlAccountId: string | null;
    creditGlAccountId: string | null;
    intent: string | null;
  };
  forecast: { matchResult: MatchView; readOnly: boolean; recordCreated: boolean; ledgerAccuracyNotGuaranteed: boolean };
  baseline: { matchResult: MatchView; readOnly: boolean; recordCreated: boolean };
  breakdown: {
    eligibleRows: number;
    candidateWins: number;
    claimedByOtherRules: number;
    claimedByOtherRulesTxIds: string[];
    ambiguous: number;
    uncovered: number;
    remaining: number;
  };
  engine: { mode: string; adapter: boolean; v2: boolean; maxApplyTransactions: number };
  limitations: string[];
};

type Scaffold = Awaited<ReturnType<typeof scaffold>>;

const condition = (field: 'description' | 'amount' | 'bankAccountId', operator: string, value: string): Condition =>
  ({ field, operator, value });

const engineMode = () => ({
  mode: getEngineMode(),
  adapter: isRuleEngineAdapterEnabled(),
  v2: isRuleEngineV2Enabled(),
});

// ─── AUDIT GUARD: write sensors ────────────────────────────────────
const GUARDED_MODELS = [
  'bankRule',
  'bankTransaction',
  'journalEntry',
  'ruleApplyRecord',
  'auditLog',
  'entityContext',
] as const;
const GUARDED_WRITE_METHODS = [
  'create',
  'createMany',
  'createManyAndReturn',
  'update',
  'updateMany',
  'upsert',
  'delete',
  'deleteMany',
] as const;
const GUARDED_RAW_METHODS = ['$executeRaw', '$executeRawUnsafe'] as const;

const writeCalls: string[] = [];

function installWriteSensors() {
  for (const model of GUARDED_MODELS) {
    const delegate = (db as unknown as Record<string, Record<string, unknown>>)[model];
    for (const method of GUARDED_WRITE_METHODS) {
      const original = delegate?.[method];
      if (typeof original !== 'function') continue;
      const bound = (original as (...args: unknown[]) => Promise<unknown>).bind(delegate);
      vi.spyOn(delegate as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, method)
        .mockImplementation(async (...args: unknown[]) => {
          writeCalls.push(`${model}.${method}`);
          return bound(...args);
        });
    }
  }
  for (const method of GUARDED_RAW_METHODS) {
    const original = (db as unknown as Record<string, unknown>)[method];
    if (typeof original !== 'function') continue;
    const bound = (original as (...args: unknown[]) => Promise<unknown>).bind(db);
    vi.spyOn(db as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, method)
      .mockImplementation(async (...args: unknown[]) => {
        writeCalls.push(`db.${method}`);
        return bound(...args);
      });
  }
}

/** Row counts for the six tables named by the order, scoped to one company. */
async function companyRowCounts(companyId: string) {
  return {
    bankRule: await db.bankRule.count({ where: { companyId } }),
    bankTransaction: await db.bankTransaction.count({ where: { statement: { companyId } } }),
    journalEntry: await db.journalEntry.count({ where: { companyId } }),
    ruleApplyRecord: await db.ruleApplyRecord.count({ where: { companyId } }),
    auditLog: await db.auditLog.count({ where: { companyId } }),
    entityContext: await db.entityContext.count({ where: { companyId } }),
  };
}

/** Fails with the recorded write methods instead of hiding a real write. */
async function expectNoWrites(ctx: Scaffold, before: Awaited<ReturnType<typeof companyRowCounts>>, checkpoint: string) {
  const after = await companyRowCounts(ctx.company.id);
  if (writeCalls.length > 0 || JSON.stringify(after) !== JSON.stringify(before)) {
    console.error('BR02_WRITE_VIOLATION', checkpoint, JSON.stringify({ writeCalls, before, after }));
  }
  expect({ checkpoint, writeCalls: [...writeCalls], before, after }).toEqual({
    checkpoint,
    writeCalls: [],
    before,
    after: before,
  });
}

beforeEach(() => {
  writeCalls.length = 0;
  installWriteSensors();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  writeCalls.length = 0;
});

const scaffold = async () => {
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const user = await createTestUser(`br02-${tag}@example.test`);
  const company = await createTestCompany(`BR02 ${tag}`);
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);
  const bankGl = await createTestGlAccount({ companyId: company.id, code: '9501', name: 'BR02 Cash', accountType: 'asset', normalBalance: 'debit' });
  const expenseGl = await createTestGlAccount({ companyId: company.id, code: '9502', name: 'BR02 Expense', accountType: 'expense', normalBalance: 'debit' });
  const incomeGl = await createTestGlAccount({ companyId: company.id, code: '9503', name: 'BR02 Income', accountType: 'revenue', normalBalance: 'credit' });
  const accountA = await createTestBankAccount(company.id, bankGl.id, 'BR02 Bank A');
  const accountB = await createTestBankAccount(company.id, bankGl.id, 'BR02 Bank B');
  const statementA = await createTestBankStatement(company.id, accountA.id);
  const statementB = await createTestBankStatement(company.id, accountB.id);
  return { user, company, token, bankGl, expenseGl, incomeGl, accountA, accountB, statementA, statementB };
};

const seed = (ctx: Scaffold, statementId: string, date: string, description: string, amount: number) =>
  createTestBankTransaction(ctx.company.id, statementId, { description, amount, date });

const simulateCandidate = async (ctx: Scaffold, body: unknown) => {
  const response = await candidateSimulateRoute(new NextRequest(
    `http://localhost/api/bank-rules/simulate/candidate?companyId=${ctx.company.id}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.token}` },
      body: JSON.stringify(body),
    },
  ));
  return { status: response.status, body: (await response.json()) as CandidateSimulationBody };
};

const activeRule = async (
  ctx: Scaffold,
  data: { name: string; descriptionValue: string; priority: number; direction?: string; glAccountId: string; scopeAccountId?: string },
) => db.bankRule.create({
  data: {
    companyId: ctx.company.id,
    name: data.name,
    conditionType: 'contains',
    conditionValue: data.descriptionValue,
    transactionDirection: data.direction ?? 'debit',
    glAccountId: data.glAccountId,
    priority: data.priority,
    isActive: true,
    conditions: [
      condition('description', 'contains', data.descriptionValue),
      ...(data.scopeAccountId ? [condition('bankAccountId', 'equals', data.scopeAccountId)] : []),
    ],
  },
});

const forecastTxIds = (body: CandidateSimulationBody) =>
  body.forecast.matchResult.matchedRules.flatMap((entry) => entry.txIds).sort();

const baselineTxIds = (body: CandidateSimulationBody) =>
  body.baseline.matchResult.matchedRules.flatMap((entry) => entry.txIds).sort();

// ─── (a) candidate with no matches → zero forecasts ────────────────
it('BR-02 (a): a candidate that claims no row forecasts zero rows', async () => {
  expect(engineMode()).toEqual({ mode: 'legacy', adapter: false, v2: false });
  const ctx = await scaffold();
  const unrelated = await seed(ctx, ctx.statementA.id, '2026-09-01', 'BR02-A unrelated movement', -20);
  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const result = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 no match',
      conditions: [condition('description', 'contains', 'BR02-A nothing matches this')],
      transactionDirection: 'debit',
      priority: 5,
    },
  });

  await expectNoWrites(ctx, before, 'after candidate simulation');
  expect(result.status).toBe(200);
  expect(result.body.engine).toEqual({ mode: 'legacy', adapter: false, v2: false, maxApplyTransactions: 200 });
  expect(result.body.forecast.matchResult.totalCount).toBe(0);
  expect(result.body.forecast.matchResult.transactions).toEqual([]);
  expect(result.body.forecast.matchResult.matchedRules).toEqual([]);
  expect(result.body.breakdown).toMatchObject({ candidateWins: 0, claimedByOtherRules: 0, ambiguous: 0, uncovered: 1 });
  expect(result.body.breakdown.eligibleRows).toBe(1);
  expect(baselineTxIds(result.body)).toEqual([]);
  expect(result.body.forecast.readOnly).toBe(true);
  expect(result.body.forecast.recordCreated).toBe(false);
  // Nothing was created for the candidate.
  expect(await db.bankRule.count({ where: { companyId: ctx.company.id } })).toBe(0);
  expect(baselineTxIds(result.body)).not.toContain(unrelated.id);
});

// ─── (b) unique description → its rows win ─────────────────────────
it('BR-02 (b): a candidate matching a unique description wins exactly those rows', async () => {
  const ctx = await scaffold();
  const one = await seed(ctx, ctx.statementA.id, '2026-09-02', 'BR02-B unique payment one', -20);
  const two = await seed(ctx, ctx.statementA.id, '2026-09-02', 'BR02-B unique payment two', -30);
  const control = await seed(ctx, ctx.statementA.id, '2026-09-02', 'BR02-C control text', -20);
  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const result = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 unique',
      conditions: [condition('description', 'contains', 'BR02-B unique payment')],
      transactionDirection: 'debit',
      priority: 5,
    },
  });

  await expectNoWrites(ctx, before, 'after candidate simulation');
  expect(result.status).toBe(200);
  expect(forecastTxIds(result.body)).toEqual([one.id, two.id].sort());
  expect(result.body.breakdown.candidateWins).toBe(2);
  expect(result.body.breakdown.claimedByOtherRules).toBe(0);
  expect(result.body.forecast.matchResult.totalCount).toBe(2);
  expect(result.body.forecast.matchResult.totalAmount).toBe(-50);
  expect(result.body.forecast.matchResult.matchedRules).toHaveLength(1);
  // Discriminator: the only entry of the overlay forecast is the candidate itself.
  expect(result.body.forecast.matchResult.matchedRules[0].rule.id).toBe(result.body.candidate.id);
  expect(result.body.forecast.matchResult.matchedRules[0].rule.priority).toBe(5);
  expect(forecastTxIds(result.body)).not.toContain(control.id);
});

// ─── (c) lower numeric priority competitor claims the rows ─────────
it('BR-02 (c): an existing rule with lower numeric priority keeps the rows and the candidate wins none', async () => {
  const ctx = await scaffold();
  const row = await seed(ctx, ctx.statementA.id, '2026-09-03', 'BR02-C contender movement', -20);
  const competitor = await activeRule(ctx, {
    name: 'BR02 competitor priority 1',
    descriptionValue: 'BR02-C contender',
    priority: 1,
    glAccountId: ctx.expenseGl.id,
  });
  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const result = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 weaker candidate',
      conditions: [condition('description', 'contains', 'BR02-C contender')],
      transactionDirection: 'debit',
      priority: 5,
    },
  });

  await expectNoWrites(ctx, before, 'after candidate simulation');
  expect(result.status).toBe(200);
  expect(result.body.forecast.matchResult.matchedRules).toEqual([]);
  expect(result.body.forecast.matchResult.totalCount).toBe(0);
  expect(result.body.breakdown).toMatchObject({ candidateWins: 0, claimedByOtherRules: 1 });
  // The attribution is the winner the engine itself kept in the single resolution.
  expect(baselineTxIds(result.body)).toEqual([row.id]);
  expect(result.body.baseline.matchResult.matchedRules.map((entry) => entry.rule.id)).toEqual([competitor.id]);
  expect(result.body.breakdown.claimedByOtherRulesTxIds).toEqual([row.id]);
  // Both sets are disjoint: no row is adjudicated twice.
  expect(forecastTxIds(result.body).filter((id) => baselineTxIds(result.body).includes(id))).toEqual([]);
  expect(result.body.breakdown).toMatchObject({ eligibleRows: 1, ambiguous: 0, uncovered: 0 });
  expect(result.body.limitations.join(' ')).toContain('claimedByOtherRules');
});

// ─── (d) higher numeric priority competitor loses to the candidate ──
it('BR-02 (d): a candidate with lower numeric priority wins over a weaker existing rule', async () => {
  const ctx = await scaffold();
  const row = await seed(ctx, ctx.statementA.id, '2026-09-04', 'BR02-D precedence movement', -25);
  const competitor = await activeRule(ctx, {
    name: 'BR02 competitor priority 9',
    descriptionValue: 'BR02-D precedence',
    priority: 9,
    glAccountId: ctx.incomeGl.id,
  });
  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const result = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 winning candidate',
      conditions: [condition('description', 'contains', 'BR02-D precedence')],
      transactionDirection: 'debit',
      priority: 1,
    },
  });

  await expectNoWrites(ctx, before, 'after candidate simulation');
  expect(result.status).toBe(200);
  expect(forecastTxIds(result.body)).toEqual([row.id]);
  expect(result.body.breakdown).toMatchObject({ candidateWins: 1, claimedByOtherRules: 0 });
  expect(result.body.forecast.matchResult.totalAmount).toBe(-25);
  // SINGLE RESOLUTION: the candidate wins the contested row, so the same pass
  // attributes it to nobody else. A second "without candidate" pass would have
  // listed it under the weaker rule here — exactly the divergence now forbidden.
  expect(baselineTxIds(result.body)).toEqual([]);
  expect(result.body.baseline.matchResult.matchedRules).toEqual([]);
  expect(result.body.baseline.matchResult.totalCount).toBe(0);
  expect(result.body.breakdown.claimedByOtherRulesTxIds).toEqual([]);
  expect(result.body.breakdown).toMatchObject({ eligibleRows: 1, ambiguous: 0, uncovered: 0 });
  // The weaker rule still exists and still wins that row in a pass without the
  // candidate (non-reviewed flow untouched).
  const plain = await matchTransactions(ctx.company.id);
  expect(plain.matchedRules.map((entry) => entry.rule.id)).toEqual([competitor.id]);
  await expectNoWrites(ctx, before, 'after the read-only engine check');
});

// ─── (e) account scope: only rows of the scoped account ──────────
it('BR-02 (e): an account-scoped candidate only claims rows of that account', async () => {
  const ctx = await scaffold();
  const onA = await seed(ctx, ctx.statementA.id, '2026-09-05', 'BR02-E scoped movement', -20);
  const onB = await seed(ctx, ctx.statementB.id, '2026-09-05', 'BR02-E scoped movement', -20);
  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const result = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 scoped candidate',
      conditions: [condition('description', 'contains', 'BR02-E scoped')],
      bankAccountId: ctx.accountA.id,
      transactionDirection: 'debit',
      priority: 5,
    },
  });

  await expectNoWrites(ctx, before, 'after candidate simulation');
  expect(result.status).toBe(200);
  // The optional bankAccountId is merged into the V2 conditions exactly like the
  // write path stores an account-scoped rule.
  expect(result.body.candidate.conditions).toEqual([
    condition('description', 'contains', 'BR02-E scoped'),
    condition('bankAccountId', 'equals', ctx.accountA.id),
  ]);
  expect(forecastTxIds(result.body)).toEqual([onA.id]);
  expect(forecastTxIds(result.body)).not.toContain(onB.id);
  expect(result.body.breakdown).toMatchObject({ candidateWins: 1, claimedByOtherRules: 0, uncovered: 1 });
});

// ─── (f) direction filter ─────────────────────────────────────────
it('BR-02 (f): a debit candidate never claims the credit row', async () => {
  const ctx = await scaffold();
  const debit = await seed(ctx, ctx.statementA.id, '2026-09-06', 'BR02-F direction movement', -20);
  const credit = await seed(ctx, ctx.statementA.id, '2026-09-06', 'BR02-F direction movement', 20);
  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const debitResult = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 debit candidate',
      conditions: [condition('description', 'contains', 'BR02-F direction')],
      transactionDirection: 'debit',
      priority: 5,
    },
  });
  await expectNoWrites(ctx, before, 'after debit candidate simulation');

  const creditResult = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 credit candidate',
      conditions: [condition('description', 'contains', 'BR02-F direction')],
      transactionDirection: 'credit',
      priority: 5,
    },
  });
  await expectNoWrites(ctx, before, 'after credit candidate simulation');

  expect(debitResult.status).toBe(200);
  expect(creditResult.status).toBe(200);
  expect(forecastTxIds(debitResult.body)).toEqual([debit.id]);
  expect(forecastTxIds(creditResult.body)).toEqual([credit.id]);
  expect(forecastTxIds(debitResult.body)).not.toContain(credit.id);
  expect(forecastTxIds(creditResult.body)).not.toContain(debit.id);
});

// ─── (g) reconciled row and pending human decision excluded ────────
it('BR-02 (g): reconciled rows and rows with a pending human decision are excluded from the forecast', async () => {
  const ctx = await scaffold();
  const eligible = await seed(ctx, ctx.statementA.id, '2026-09-07', 'BR02-G forecastable movement', -20);
  const reconciled = await seed(ctx, ctx.statementA.id, '2026-09-07', 'BR02-G reconciled movement', -20);
  const decided = await seed(ctx, ctx.statementA.id, '2026-09-07', 'BR02-G pending human decision', -20);

  await db.bankTransaction.update({ where: { id: reconciled.id }, data: { isReconciled: true } });
  const importHash = `br02-guard-${decided.id}`;
  await db.bankTransaction.update({ where: { id: decided.id }, data: { importHash } });
  await db.pendingApproval.create({
    data: {
      companyId: ctx.company.id,
      action: 'ai_classification_proposal',
      status: 'pending',
      requestedBy: ctx.user.id,
      payload: {
        transactionId: importHash,
        deterministicResult: { matchedRuleId: null, glAccountId: null },
        aiProposal: { glAccountId: ctx.expenseGl.id, confidence: 0.7 },
      },
    },
  });

  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const result = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 exclusion candidate',
      conditions: [condition('description', 'contains', 'BR02-G')],
      transactionDirection: 'debit',
      priority: 5,
    },
  });

  await expectNoWrites(ctx, before, 'after candidate simulation');
  expect(result.status).toBe(200);
  expect(forecastTxIds(result.body)).toEqual([eligible.id]);
  expect(result.body.breakdown.eligibleRows).toBe(1);
  expect(forecastTxIds(result.body)).not.toContain(reconciled.id);
  expect(forecastTxIds(result.body)).not.toContain(decided.id);
});

// ─── (h) adapter-mode ambiguity → the row is omitted ──────────────
it('BR-02 (h): in adapter mode an equally-ranked candidate is ambiguous and omitted, with the ambiguity surfaced', async () => {
  vi.stubEnv('RULE_ENGINE_ADAPTER_ENABLED', '1');
  expect(engineMode()).toEqual({ mode: 'precedence', adapter: true, v2: false });
  const ctx = await scaffold();
  const contestedOne = await seed(ctx, ctx.statementA.id, '2026-09-08', 'BR02-H ambiguous movement one', -20);
  const contestedTwo = await seed(ctx, ctx.statementA.id, '2026-09-08', 'BR02-H ambiguous movement two', -20);
  const decidable = await seed(ctx, ctx.statementA.id, '2026-09-08', 'BR02-H unique decidable movement', -20);
  const twin = await activeRule(ctx, {
    name: 'BR02 ambiguity twin',
    descriptionValue: 'BR02-H ambiguous movement',
    priority: 1,
    direction: 'any',
    glAccountId: ctx.incomeGl.id,
  });
  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const ambiguousResult = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 ambiguous candidate',
      conditions: [condition('description', 'contains', 'BR02-H ambiguous movement')],
      transactionDirection: 'any',
      priority: 1,
    },
  });
  await expectNoWrites(ctx, before, 'after ambiguous candidate simulation');

  expect(ambiguousResult.status).toBe(200);
  expect(ambiguousResult.body.engine).toEqual({ mode: 'precedence', adapter: true, v2: false, maxApplyTransactions: 200 });
  expect(forecastTxIds(ambiguousResult.body)).toEqual([]);
  expect(ambiguousResult.body.breakdown.ambiguous).toBe(2);
  // The engine DOES surface equal-ranking candidates through matchResult.
  const surfaced = ambiguousResult.body.forecast.matchResult.ambiguousTransactions ?? [];
  expect(surfaced.map((entry) => entry.transactionId).sort()).toEqual([contestedOne.id, contestedTwo.id].sort());
  const candidateId = ambiguousResult.body.candidate.id;
  for (const entry of surfaced) {
    expect(entry.candidates.map((candidate) => candidate.ruleId).sort()).toEqual([candidateId, twin.id].sort());
  }

  const decidableResult = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02 decidable candidate',
      conditions: [condition('description', 'contains', 'BR02-H unique decidable')],
      transactionDirection: 'any',
      priority: 1,
    },
  });
  await expectNoWrites(ctx, before, 'after decidable candidate simulation');
  expect(forecastTxIds(decidableResult.body)).toEqual([decidable.id]);
});

// ─── (i) absence of persistent side effects ──────────────────────
it('BR-02 (i): the candidate forecast writes nothing in any of the six audited tables', async () => {
  const ctx = await scaffold();
  await seed(ctx, ctx.statementA.id, '2026-09-09', 'BR02-I side effect movement', -20);
  const competitor = await activeRule(ctx, {
    name: 'BR02-I competitor',
    descriptionValue: 'BR02-I side effect',
    priority: 1,
    glAccountId: ctx.expenseGl.id,
  });

  // The guard must be proven functional: the setup itself performed writes.
  expect(writeCalls.some((call) => call === 'bankRule.create')).toBe(true);
  expect(writeCalls.some((call) => call === 'bankTransaction.create')).toBe(true);

  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);
  expect(before).toEqual({
    bankRule: 1,
    bankTransaction: 1,
    journalEntry: 0,
    ruleApplyRecord: 0,
    auditLog: 0,
    entityContext: 0,
  });

  const first = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02-I candidate',
      conditions: [condition('description', 'contains', 'BR02-I side effect')],
      transactionDirection: 'debit',
      priority: 5,
    },
  });
  // "At the same instant": the table counts are re-read right after the call,
  // before any other awaited work, and after the second call as well.
  const middle = await companyRowCounts(ctx.company.id);
  await expectNoWrites(ctx, before, 'immediately after the candidate call');
  expect(middle).toEqual(before);

  const second = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02-I candidate again',
      conditions: [condition('description', 'contains', 'BR02-I side effect')],
      transactionDirection: 'debit',
      priority: 5,
    },
  });
  await expectNoWrites(ctx, before, 'after the repeated candidate call');

  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(first.body.breakdown).toMatchObject({ candidateWins: 0, claimedByOtherRules: 1 });
  expect(second.body.breakdown).toEqual(first.body.breakdown);
  expect(second.body.candidate.id).not.toBe(first.body.candidate.id);

  // Direct read-only engine calls behave the same way.
  writeCalls.length = 0;
  await matchTransactions(ctx.company.id);
  await simulateApply(ctx.company.id);
  await expectNoWrites(ctx, before, 'after direct read-only engine calls');
  expect(baselineTxIds(first.body)).toEqual([(await db.bankTransaction.findFirst({
    where: { statementId: ctx.statementA.id },
    select: { id: true },
  }))!.id]);
  expect(competitor.id).toBe(first.body.baseline.matchResult.matchedRules[0].rule.id);
});

// ─── (j) consistency with the existing read-only paths ───────────
it('BR-02 (j): the overlay decision is stable and agrees with the active-rules simulation', async () => {
  const ctx = await scaffold();
  const row = await seed(ctx, ctx.statementA.id, '2026-09-10', 'BR02-J consistent movement', -40);
  const control = await seed(ctx, ctx.statementA.id, '2026-09-10', 'BR02-J other movement', -10);
  const competitor = await activeRule(ctx, {
    name: 'BR02-J competitor',
    descriptionValue: 'BR02-J consistent',
    priority: 9,
    glAccountId: ctx.incomeGl.id,
  });

  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const plainFirst = await simulateApply(ctx.company.id);
  const plainSecond = await simulateApply(ctx.company.id);
  const directMatch = await matchTransactions(ctx.company.id);
  await expectNoWrites(ctx, before, 'after existing read-only simulations');

  const project = (match: { matchedRules: Array<{ rule: { id: string }; txIds: string[] }> }) =>
    match.matchedRules.map((entry) => ({ id: entry.rule.id, txIds: [...entry.txIds].sort() }));

  // The existing simulation is deterministic and does not change decisions.
  expect(project(plainSecond.matchResult)).toEqual(project(plainFirst.matchResult));
  expect(project(directMatch)).toEqual(project(plainFirst.matchResult));
  expect(plainFirst.readOnly).toBe(true);
  expect(plainFirst.recordCreated).toBe(false);

  const existingRoute = await bankSimulateRoute(new NextRequest(
    `http://localhost/api/bank-rules/simulate?companyId=${ctx.company.id}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${ctx.token}` },
      body: JSON.stringify({}),
    },
  ));
  expect(existingRoute.status).toBe(200);
  const existingBody = await existingRoute.json() as { matchResult: MatchView; readOnly: boolean; recordCreated: boolean };
  // PRESERVE: the pre-existing simulate contract keeps its previous behaviour.
  expect(existingBody.readOnly).toBe(true);
  expect(existingBody.recordCreated).toBe(false);
  expect(project(existingBody.matchResult)).toEqual(project(plainFirst.matchResult));

  const body = {
    candidate: {
      name: 'BR02-J candidate',
      conditions: [condition('description', 'contains', 'BR02-J consistent')],
      transactionDirection: 'debit',
      priority: 1,
    },
  };
  // PRESERVE: the non-reviewed engine still sees the weaker rule without the candidate.
  expect(project(directMatch).map((entry) => ({ id: entry.id, txIds: entry.txIds })))
    .toEqual([{ id: competitor.id, txIds: [row.id] }]);

  const overlayFirst = await simulateCandidate(ctx, body);
  const overlaySecond = await simulateCandidate(ctx, body);
  await expectNoWrites(ctx, before, 'after both overlay calls');

  expect(overlayFirst.status).toBe(200);
  expect(overlaySecond.status).toBe(200);
  // Same dataset + same candidate → identical decisions (a fresh candidate id is
  // generated per request and is the only field allowed to differ).
  expect(overlaySecond.body.breakdown).toEqual(overlayFirst.body.breakdown);
  expect(overlaySecond.body.engine).toEqual(overlayFirst.body.engine);
  expect(overlaySecond.body.baseline.matchResult).toEqual(overlayFirst.body.baseline.matchResult);
  expect(forecastTxIds(overlaySecond.body)).toEqual(forecastTxIds(overlayFirst.body));
  expect(forecastTxIds(overlayFirst.body)).toEqual([row.id]);
  expect(forecastTxIds(overlayFirst.body)).not.toContain(control.id);
  // SINGLE RESOLUTION: the contested row is reported once, under the candidate.
  // The other-rule set of the same pass is empty, and the data is untouched.
  expect(baselineTxIds(overlayFirst.body)).toEqual([]);
  expect(overlayFirst.body.baseline.matchResult.matchedRules).toEqual([]);
  expect(project(overlayFirst.body.baseline.matchResult)).toEqual([]);
  expect(overlayFirst.body.breakdown).toMatchObject({ candidateWins: 1, claimedByOtherRules: 0, uncovered: 1 });
  // Adding the candidate did not double count the row: the eligible rows are
  // fully accounted for by one candidate win plus one uncovered row.
  expect(overlayFirst.body.breakdown.eligibleRows).toBe(2);
  expect(overlayFirst.body.breakdown.candidateWins + overlayFirst.body.breakdown.claimedByOtherRules
    + overlayFirst.body.breakdown.ambiguous + overlayFirst.body.breakdown.uncovered).toBe(2);
});

// ─── (k) single resolution: every row attributed exactly once ─────
it('BR-02 (k): one resolution attributes each eligible row exactly once (candidate, other rule or ambiguity)', async () => {
  const ctx = await scaffold();
  const candidateRow = await seed(ctx, ctx.statementA.id, '2026-09-12', 'BR02-K candidate region payment', -20);
  const otherRow = await seed(ctx, ctx.statementA.id, '2026-09-12', 'BR02-K other region payment', -30);
  const competitor = await activeRule(ctx, {
    name: 'BR02-K broad competitor',
    descriptionValue: 'BR02-K',
    priority: 9,
    glAccountId: ctx.expenseGl.id,
  });
  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);

  const result = await simulateCandidate(ctx, {
    candidate: {
      name: 'BR02-K narrow candidate',
      conditions: [condition('description', 'contains', 'BR02-K candidate region')],
      transactionDirection: 'debit',
      priority: 1,
    },
  });
  // The non-reviewed engine path is read in the same guarded window.
  const plain = await matchTransactions(ctx.company.id);
  await expectNoWrites(ctx, before, 'after single-resolution candidate simulation');

  expect(result.status).toBe(200);
  const candidateIds = forecastTxIds(result.body);
  const otherIds = baselineTxIds(result.body);
  expect(candidateIds).toEqual([candidateRow.id]);
  // The other rule keeps, in the SAME resolution, only the row it still wins;
  // the contested row the candidate took is never attributed to it.
  expect(otherIds).toEqual([otherRow.id]);
  expect(result.body.baseline.matchResult.matchedRules.map((entry) => ({ id: entry.rule.id, txIds: [...entry.txIds].sort() })))
    .toEqual([{ id: competitor.id, txIds: [otherRow.id] }]);
  expect(result.body.baseline.matchResult.totalCount).toBe(1);
  expect(result.body.baseline.matchResult.totalAmount).toBe(-30);

  // No row is adjudicated twice across the candidate set and the other-rule set.
  const adjudicated = [...candidateIds, ...otherIds];
  expect(new Set(adjudicated).size).toBe(adjudicated.length);
  expect(candidateIds.filter((id) => otherIds.includes(id))).toEqual([]);

  // Adding the candidate did not double count: every eligible row is a candidate
  // win, an other-rule win, ambiguous, or honestly uncovered.
  const { eligibleRows, candidateWins, claimedByOtherRules, ambiguous, uncovered } = result.body.breakdown;
  expect({ eligibleRows, candidateWins, claimedByOtherRules, ambiguous, uncovered })
    .toEqual({ eligibleRows: 2, candidateWins: 1, claimedByOtherRules: 1, ambiguous: 0, uncovered: 0 });
  expect(candidateWins + claimedByOtherRules + ambiguous + uncovered).toBe(eligibleRows);
  expect(result.body.breakdown.claimedByOtherRulesTxIds).toEqual([otherRow.id]);
  expect(adjudicated.sort()).toEqual([candidateRow.id, otherRow.id].sort());

  // PRESERVE: without the candidate both rows belong to the competitor.
  expect(plain.matchedRules.map((entry) => ({ id: entry.rule.id, txIds: [...entry.txIds].sort() })))
    .toEqual([{ id: competitor.id, txIds: [candidateRow.id, otherRow.id].sort() }]);
  expect(plain.totalCount).toBe(2);
});

// ─── validation contract of the new route ────────────────────────
it('BR-02 validation: rejected candidates answer 400 with the write-path messages and change nothing', async () => {
  const ctx = await scaffold();
  await seed(ctx, ctx.statementA.id, '2026-09-11', 'BR02-V validation movement', -20);
  await activeRule(ctx, {
    name: 'BR02-V existing rule',
    descriptionValue: 'BR02-V validation',
    priority: 3,
    glAccountId: ctx.expenseGl.id,
  });

  const cases: Array<{ body: unknown; error: string }> = [
    { body: {}, error: 'candidate.conditions must be a non-empty array' },
    { body: { candidate: {} }, error: 'candidate.conditions must be a non-empty array' },
    { body: { candidate: { conditions: [] } }, error: 'candidate.conditions must be a non-empty array' },
    {
      body: { candidate: { conditions: [{ field: 'description', operator: 'regex', value: 'x' }] } },
      error: 'condition operator must be one of: contains, starts_with, ends_with, equals, amount_greater, amount_less, greater_than, less_than',
    },
    {
      body: { candidate: { conditions: [{ field: 'description', operator: 'contains', value: '   ' }] } },
      error: 'condition value cannot be empty',
    },
    {
      body: { candidate: { conditions: [condition('amount', 'amount_greater', 'not-a-number')] } },
      error: 'condition value must be a number for amount conditions',
    },
    {
      body: { candidate: { conditions: [condition('amount', 'greater_than', '*')] } },
      // The write path checks the numeric value before the wildcard barrier, so a
      // wildcard on an amount operator is rejected with the numeric message first.
      error: 'condition value must be a number for amount conditions',
    },
    {
      body: { candidate: { conditions: [condition('description', 'contains', 'BR02-V validation')], priority: 42 } },
      error: 'priority must be between 0 and 20',
    },
    {
      body: { candidate: { conditions: [condition('description', 'contains', 'BR02-V validation')], priority: 1.5 } },
      error: 'priority must be between 0 and 20',
    },
    {
      body: { candidate: { conditions: [condition('description', 'contains', 'BR02-V validation')], transactionDirection: 'sideways' } },
      error: 'transactionDirection must be one of: any, debit, credit',
    },
    {
      body: { candidate: { conditions: [condition('description', 'contains', 'BR02-V validation')], intent: 'not-an-intent' } },
      error: 'Invalid intent value',
    },
    {
      body: { candidate: { conditions: [condition('description', 'contains', 'BR02-V validation')], bankAccountId: 'foreign-bank-account' } },
      error: 'Source bank account not found or forbidden',
    },
    {
      body: {
        candidate: {
          conditions: [condition('description', 'contains', 'BR02-V validation'), condition('bankAccountId', 'equals', 'other-account')],
          bankAccountId: ctx.accountA.id,
        },
      },
      error: 'bankAccountId does not match the bankAccountId condition',
    },
    {
      body: { candidate: { conditions: [condition('description', 'contains', 'BR02-V validation')], glAccountId: 'foreign-gl-account' } },
      error: 'GL account not found or forbidden',
    },
    {
      body: { candidate: { conditions: [condition('description', 'contains', 'BR02-V validation')] }, limit: 0 },
      error: 'limit is not supported by the candidate forecast: the engine uses the company batch cap',
    },
  ];

  writeCalls.length = 0;
  const before = await companyRowCounts(ctx.company.id);
  const observed: Array<{ label: string; status: number; error?: string }> = [];

  for (const [index, entry] of cases.entries()) {
    const result = await simulateCandidate(ctx, entry.body);
    observed.push({ label: `case-${index + 1}`, status: result.status, error: (result.body as unknown as { error?: string }).error });
    expect({ label: `case-${index + 1}`, status: result.status, error: (result.body as unknown as { error?: string }).error })
      .toEqual({ label: `case-${index + 1}`, status: 400, error: entry.error });
  }

  await expectNoWrites(ctx, before, 'after rejected candidate requests');
  expect(observed).toHaveLength(cases.length);
  expect(await db.bankRule.count({ where: { companyId: ctx.company.id } })).toBe(1);
});
