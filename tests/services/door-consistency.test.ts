// ─── Door consistency (differential suite) ──────────────────────────────
//
// The SAME scenarios driven through BOTH rule-creation/apply doors:
//   - manual door: a rule created through the API/form shape (POST
//     /api/bank-rules), then apply-all and the single/reviewed apply;
//   - assistant door: the reviewed candidate (buildReviewedCandidate /
//     submitReviewedCandidate) and the reviewed apply.
//
// Each test seals one property by asserting the SAME outcome on both sides:
//   1. Matches: preview count and matched set for an equivalent draft.
//   2. Conflict: two active rules matching one movement → same conflict
//      verdict, same competing rule ids, no write on either side.
//   3. Write and entry: same classification (account, rule) and same posted
//      journal entry (accounts, amounts, direction).
//   4. Idempotency: applying twice through either door leaves one entry.
//   5. Amount vs text: an amount draft compares the amount, a description
//      draft compares the text — identically across the doors.
//
// The harness is the in-memory Prisma executor from
// tests/services/reviewed-rule-matching.test.ts (extended with rule creation),
// so every service below runs for real: the route, the normalizer, the
// evaluator, the engines, the single-apply service and the journal writer.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  ledger: null as any,
  state: null as any,
}));

vi.mock('@/lib/db', () => ({
  db: new Proxy({}, { get: (_target, prop) => h.ledger[prop as string] }),
}));
vi.mock('@/lib/audit', () => ({
  createAuditLogWithRetry: vi.fn(async (entry: { action: string; entityId?: string | null }) => {
    h.state?.audits.push(entry);
  }),
}));
vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({
  requireCompanyContext: () => ({ companyId: 'company-1', userId: 'user-1' }),
}));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: vi.fn(async () => undefined) }));
vi.mock('@/lib/module-entitlement-guard', () => ({
  requireModuleEntitlement: vi.fn(async () => undefined),
}));

import { POST as createRuleRoute } from '@/app/api/bank-rules/route';
import { previewRuleDraft } from '@/lib/services/rule-draft-preview';
import {
  executeApplyAll,
  findConflictingMovement,
  matchTransactions,
} from '@/lib/services/apply-all-engine';
import {
  activateReviewedRule,
  applyReviewedRule,
  reviewedApplyPreview,
} from '@/lib/services/reviewed-activation-service';
import { normalizeRuleForPrecedence } from '@/lib/services/rule-precedence-compat';
import { ScopedRuleWriteError } from '@/lib/services/scoped-bank-rule-write';
import {
  buildReviewedCandidate,
  previewKey,
  submitReviewedCandidate,
} from '@/components/learning/reviewed-rule-candidate';
import type { ReviewedRuleContext } from '@/components/learning/ConversationalRuleBuilder';

// ─── Fixture identities (shared by both doors) ──────────────────────────

const COMPANY = 'company-1';
const USER = 'user-1';
const BANK_GL = 'gl-bank';
const EXPENSE_GL = 'gl-exp';
const BANK_ACCOUNT = 'bank-1';
const STATEMENT = 'st-1';

const BANK_SCOPE_CONDITION = { field: 'bankAccountId', operator: 'equals', value: BANK_ACCOUNT };
const RENT_CONDITION = { field: 'description', operator: 'equals', value: 'RENTA MAYO' };
const RULE_NAME = 'Inmobiliaria Sur · Monthly office rent';

type Row = Record<string, any>;

interface Ledger {
  state: {
    rules: Row[];
    statements: Row[];
    bankAccounts: Row[];
    movements: Row[];
    glAccounts: Row[];
    journalEntries: Row[];
    journalLines: Row[];
    ruleApplyRecords: Row[];
    pendingApprovals: Row[];
    fiscalPeriods: Row[];
    audits: Array<{ action: string; entityId?: string | null }>;
    head: { lastHash: string | null; lastEntryId: string | null };
    seq: number;
  };
  root: any;
  runTx: <T>(work: (tx: any) => Promise<T>) => Promise<T>;
}

/**
 * Minimal in-memory Prisma executor (same shape as the known-good ledger in
 * tests/services/reviewed-rule-matching.test.ts, plus the writes a rule
 * creation performs).
 */
function makeLedger(seed: { movements: Array<Partial<Row>> }): Ledger {
  const state = {
    rules: [] as Row[],
    statements: [{ id: STATEMENT, companyId: COMPANY, bankAccountId: BANK_ACCOUNT }],
    bankAccounts: [{ id: BANK_ACCOUNT, companyId: COMPANY, glAccountId: BANK_GL, isActive: true }],
    glAccounts: [
      { id: BANK_GL, companyId: COMPANY, code: '1000', name: 'Cash', accountType: 'asset', normalBalance: 'debit', balance: 0, isActive: true },
      { id: EXPENSE_GL, companyId: COMPANY, code: '6010', name: 'Rent expense', accountType: 'expense', normalBalance: 'debit', balance: 0, isActive: true },
    ],
    movements: seed.movements.map((movement, index) => ({
      id: movement.id ?? `m${index + 1}`,
      statementId: STATEMENT,
      date: new Date('2026-01-15'),
      description: 'RENTA MAYO',
      amount: -1500,
      importHash: null,
      status: 'unreviewed',
      isReconciled: false,
      isIgnored: false,
      glAccountId: null,
      matchedRuleId: null,
      journalEntryId: null,
      journalLineId: null,
      ruleApplyRecordId: null,
      ...movement,
    })),
    journalEntries: [] as Row[],
    journalLines: [] as Row[],
    ruleApplyRecords: [] as Row[],
    pendingApprovals: [] as Row[],
    fiscalPeriods: [] as Row[],
    audits: [] as Array<{ action: string; entityId?: string | null }>,
    head: { lastHash: null as string | null, lastEntryId: null as string | null },
    seq: 0,
  };

  const nextId = (prefix: string) => `${prefix}-${++state.seq}`;

  const matches = (row: Row, where: any): boolean => {
    if (!where) return true;
    const andClauses = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
    if (!andClauses.every((clause: any) => matches(row, clause))) return false;
    const orClauses = Array.isArray(where.OR) ? where.OR : where.OR ? [where.OR] : [];
    if (orClauses.length > 0 && !orClauses.some((clause: any) => matches(row, clause))) return false;
    return Object.entries(where)
      .filter(([key]) => key !== 'AND' && key !== 'OR')
      .every(([key, cond]: [string, any]) => {
        const value = row[key];
        if (cond === null) return value === null;
        if (typeof cond === 'object' && cond !== null) {
          if ('in' in cond) return (cond.in as any[]).includes(value);
          if ('notIn' in cond) return !(cond.notIn as any[]).includes(value);
          if ('not' in cond) return cond.not === null ? value !== null : value !== cond.not;
          if ('lt' in cond) return new Date(value).getTime() < new Date(cond.lt).getTime();
          if ('lte' in cond && new Date(value).getTime() > new Date(cond.lte).getTime()) return false;
          if ('gte' in cond && new Date(value).getTime() < new Date(cond.gte).getTime()) return false;
          return true;
        }
        return value === cond;
      });
  };

  const tx: any = {
    company: {
      findUnique: async ({ where }: any) => (
        where.id === COMPANY
          ? { id: COMPANY, maxApplyTransactions: 100, entityFirstMode: false }
          : null
      ),
    },
    entityContext: { findMany: async () => [] },
    pendingApproval: { findMany: async () => state.pendingApprovals },
    fiscalPeriod: {
      findFirst: async ({ where }: any) => state.fiscalPeriods.find(p => matches(p, where)) ?? null,
    },
    glAccount: {
      findMany: async ({ where }: any) => state.glAccounts.filter(g => matches(g, where)),
      findFirst: async ({ where }: any) => state.glAccounts.find(g => matches(g, where)) ?? null,
      findUnique: async ({ where }: any) => state.glAccounts.find(g => g.id === where.id) ?? null,
      update: async ({ where, data }: any) => {
        const row = state.glAccounts.find(g => g.id === where.id);
        if (!row) throw new Error('GlAccount not found');
        Object.assign(row, data);
        return row;
      },
    },
    bankAccount: {
      findFirst: async ({ where }: any) => state.bankAccounts.find(b => matches(b, where)) ?? null,
      findMany: async ({ where }: any) => state.bankAccounts.filter(b => matches(b, where)),
    },
    bankStatement: {
      findMany: async ({ where }: any) => state.statements.filter(s => matches(s, where)),
    },
    bankRule: {
      findMany: async ({ where }: any) => state.rules.filter(r => matches(r, where)),
      findFirst: async ({ where }: any) => state.rules.find(r => matches(r, where)) ?? null,
      create: async ({ data }: any) => {
        const row: Row = {
          id: nextId('rule'),
          conditionType: null,
          conditionValue: null,
          conditions: null,
          transactionDirection: 'any',
          glAccountId: null,
          debitGlAccountId: null,
          creditGlAccountId: null,
          priority: 10,
          isActive: false,
          createdAt: new Date('2026-01-01'),
          updatedAt: new Date('2026-01-01'),
        };
        // Prisma drops undefined fields: the nullable column keeps its null.
        for (const [key, value] of Object.entries(data)) if (value !== undefined) row[key] = value;
        state.rules.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = state.rules.find(r => matches(r, where));
        if (!row) throw new Error('BankRule not found');
        Object.assign(row, data);
        return row;
      },
    },
    bankTransaction: {
      findMany: async ({ where }: any) => state.movements.filter(m => matches(m, where)),
      updateManyAndReturn: async ({ where, data }: any) => {
        const rows = state.movements.filter(m => matches(m, where));
        for (const row of rows) Object.assign(row, data);
        return rows.map(row => ({ id: row.id }));
      },
      updateMany: async ({ where, data }: any) => {
        const rows = state.movements.filter(m => matches(m, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      update: async ({ where, data }: any) => {
        const row = state.movements.find(m => matches(m, where));
        if (!row) throw new Error('BankTransaction not found');
        Object.assign(row, data);
        return row;
      },
    },
    ruleApplyRecord: {
      create: async ({ data }: any) => {
        const row = { id: nextId('rar'), ...data };
        state.ruleApplyRecords.push(row);
        return row;
      },
    },
    journalEntry: {
      create: async ({ data }: any) => {
        const entryId = nextId('je');
        const lines = (data.lines?.create ?? []).map((line: any) => ({ id: nextId('jl'), entryId, ...line }));
        state.journalLines.push(...lines);
        const entry = {
          id: entryId,
          companyId: data.companyId,
          date: data.date,
          description: data.description,
          reference: null,
          status: data.status,
          hash: null,
          previousHash: null,
          hashVersion: null,
          ruleApplyRecordId: null,
        };
        state.journalEntries.push(entry);
        return entry;
      },
      findUnique: async ({ where }: any) => {
        const entry = state.journalEntries.find(e => e.id === where.id);
        if (!entry) return null;
        return { ...entry, lines: state.journalLines.filter(l => l.entryId === entry.id) };
      },
      findMany: async ({ where }: any) => state.journalEntries.filter(e => matches(e, where)),
      findFirst: async ({ where }: any) => state.journalEntries.find(e => matches(e, where)) ?? null,
      update: async ({ where, data }: any) => {
        const entry = state.journalEntries.find(e => e.id === where.id);
        if (!entry) throw new Error('JournalEntry not found');
        Object.assign(entry, data);
        return entry;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = state.journalEntries.filter(e => matches(e, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
    },
    journalLine: {
      aggregate: async ({ where }: any) => {
        const entryIds = state.journalEntries.filter(e => matches(e, where.entry)).map(e => e.id);
        const lines = state.journalLines.filter(l => l.glAccountId === where.glAccountId && entryIds.includes(l.entryId));
        return {
          _sum: {
            debit: lines.reduce((sum, l) => sum + Number(l.debit ?? 0), 0),
            credit: lines.reduce((sum, l) => sum + Number(l.credit ?? 0), 0),
          },
        };
      },
    },
    // Locks arrive as Prisma.Sql (not an array) and are ignored; the JH2 chain
    // head arrives as a tagged template (array) and is answered from `head`.
    $queryRaw: async (first: any) => (
      Array.isArray(first) ? [{ lastHash: state.head.lastHash, lastEntryId: state.head.lastEntryId }] : []
    ),
    $executeRawUnsafe: async (_sql: string, hash: string, entryId: string) => {
      state.head = { lastHash: hash, lastEntryId: entryId };
      return 1;
    },
  };

  const runTx = async <T>(work: (executor: any) => Promise<T>): Promise<T> => {
    const snapshot = structuredClone(state);
    try {
      return await work(tx);
    } catch (error) {
      Object.assign(state, snapshot);
      throw error;
    }
  };
  tx.$transaction = runTx;

  return { state, root: tx, runTx };
}

function installLedger(seed: { movements: Array<Partial<Row>> }): Ledger {
  const ledger = makeLedger(seed);
  h.ledger = ledger.root;
  h.state = ledger.state;
  return ledger;
}

beforeEach(() => {
  h.ledger = null;
  h.state = null;
});

// ─── The two doors ──────────────────────────────────────────────────────

/** The form/API shape: the stored `conditions` array plus the direction. */
function manualBody(condition: Row, overrides: Row = {}) {
  return {
    name: RULE_NAME,
    transactionDirection: 'debit',
    glAccountId: EXPENSE_GL,
    conditions: [condition, BANK_SCOPE_CONDITION],
    ...overrides,
  };
}

function reviewedContext(description: string, amountCents: number): ReviewedRuleContext {
  return {
    entityId: 'entity-1',
    entityName: 'Inmobiliaria Sur',
    group: {
      id: 'group-1',
      bankAccountId: BANK_ACCOUNT,
      direction: amountCents < 0 ? 'debit' : 'credit',
      description,
      concept: null,
      occurrences: 1,
      amountCents,
      complete: true,
      members: [{ transactionId: 'm1', description, date: '2026-01-15', amountCents }],
    },
    account: { id: EXPENSE_GL, code: '6010', name: 'Rent expense' },
    meaning: 'Monthly office rent',
  };
}

/** The assistant shape: built by the reviewed candidate, submitted via its own helper. */
function reviewedCandidate(condition: Row, description: string, amountCents: number) {
  const context = reviewedContext(description, amountCents);
  const candidate = buildReviewedCandidate(COMPANY, context, condition, previewKey(COMPANY, context, condition));
  if (!candidate.ok) throw new Error(`expected a valid reviewed candidate, got ${candidate.reason}`);
  return candidate;
}

async function postRule(body: Record<string, unknown>) {
  const response = await createRuleRoute(
    new NextRequest('http://localhost/api/bank-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({}) },
  );
  return { status: response.status, body: await response.json() as any };
}

async function createManualRule(condition: Row, overrides: Row = {}): Promise<string> {
  const created = await postRule(manualBody(condition, overrides));
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.data.id as string;
}

async function createReviewedRule(condition: Row, description: string, amountCents: number): Promise<string> {
  const candidate = reviewedCandidate(condition, description, amountCents);
  return submitReviewedCandidate(COMPANY, candidate, async (url, init) => {
    const response = await createRuleRoute(
      new NextRequest(`http://localhost${url}`, init),
      { params: Promise.resolve({}) },
    );
    return response;
  });
}

/** Scoped rules (from either door) activate through the same reviewed activation. */
async function activateRule(ruleId: string) {
  return activateReviewedRule(COMPANY, ruleId, USER);
}

// ─── Shared observations ────────────────────────────────────────────────

const sorted = (ids: readonly string[]) => [...ids].sort();

function matchedIdsFromEngine(match: Awaited<ReturnType<typeof matchTransactions>>): string[] {
  return sorted(match.matchedRules.flatMap(rule => rule.txIds));
}

function classificationOf(ledger: Ledger, ownRuleId: string) {
  const [movement] = ledger.state.movements;
  const [entry] = ledger.state.journalEntries;
  return {
    account: movement.glAccountId,
    matchedOwnRule: movement.matchedRuleId === ownRuleId,
    linkedToEntry: entry !== undefined && movement.journalEntryId === entry.id,
    entryStatus: entry?.status,
    entryDescription: entry?.description,
    lines: ledger.state.journalLines
      .filter(line => line.entryId === entry?.id)
      .map(line => ({
        account: line.glAccountId,
        debit: Number(line.debit ?? 0),
        credit: Number(line.credit ?? 0),
      }))
      .sort((a, b) => a.account.localeCompare(b.account)),
    applyRecords: ledger.state.ruleApplyRecords.length,
  };
}

// ─── 0. The draft is the same shape whichever door produced it ──────────

describe('a rule draft is the same shape whichever door produced it', () => {
  it('stores the same rule from either door and the same normalizer reads it', async () => {
    const movements = [{ id: 'm1', description: 'RENTA MAYO', amount: -1500 }];

    const manualLedger = installLedger({ movements });
    await createManualRule(RENT_CONDITION);
    const manualStored = manualLedger.state.rules[0];

    const reviewedLedger = installLedger({ movements });
    await createReviewedRule(RENT_CONDITION, 'RENTA MAYO', -150000);
    const reviewedStored = reviewedLedger.state.rules[0];

    const shape = (rule: Row) => ({
      name: rule.name,
      conditions: rule.conditions,
      conditionType: rule.conditionType,
      conditionValue: rule.conditionValue,
      transactionDirection: rule.transactionDirection,
      glAccountId: rule.glAccountId,
      debitGlAccountId: rule.debitGlAccountId,
      creditGlAccountId: rule.creditGlAccountId,
      priority: rule.priority,
      isActive: rule.isActive,
    });

    expect(shape(reviewedStored)).toEqual(shape(manualStored));
    expect(shape(manualStored)).toEqual({
      name: RULE_NAME,
      conditions: [RENT_CONDITION, BANK_SCOPE_CONDITION],
      conditionType: 'equals',
      conditionValue: 'RENTA MAYO',
      transactionDirection: 'debit',
      glAccountId: EXPENSE_GL,
      debitGlAccountId: EXPENSE_GL,
      creditGlAccountId: null,
      priority: 10,
      isActive: false,
    });
    // The same validator/normalizer decides for both.
    expect(normalizeRuleForPrecedence(reviewedStored as any))
      .toEqual(normalizeRuleForPrecedence(manualStored as any));
    expect(normalizeRuleForPrecedence(manualStored as any)).toEqual([
      { type: 'description_eq', value: 'RENTA MAYO' },
      { type: 'bank_account_eq', value: BANK_ACCOUNT },
    ]);
  });
});

// ─── 1. Matches ─────────────────────────────────────────────────────────

describe('the preview count and the matched set are the same on both doors', () => {
  it('answers the same count and the same movements for an equivalent draft', async () => {
    const movements = [
      { id: 'm1', description: 'RENTA MAYO', amount: -1500, date: new Date('2026-01-10') },
      { id: 'm2', description: 'RENTA MAYO', amount: -900, date: new Date('2026-01-11') },
      { id: 'm3', description: 'UBER TRIP', amount: -20, date: new Date('2026-01-12') },
    ];

    // Manual door: the shared draft preview, then apply-all's matcher.
    const manualLedger = installLedger({ movements });
    const manualPreview = await previewRuleDraft(COMPANY, manualBody(RENT_CONDITION));
    const manualRuleId = await createManualRule(RENT_CONDITION);
    await activateRule(manualRuleId);
    const manualMatch = await matchTransactions(COMPANY);
    const manualSharedPreview = await previewRuleDraft(COMPANY, {
      conditions: manualLedger.state.rules[0].conditions,
      transactionDirection: manualLedger.state.rules[0].transactionDirection,
    });

    // Assistant door: the reviewed candidate, its activation count and its
    // reviewed apply preview.
    const reviewedLedger = installLedger({ movements });
    const reviewedRuleId = await createReviewedRule(RENT_CONDITION, 'RENTA MAYO', -150000);
    const reviewedActivation = await activateRule(reviewedRuleId);
    const reviewedPreview = await reviewedApplyPreview(COMPANY, reviewedRuleId, '2026-01');
    const reviewedSharedPreview = await previewRuleDraft(COMPANY, {
      conditions: reviewedLedger.state.rules[0].conditions,
      transactionDirection: reviewedLedger.state.rules[0].transactionDirection,
    });

    expect(manualPreview.matchCount).toBe(2);
    expect(sorted(manualPreview.sample.map(sample => sample.id))).toEqual(['m1', 'm2']);
    expect(manualSharedPreview.matchCount).toBe(2);
    expect(manualMatch.totalCount).toBe(2);
    expect(matchedIdsFromEngine(manualMatch)).toEqual(['m1', 'm2']);

    expect(reviewedActivation.matchedPreviewCount).toBe(2);
    expect(reviewedSharedPreview.matchCount).toBe(2);
    expect(reviewedPreview.totalCount).toBe(2);
    expect(sorted(reviewedPreview.matchedRules[0].txIds)).toEqual(['m1', 'm2']);

    // Every door, every preview and both engines name the same set.
    expect(matchedIdsFromEngine(manualMatch)).toEqual(sorted(reviewedPreview.matchedRules[0].txIds));
    expect(reviewedSharedPreview.matchCount).toBe(manualSharedPreview.matchCount);
  });
});

// ─── 2. Conflict ────────────────────────────────────────────────────────

describe('two active rules matching one movement are the same conflict on both doors', () => {
  const GAS_MOVEMENT = {
    id: 'm1',
    description: 'GAS STATION PAYMENT',
    amount: -45.5,
    date: new Date('2026-01-15'),
  };
  const GAS_CONDITION = { field: 'description', operator: 'equals', value: 'GAS STATION PAYMENT' };
  const competitorBody = () => ({
    name: 'Station rule',
    transactionDirection: 'debit',
    glAccountId: EXPENSE_GL,
    priority: 20,
    conditions: [{ field: 'description', operator: 'contains', value: 'STATION' }],
  });

  function assertNoWrite(ledger: Ledger) {
    const [movement] = ledger.state.movements;
    expect(movement.glAccountId).toBeNull();
    expect(movement.matchedRuleId).toBeNull();
    expect(movement.journalEntryId).toBeNull();
    expect(ledger.state.journalEntries).toHaveLength(0);
    expect(ledger.state.ruleApplyRecords).toHaveLength(0);
    expect(ledger.state.audits.filter(audit => audit.action === 'RULE_APPLIED')).toHaveLength(0);
  }

  it('reports both competing rule ids and writes nothing from either door', async () => {
    // Manual door: apply-all's conflict report and its write pass.
    const manualLedger = installLedger({ movements: [GAS_MOVEMENT] });
    const manualRuleId = await createManualRule(GAS_CONDITION);
    const manualCompetitor = await postRule(competitorBody());
    expect(manualCompetitor.status, JSON.stringify(manualCompetitor.body)).toBe(201);
    await activateRule(manualRuleId);

    const manualMatch = await matchTransactions(COMPANY);
    expect(manualMatch.totalCount).toBe(0);
    expect(manualMatch.conflicts).toHaveLength(1);
    const manualConflictRuleIds = sorted(manualMatch.conflicts![0].rules.map(rule => rule.id));
    expect(manualConflictRuleIds).toEqual(sorted([manualRuleId, manualCompetitor.body.data.id]));
    expect(manualMatch.conflicts![0].rules.map(rule => rule.name)).toEqual([RULE_NAME, 'Station rule']);

    const manualApply = await manualLedger.runTx(tx =>
      executeApplyAll(COMPANY, tx, manualMatch, { userId: USER, origin: 'batch' }));
    expect(manualApply.appliedCount).toBe(0);
    assertNoWrite(manualLedger);

    // Assistant door: the reviewed candidate rule against the same competitor.
    const reviewedLedger = installLedger({ movements: [GAS_MOVEMENT] });
    const reviewedRuleId = await createReviewedRule(GAS_CONDITION, 'GAS STATION PAYMENT', -4550);
    const reviewedCompetitor = await postRule(competitorBody());
    expect(reviewedCompetitor.status, JSON.stringify(reviewedCompetitor.body)).toBe(201);
    await activateRule(reviewedRuleId);

    // The shared conflict notion, over the same movement.
    const conflict = await findConflictingMovement(reviewedLedger.root, COMPANY, [
      {
        id: GAS_MOVEMENT.id,
        date: GAS_MOVEMENT.date,
        description: GAS_MOVEMENT.description,
        amount: GAS_MOVEMENT.amount,
        bankAccountId: BANK_ACCOUNT,
      },
    ]);
    expect(conflict).not.toBeNull();
    const reviewedConflictRuleIds = sorted(conflict!.rules.map(rule => rule.id));
    expect(reviewedConflictRuleIds).toEqual(sorted([reviewedRuleId, reviewedCompetitor.body.data.id]));
    expect(reviewedConflictRuleIds).toEqual(manualConflictRuleIds);

    // The reviewed apply refuses with the same verdict and names both rules.
    const rejection = await applyReviewedRule(COMPANY, reviewedRuleId, USER, {
      reviewedTxIds: ['m1'],
      period: '2026-01',
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(rejection).toBeInstanceOf(ScopedRuleWriteError);
    const conflictError = rejection as ScopedRuleWriteError;
    expect(conflictError.statusCode).toBe(409);
    expect(conflictError.message).toContain(RULE_NAME);
    expect(conflictError.message).toContain('Station rule');
    assertNoWrite(reviewedLedger);
  });
});

// ─── 3. Write and entry ─────────────────────────────────────────────────

describe('the same movement and equivalent rule classify and post identically from either door', () => {
  it('writes the same account and the same posted journal entry on both doors', async () => {
    const movements = [{ id: 'm1', description: 'RENTA MAYO', amount: -1500, date: new Date('2026-01-15') }];

    // Manual door: apply-all.
    const manualLedger = installLedger({ movements });
    const manualRuleId = await createManualRule(RENT_CONDITION);
    await activateRule(manualRuleId);
    const manualMatch = await matchTransactions(COMPANY);
    const manualApply = await manualLedger.runTx(tx =>
      executeApplyAll(COMPANY, tx, manualMatch, { userId: USER, origin: 'batch' }));
    expect(manualApply).toMatchObject({ appliedCount: 1, journalEntryCount: 1 });

    // Assistant door: the reviewed apply.
    const reviewedLedger = installLedger({ movements });
    const reviewedRuleId = await createReviewedRule(RENT_CONDITION, 'RENTA MAYO', -150000);
    await activateRule(reviewedRuleId);
    const reviewedApply = await applyReviewedRule(COMPANY, reviewedRuleId, USER, {
      reviewedTxIds: ['m1'],
      period: '2026-01',
    });
    expect(reviewedApply).toEqual({ appliedCount: 1, status: 'APPLIED' });

    const manual = classificationOf(manualLedger, manualRuleId);
    const reviewed = classificationOf(reviewedLedger, reviewedRuleId);

    expect(reviewed).toEqual(manual);
    // Withdrawal: Dr the rule's expense account / Cr the source bank account.
    expect(manual).toEqual({
      account: EXPENSE_GL,
      matchedOwnRule: true,
      linkedToEntry: true,
      entryStatus: 'posted',
      entryDescription: 'Bank: RENTA MAYO',
      lines: [
        { account: BANK_GL, debit: 0, credit: 1500 },
        { account: EXPENSE_GL, debit: 1500, credit: 0 },
      ],
      applyRecords: 1,
    });
  });
});

// ─── 4. Idempotency ─────────────────────────────────────────────────────

describe('applying twice through either door leaves exactly one entry', () => {
  it('keeps one journal entry and one apply record when the same rule is applied twice', async () => {
    const movements = [{ id: 'm1', description: 'RENTA MAYO', amount: -1500, date: new Date('2026-01-15') }];

    // Manual door: apply-all twice.
    const manualLedger = installLedger({ movements });
    const manualRuleId = await createManualRule(RENT_CONDITION);
    await activateRule(manualRuleId);
    const firstManualMatch = await matchTransactions(COMPANY);
    const firstManualApply = await manualLedger.runTx(tx =>
      executeApplyAll(COMPANY, tx, firstManualMatch, { userId: USER, origin: 'batch' }));
    const secondManualMatch = await matchTransactions(COMPANY);
    const secondManualApply = await manualLedger.runTx(tx =>
      executeApplyAll(COMPANY, tx, secondManualMatch, { userId: USER, origin: 'batch' }));
    expect(firstManualApply.appliedCount).toBe(1);
    expect(secondManualMatch.totalCount).toBe(0);
    expect(secondManualApply.appliedCount).toBe(0);
    expect(manualLedger.state.journalEntries).toHaveLength(1);
    expect(manualLedger.state.ruleApplyRecords).toHaveLength(1);

    // Assistant door: the reviewed apply twice.
    const reviewedLedger = installLedger({ movements });
    const reviewedRuleId = await createReviewedRule(RENT_CONDITION, 'RENTA MAYO', -150000);
    await activateRule(reviewedRuleId);
    const firstReviewedApply = await applyReviewedRule(COMPANY, reviewedRuleId, USER, {
      reviewedTxIds: ['m1'],
      period: '2026-01',
    });
    const secondReviewedApply = await applyReviewedRule(COMPANY, reviewedRuleId, USER);
    expect(firstReviewedApply).toEqual({ appliedCount: 1, status: 'APPLIED' });
    expect(secondReviewedApply).toEqual({ appliedCount: 0, status: 'APPLIED' });
    expect(reviewedLedger.state.journalEntries).toHaveLength(1);
    expect(reviewedLedger.state.ruleApplyRecords).toHaveLength(1);

    // Both doors leave the same single entry.
    expect(classificationOf(reviewedLedger, reviewedRuleId))
      .toEqual(classificationOf(manualLedger, manualRuleId));
  });
});

// ─── 5. Amount vs text ──────────────────────────────────────────────────

describe('an amount draft compares the amount and a description draft compares the text, on both doors', () => {
  const movements = [
    // Description carries "50", amount is 20: an amount draft must NOT match it.
    { id: 't1', description: 'CLIENTE 50', amount: -20, date: new Date('2026-01-10') },
    { id: 't2', description: 'PAGO PROVEEDOR', amount: -500, date: new Date('2026-01-11') },
  ];
  const AMOUNT_DRAFT = { field: 'amount', operator: 'amount_greater', value: '50' };
  const TEXT_DRAFT = { field: 'description', operator: 'contains', value: 'CLIENTE' };

  it('matches by amount and by text identically through apply-all and the reviewed apply', async () => {
    const runDraft = async (condition: Row) => {
      // Manual door: the shared draft preview, apply-all's match and apply-all's write.
      const manualLedger = installLedger({ movements });
      const preview = await previewRuleDraft(COMPANY, manualBody(condition));
      const manualRuleId = await createManualRule(condition);
      await activateRule(manualRuleId);
      const manualMatch = await matchTransactions(COMPANY);
      await manualLedger.runTx(tx =>
        executeApplyAll(COMPANY, tx, manualMatch, { userId: USER, origin: 'batch' }));
      const manualSide = {
        previewCount: preview.matchCount,
        previewSample: sorted(preview.sample.map(sample => sample.id)),
        matched: matchedIdsFromEngine(manualMatch),
        classification: classificationOf(manualLedger, manualRuleId),
      };

      // Assistant door: reviewed preview and reviewed apply for the same draft.
      // (buildReviewedCandidate only carries description conditions, so the
      // draft itself is stored through the shared creation API here; what this
      // side seals is the reviewed apply door.)
      const reviewedLedger = installLedger({ movements });
      const reviewedRuleId = await createManualRule(condition);
      await activateRule(reviewedRuleId);
      const reviewedPreview = await reviewedApplyPreview(COMPANY, reviewedRuleId, '2026-01');
      await applyReviewedRule(COMPANY, reviewedRuleId, USER, {
        reviewedTxIds: reviewedPreview.matchedRules[0].txIds,
        period: '2026-01',
      });
      const reviewedSide = {
        previewCount: reviewedPreview.totalCount,
        previewSample: sorted(reviewedPreview.matchedRules[0].txIds),
        matched: sorted(reviewedPreview.matchedRules[0].txIds),
        classification: classificationOf(reviewedLedger, reviewedRuleId),
      };

      return { manualSide, reviewedSide, preview };
    };

    const amount = await runDraft(AMOUNT_DRAFT);
    const text = await runDraft(TEXT_DRAFT);

    // Amount draft: matched the large movement by its amount, not the small one
    // whose description happens to contain "50".
    expect(amount.manualSide.matched).toEqual(['t2']);
    expect(amount.preview.matchCount).toBe(1);
    expect(amount.manualSide.classification.lines).toEqual([
      { account: BANK_GL, debit: 0, credit: 500 },
      { account: EXPENSE_GL, debit: 500, credit: 0 },
    ]);

    // Description draft: matched the small movement by its text, not the large one.
    expect(text.manualSide.matched).toEqual(['t1']);
    expect(text.preview.matchCount).toBe(1);
    expect(text.manualSide.classification.lines).toEqual([
      { account: BANK_GL, debit: 0, credit: 20 },
      { account: EXPENSE_GL, debit: 20, credit: 0 },
    ]);

    // Both doors answer the same thing for each draft.
    expect(amount.reviewedSide.previewCount).toBe(amount.manualSide.previewCount);
    expect(amount.reviewedSide.matched).toEqual(amount.manualSide.matched);
    expect(amount.reviewedSide.classification).toEqual(amount.manualSide.classification);
    expect(text.reviewedSide.previewCount).toBe(text.manualSide.previewCount);
    expect(text.reviewedSide.matched).toEqual(text.manualSide.matched);
    expect(text.reviewedSide.classification).toEqual(text.manualSide.classification);

    // And the two drafts are not interchangeable: amount reads the amount, text reads the text.
    expect(amount.manualSide.matched).not.toEqual(text.manualSide.matched);
    expect(amount.reviewedSide.matched).not.toEqual(text.reviewedSide.matched);
  });
});
