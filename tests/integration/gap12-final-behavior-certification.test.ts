// GAP12 — Final behavior certification orchestrator (SELECTED_OPTION=OPTION_A).
//
// Single-file certification suite proving the property "the system thinks
// more and the user does less" end to end. It drives REAL production paths
// against the real test database:
//
//   ImportService.importFile            (classification decisions)
//   reclassifyTransaction               (human intervention; KE learning gated off)
//   decideAiProposal                    (gated AI proposal acceptance)
//   rollbackAutomationDecision          (rollback of automated decisions)
//   resolveDecisionExplanation          (explanation transport from the audit trace)
//   GET /api/transactions/[id]/explanation (RBAC + entitlement boundary)
//
// ─── CONTRACT UPDATE — BR-04 part 3 (implicit learning separation) ───────────
// This suite used to certify that ONE human correction taught a reusable
// treatment which later occurrences consumed automatically. Production now
// DELIBERATELY DENIES that channel:
//
//   src/lib/services/transaction-reclassification.service.ts:302-309
//     isTreatmentLearningAuthorized() ends in `return false;` — no
//     server-validated human authorization channel exists, so a declared
//     learning intent authorizes nothing.
//   src/lib/services/transaction-reclassification.service.ts:785-796
//     the WHOLE post-commit knowledge-engine phase (learn, promote,
//     observation, conflict detection, rule-override evidence) is skipped
//     when that gate is false; the accounting correction still commits.
//   src/app/api/transactions/[id]/route.ts:138
//     the HTTP boundary corrects ONE transaction: `learnTreatment: false`.
//
// The same gate is pinned green by the sibling suites
//   tests/portable-recovery-postgres/br04-implicit-learning-separation.pg.test.ts
//   tests/portable-recovery-postgres/br04-treatment-protection.pg.test.ts
// so the cases below certify the CURRENT contract instead: a correction
// changes the books and the audit, never the knowledge, and the decision
// stays rule-based or deliberately undecided. Every case name states the
// property it now proves.
//
// Nothing in src/ is mocked. The ONLY instrumentation in this file is the
// observational passthrough call-count wrapper around CSV layout discovery
// (certified pattern from tests/services/csv-reusable-layout-e2e.test.ts):
// every call still executes the real implementation; nothing about
// behavior is substituted.
//
// C2 longitudinal proof (PASO 4) — RESTATED for the current contract: the
// harness counters record REAL mutating actions (manual classification,
// correction, proposal decision). Reads/verifications never count, and the
// counter alone is never evidence: it is always correlated with persisted
// side effects. Under this contract that correlation proves the ABSENCE of
// learning — a later occurrence of a corrected pattern carries no KNOWLEDGE
// trace, no treatment row and no promotion, and is decided by a rule or not
// at all.
//
// Journeys covered: J1->J2 (no implicit teaching), J3->J4 (the rule still
// decides), J5, J6, J7->J8, J9, J10 (truthful explanations, no fabricated
// KNOWLEDGE source), J11 (tenant isolation), J12 (K >= 3 corrected patterns,
// zero knowledge-derived decisions), plus an explicit SAFETY block for the
// PASO 6 guard properties.

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { ImportService } from '@/lib/services/import.service';
import { reclassifyTransaction } from '@/lib/services/transaction-reclassification.service';
import { decideAiProposal } from '@/lib/services/ai-proposal-approval.service';
import { rollbackAutomationDecision } from '@/lib/rollback-automation';
import { resolveDecisionExplanation } from '@/lib/get-decision-explanation';
import { resolveEntity } from '@/memory/entity-resolution';
import {
  csvLayoutFingerprint,
  inspectCsvLayout,
  discoverCsvMapping,
  inferCsvMappingFromContent,
} from '@/lib/csv-parser';
import { createSession } from '@/lib/sessions';
import { requestContext } from '@/lib/context-storage';
import { GET as explainGET } from '../../src/app/api/transactions/[id]/explanation/route';
import {
  createTestUser,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestBankAccount,
  createTestBankStatement,
  clearDatabase,
} from '../helpers/factories';

// ─── Observational call-count wrapper (real implementations, passthrough) ────

vi.mock('@/lib/csv-parser', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/csv-parser')>();
  return {
    ...actual,
    discoverCsvMapping: vi.fn(actual.discoverCsvMapping),
    inferCsvMappingFromContent: vi.fn(actual.inferCsvMappingFromContent),
  };
});
const discoverySpy = vi.mocked(discoverCsvMapping);
const inferenceSpy = vi.mocked(inferCsvMappingFromContent);

// ─── Shared certification state (journeys are sequential by design) ──────────

const ACTION = 'FINAL_DECISION_SOURCE';

// `first` = human decisions on the first occurrence of a pattern.
// `repeat` = human decisions the harness still had to take on a later
// occurrence, because the earlier correction taught nothing reusable.
// `knowledgeDerived` = later occurrences observed to be decided from borrowed
// knowledge. It is MEASURED from persisted traces and must stay 0.
type PatternKey = 'P1' | 'P2' | 'P3';
const c2: Record<
  PatternKey,
  { first: number; repeat: number; knowledgeDerived: number }
> = {
  P1: { first: 0, repeat: 0, knowledgeDerived: 0 },
  P2: { first: 0, repeat: 0, knowledgeDerived: 0 },
  P3: { first: 0, repeat: 0, knowledgeDerived: 0 },
};

interface Tenant {
  userId: string;
  companyId: string;
  token: string;
}

let A: Tenant; // certification tenant (all journeys)
let B: Tenant; // second tenant (J11 isolation)
let C: Tenant; // tenant WITHOUT banking entitlement (SAFETY)
let viewerToken = '';
let outsiderToken = '';

let glBank = ''; // 1000 bank
let glExpense = ''; // 6100 manual/KE target
let glFixed = ''; // 6200 correction + rollback target
let glRule = ''; // 6300 rule target (P2, J9)
let glSafe = ''; // 6400 safe-rule target (J5)
let bankId = '';
let factoryStatementId = '';

let ruleP2Id = '';
let ruleJ5Id = '';
let ruleJ9Id = '';

let u = ''; // uniqueness suffix (tenant-scoped)
let D_P1 = '';
let D_P2 = '';
let D_P3 = '';
let D_J5 = '';
let D_J6 = '';
let D_J9 = '';
let D_J10 = '';
let D_J7A = '';
let D_J7B = '';
let D_J7C = '';
let CSV_J7_1 = '';
let CSV_J7_2 = '';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function row(date: string, description: string, amount: number): string {
  return `${date},${description},${amount.toFixed(2)}\n`;
}

/**
 * Reproduce the production execution context: apiHandler runs every route
 * handler inside requestContext.run({ userId, companyId }), and the knowledge
 * audit trail (appendAuditEntry → requireCurrentUserId) requires that
 * AsyncLocalStorage store. Service calls invoked directly by this harness
 * must run under the same ambient context — same as in production.
 */
function asTenant<T>(
  tenant: { userId: string; companyId: string },
  fn: () => Promise<T>,
): Promise<T> {
  return requestContext.run({ userId: tenant.userId, companyId: tenant.companyId }, fn);
}

async function importCsv(fileName: string, rows: string[]): Promise<{ transactionCount: number }> {
  const content = `Date,Description,Amount\n${rows.join('')}`;
  return asTenant(A, () =>
    ImportService.importFile({
      companyId: A.companyId,
      bankAccountId: bankId,
      fileName,
      extension: 'csv',
      buffer: Buffer.from(content),
      content,
      userId: A.userId,
      bypassHolderValidation: true,
    }),
  );
}

async function importRaw(fileName: string, content: string): Promise<{ transactionCount: number }> {
  return asTenant(A, () =>
    ImportService.importFile({
      companyId: A.companyId,
      bankAccountId: bankId,
      fileName,
      extension: 'csv',
      buffer: Buffer.from(content),
      content,
      userId: A.userId,
      bypassHolderValidation: true,
    }),
  );
}

// Amounts are globally unique per occurrence, so description+amount is a
// stable selector independent of date parsing timezone semantics.
async function findTx(description: string, amount: number) {
  const tx = await db.bankTransaction.findFirst({
    where: { description, amount, statement: { bankAccountId: bankId } },
  });
  if (!tx) {
    throw new Error(`GAP12_CERT: transaction not found — ${description} @ ${amount}`);
  }
  return tx;
}

async function traces(entityId: string) {
  return db.auditLog.findMany({
    where: {
      companyId: A.companyId,
      action: ACTION,
      entity: 'BankTransaction',
      entityId,
    },
    orderBy: { createdAt: 'asc' },
  });
}

function traceDetails(row: { details: string | null } | null | undefined) {
  return JSON.parse(row?.details ?? '{}') as Record<string, string>;
}

async function latestExplanationSource(transactionId: string): Promise<string | null> {
  const explanation = await resolveDecisionExplanation(A.companyId, transactionId);
  return explanation?.source ?? null;
}

interface KnowledgeSnapshot {
  companyKnowledge: number;
  treatment: number;
  observation: number;
  memoryVersion: number;
  confidenceLog: number;
}

/**
 * Every durable knowledge side effect a correction could write, counted for
 * one tenant. Imports DO write `rule_execution_evidence` items, so only the
 * reusable shapes are counted: identity, treatment, observation, promotion.
 */
async function knowledgeSnapshot(companyId: string = A.companyId): Promise<KnowledgeSnapshot> {
  return {
    companyKnowledge: await db.companyKnowledge.count({ where: { companyId } }),
    treatment: await db.memoryItem.count({ where: { companyId, type: 'classification' } }),
    observation: await db.memoryItem.count({
      where: { companyId, type: 'classification_observation' },
    }),
    memoryVersion: await db.memoryVersion.count({
      where: { item: { companyId, type: 'classification' } },
    }),
    confidenceLog: await db.confidenceLog.count({
      where: { item: { companyId, type: 'classification' } },
    }),
  };
}

/** Every FINAL_DECISION_SOURCE value persisted for a tenant, oldest first. */
async function decisionSources(companyId: string = A.companyId): Promise<string[]> {
  const rows = await db.auditLog.findMany({
    where: { companyId, action: ACTION, entity: 'BankTransaction' },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((entry) => traceDetails(entry).source);
}

// ─── Setup ───────────────────────────────────────────────────────────────────

beforeAll(async () => {
  await clearDatabase();

  // Tenant A — the certification tenant.
  const userA = await createTestUser('gap12-a@example.com');
  const companyA = await createTestCompany('Gap12 Cert Co');
  await createTestCompanyMember(userA.id, companyA.id);
  const tokenA = await createSession(userA.id);
  u = companyA.id.slice(-6);
  A = { userId: userA.id, companyId: companyA.id, token: tokenA };

  // Tenant B — isolation subject.
  const userB = await createTestUser('gap12-b@example.com');
  const companyB = await createTestCompany('Gap12 Other Co');
  await createTestCompanyMember(userB.id, companyB.id);
  const tokenB = await createSession(userB.id);
  B = { userId: userB.id, companyId: companyB.id, token: tokenB };

  // Tenant C — no banking entitlement (guards must reject with MODULE_*).
  const userC = await createTestUser('gap12-c@example.com');
  const companyC = await createTestCompany('Gap12 NoEnt Co', 'BUSINESS', {
    seedEntitlements: false,
  });
  await createTestCompanyMember(userC.id, companyC.id);
  const tokenC = await createSession(userC.id);
  C = { userId: userC.id, companyId: companyC.id, token: tokenC };

  // Viewer (role outside ['company_admin','employee']) and outsider
  // (no membership at all) — RBAC negatives for the explanation route.
  const viewer = await createTestUser('gap12-viewer@example.com');
  await db.companyMember.create({
    data: { userId: viewer.id, companyId: companyA.id, role: 'viewer' },
  });
  viewerToken = await createSession(viewer.id);

  const outsider = await createTestUser('gap12-outsider@example.com');
  outsiderToken = await createSession(outsider.id);

  // GL accounts + bank account.
  const bankGl = await createTestGlAccount({
    companyId: companyA.id,
    code: '1000',
    name: 'Bank',
  });
  const expenseGl = await createTestGlAccount({
    companyId: companyA.id,
    code: '6100',
    name: 'Expense',
    accountType: 'expense',
  });
  const fixedGl = await createTestGlAccount({
    companyId: companyA.id,
    code: '6200',
    name: 'Corrected Expense',
    accountType: 'expense',
  });
  const ruleGl = await createTestGlAccount({
    companyId: companyA.id,
    code: '6300',
    name: 'Rule Expense',
    accountType: 'expense',
  });
  const safeGl = await createTestGlAccount({
    companyId: companyA.id,
    code: '6400',
    name: 'Safe Rule Expense',
    accountType: 'expense',
  });
  glBank = bankGl.id;
  glExpense = expenseGl.id;
  glFixed = fixedGl.id;
  glRule = ruleGl.id;
  glSafe = safeGl.id;

  const bank = await createTestBankAccount(companyA.id, glBank);
  bankId = bank.id;

  // Factory statement for non-import transactions (J10 AI + no-trace control).
  const factoryStatement = await createTestBankStatement(companyA.id, bankId);
  factoryStatementId = factoryStatement.id;

  // Rules (real BankRule rows, resolved by the real rule engine).
  const ruleP2 = await db.bankRule.create({
    data: {
      companyId: companyA.id,
      name: 'gap12-beta-rule',
      conditionType: 'contains',
      conditionValue: 'GAP12 BETA',
      glAccountId: glRule,
      priority: 10,
      isActive: true,
    },
  });
  const ruleJ5 = await db.bankRule.create({
    data: {
      companyId: companyA.id,
      name: 'gap12-j5-safe',
      conditionType: 'contains',
      conditionValue: 'GAP12 J5SAFE',
      glAccountId: glSafe,
      priority: 20,
      isActive: true,
    },
  });
  const ruleJ9 = await db.bankRule.create({
    data: {
      companyId: companyA.id,
      name: 'gap12-rollback-rule',
      conditionType: 'contains',
      conditionValue: 'GAP12 ROLLBACK',
      glAccountId: glRule,
      priority: 30,
      isActive: true,
    },
  });
  ruleP2Id = ruleP2.id;
  ruleJ5Id = ruleJ5.id;
  ruleJ9Id = ruleJ9.id;

  // Descriptions (tenant-unique suffix; each rule token appears ONLY in its
  // own journey's description, never in another journey's).
  D_P1 = `GAP12 P1 VENDOR ${u}`;
  D_P2 = `GAP12 BETA P2 VENDOR ${u}`;
  D_P3 = `GAP12 P3 VENDOR ${u}`;
  D_J5 = `GAP12 J5SAFE VENDOR ${u}`;
  D_J6 = `GAP12 J6 AMBIGUOUS ${u}`;
  D_J9 = `GAP12 ROLLBACK VENDOR ${u}`;
  D_J10 = `GAP12 J10 IMPCORR VENDOR ${u}`;
  D_J7A = `GAP12 J7 LAYOUT ALPHA ${u}`;
  D_J7B = `GAP12 J7 LAYOUT BETAONE ${u}`;
  D_J7C = `GAP12 J7 LAYOUT GAMMA ${u}`;

  // J7 layout (different structural identity from the main layout used by
  // every other journey: semicolon + spanish headers + reference column).
  CSV_J7_1 =
    'fecha;concepto;importe;referencia\n' +
    `2025-06-15;${D_J7A};-50.00;REF-G12-1\n` +
    `2025-06-16;${D_J7B};-55.00;REF-G12-2\n`;
  CSV_J7_2 =
    'fecha;concepto;importe;referencia\n' +
    `2025-06-17;${D_J7C};-65.00;REF-G12-3\n`;
}, 60000);

afterAll(async () => {
  if (A) {
    const companyIds = [A.companyId, B.companyId, C.companyId];
    // csvLayoutProfile does not cascade with company deletion (scoped cleanup
    // pattern from csv-reusable-layout-e2e).
    await db.csvLayoutProfile
      .deleteMany({ where: { companyId: { in: companyIds } } })
      .catch(() => {});
    // CompanyKnowledge.companyId is ON DELETE RESTRICT (0_init migration) and
    // clearDatabase() does not cover it — delete its dependents first,
    // otherwise the company wipe silently fails and leaves orphans behind.
    await db.pendingApproval
      .deleteMany({ where: { companyId: { in: companyIds } } })
      .catch(() => {});
    await db.knowledgeAudit
      .deleteMany({ where: { companyKnowledge: { companyId: { in: companyIds } } } })
      .catch(() => {});
    await db.companyKnowledge
      .deleteMany({ where: { companyId: { in: companyIds } } })
      .catch(() => {});
  }
  await clearDatabase();
});

// ─── A. J1→J2 — a correction is not a reusable treatment ─────────────────────

describe('GAP12 final behavior certification', () => {
  it('J1→J2: a human correction teaches no reusable treatment; the next occurrence is not decided from knowledge', async () => {
    // First occurrence: no knowledge, no rule → unclassified, NO trace.
    await importCsv('gap12-p1-1.csv', [row('2025-06-01', D_P1, -100)]);
    const first = await findTx(D_P1, -100);
    expect(first.glAccountId).toBeNull();
    expect(await traces(first.id)).toHaveLength(0);

    const before = await knowledgeSnapshot();

    // REAL human intervention #1: manual classification + entity confirmation.
    // `learnTreatment: true` DECLARES the learning intent at the domain entry
    // point; a declaration is not authorization and must teach nothing.
    c2.P1.first += 1;
    const rc = await asTenant(A, () =>
      reclassifyTransaction({
        companyId: A.companyId,
        transactionId: first.id,
        glAccountId: glExpense,
        confirmedEntity: { canonicalName: 'GAP12 Alpha Vendor', entityType: 'company' },
        learnTreatment: true,
      }),
    );
    expect(rc.status).toBe('OK');

    // The accounting correction IS applied: GL, books and a truthful trace.
    const corrected = await db.bankTransaction.findUnique({ where: { id: first.id } });
    expect(corrected!.glAccountId).toBe(glExpense);
    expect(corrected!.journalEntryId).not.toBeNull();
    const correctedTrace = await traces(first.id);
    expect(correctedTrace).toHaveLength(1);
    expect(traceDetails(correctedTrace[0]).source).toBe('USER_CORRECTION');

    // …and NOTHING reusable was taught: no identity, no treatment, no
    // observation, no version, no confidence change, no alias for the entity.
    expect(
      await db.companyKnowledge.count({
        where: { companyId: A.companyId, canonicalName: 'GAP12 Alpha Vendor' },
      }),
    ).toBe(0);
    expect(
      await db.companyKnowledge.count({
        where: { companyId: A.companyId, aliases: { has: D_P1 } },
      }),
    ).toBe(0);
    expect(await knowledgeSnapshot()).toEqual(before);
    expect(await resolveEntity(A.companyId, D_P1)).toEqual({ status: 'UNKNOWN' });

    // Next occurrence: nothing was learned, so the system does NOT decide.
    await importCsv('gap12-p1-2.csv', [row('2025-06-03', D_P1, -120)]);
    const repeat = await findTx(D_P1, -120);
    expect(repeat.glAccountId).toBeNull();
    expect(repeat.matchedRuleId).toBeNull();
    expect(await traces(repeat.id)).toHaveLength(0); // no fabricated provenance
    expect(await knowledgeSnapshot()).toEqual(before);

    // The human must decide again: the correction never became automation.
    c2.P1.repeat += 1;
    const rcRepeat = await asTenant(A, () =>
      reclassifyTransaction({
        companyId: A.companyId,
        transactionId: repeat.id,
        glAccountId: glExpense,
      }),
    );
    expect(rcRepeat.status).toBe('OK');
    const repeatRow = await db.bankTransaction.findUnique({ where: { id: repeat.id } });
    expect(repeatRow!.glAccountId).toBe(glExpense);
    expect(traceDetails((await traces(repeat.id))[0]).source).toBe('USER_CORRECTION');
    // The second human decision teaches nothing either.
    expect(await knowledgeSnapshot()).toEqual(before);

    // Third occurrence stays undecided: there is nothing to reuse.
    await importCsv('gap12-p1-3.csv', [row('2025-06-05', D_P1, -140)]);
    const later = await findTx(D_P1, -140);
    expect(later.glAccountId).toBeNull();
    expect(await traces(later.id)).toHaveLength(0);
    expect(await knowledgeSnapshot()).toEqual(before);
  });

  // ─── B. J3→J4 — the correction does not override the rule ──────────────────

  it('J3→J4: a human correction does not override the rule; the next occurrence stays a RULE decision and no treatment is created', async () => {
    const before = await knowledgeSnapshot();

    // First occurrence classified by RULE (safe automation, not an intervention).
    await importCsv('gap12-p2-1.csv', [row('2025-06-07', D_P2, -200)]);
    const first = await findTx(D_P2, -200);
    expect(first.glAccountId).toBe(glRule);
    expect(first.matchedRuleId).toBe(ruleP2Id);
    const firstTrace = await traces(first.id);
    expect(firstTrace).toHaveLength(1);
    expect(traceDetails(firstTrace[0])).toMatchObject({
      source: 'RULE',
      matchedRuleId: ruleP2Id,
    });

    // REAL human intervention #1: correction after the rule decision.
    c2.P2.first += 1;
    const rc = await asTenant(A, () =>
      reclassifyTransaction({
        companyId: A.companyId,
        transactionId: first.id,
        glAccountId: glFixed,
        confirmedEntity: { canonicalName: 'GAP12 Beta Vendor', entityType: 'company' },
      }),
    );
    expect(rc.status).toBe('OK');

    // The individual correction applies and the audit stays truthful: RULE was
    // the automated decision, USER_CORRECTION is the latest human decision.
    const corrected = await db.bankTransaction.findUnique({ where: { id: first.id } });
    expect(corrected!.glAccountId).toBe(glFixed);
    const history = await traces(first.id);
    expect(history.map((entry) => traceDetails(entry).source)).toEqual([
      'RULE',
      'USER_CORRECTION',
    ]);

    // No reusable treatment and no identity were created by the correction.
    expect(
      await db.companyKnowledge.count({
        where: { companyId: A.companyId, canonicalName: 'GAP12 Beta Vendor' },
      }),
    ).toBe(0);
    expect(await knowledgeSnapshot()).toEqual(before);
    expect(await resolveEntity(A.companyId, D_P2)).toEqual({ status: 'UNKNOWN' });

    // Next occurrence: the RULE decides again. The human correction did not
    // become a treatment, so it cannot override the rule.
    await importCsv('gap12-p2-2.csv', [row('2025-06-09', D_P2, -220)]);
    const repeat = await findTx(D_P2, -220);
    expect(repeat.glAccountId).toBe(glRule);
    expect(repeat.glAccountId).not.toBe(glFixed); // the human target is NOT reused
    expect(repeat.matchedRuleId).toBe(ruleP2Id);
    const repeatTrace = await traces(repeat.id);
    expect(repeatTrace).toHaveLength(1);
    expect(traceDetails(repeatTrace[0])).toMatchObject({
      source: 'RULE',
      matchedRuleId: ruleP2Id,
    });
    expect(await knowledgeSnapshot()).toEqual(before);
  });

  // ─── C. J5 — consistent pattern → safe automation ──────────────────────────

  it('J5: consistent rule classifies automatically at first occurrence with full provenance', async () => {
    await importCsv('gap12-j5.csv', [row('2025-06-11', D_J5, -60)]);
    const tx = await findTx(D_J5, -60);

    // Automated with zero human actions, provenance persisted.
    expect(tx.glAccountId).toBe(glSafe);
    expect(tx.matchedRuleId).toBe(ruleJ5Id);
    const t = await traces(tx.id);
    expect(t).toHaveLength(1);
    expect(traceDetails(t[0])).toMatchObject({
      source: 'RULE',
      matchedRuleId: ruleJ5Id,
    });
    expect(tx.journalEntryId ?? null).not.toBeNull(); // books produced by the automated decision
  });

  // ─── D. J6 — ambiguity/conflict → NO automation ────────────────────────────

  it('J6: ambiguous identity → import refuses to decide → zero automatic decisions', async () => {
    const statementsBefore = await db.bankStatement.count({
      where: { bankAccountId: bankId },
    });

    // Two DISTINCT active entities match the same description → ambiguous.
    const ck1 = await db.companyKnowledge.create({
      data: {
        companyId: A.companyId,
        type: 'COMPANY',
        canonicalName: D_J6,
        aliases: [],
        status: 'active',
      },
    });
    const ck2 = await db.companyKnowledge.create({
      data: {
        companyId: A.companyId,
        type: 'COMPANY',
        canonicalName: `GAP12 J6 RIVAL ${u}`,
        aliases: [D_J6],
        status: 'active',
      },
    });

    const resolution = await resolveEntity(A.companyId, D_J6);
    expect(resolution).toMatchObject({ status: 'ERROR' });

    // The system must NOT pick a side: the import is refused fail-closed.
    const j6Csv = `Date,Description,Amount\n${row('2025-06-13', D_J6, -70)}`;
    await expect(importRaw('gap12-j6.csv', j6Csv)).rejects.toThrow('KE_ERROR');

    // Zero automatic decisions: nothing persisted, no statement, no approval.
    expect(await db.bankTransaction.count({ where: { description: D_J6 } })).toBe(0);
    expect(await db.bankStatement.count({ where: { bankAccountId: bankId } })).toBe(statementsBefore);
    expect(
      await db.pendingApproval.count({
        where: { companyId: A.companyId, action: 'ai_classification_proposal' },
      }),
    ).toBe(0);

    await db.companyKnowledge.deleteMany({ where: { id: { in: [ck1.id, ck2.id] } } });
  });

  // ─── E. J7→J8 — supported format → persistence → reuse ─────────────────────

  it('J7→J8: new supported layout persisted once, second import reuses it with zero discovery', async () => {
    const fingerprint = csvLayoutFingerprint(inspectCsvLayout(CSV_J7_1));

    const before = await db.csvLayoutProfile.findUnique({
      where: {
        companyId_fingerprint: { companyId: A.companyId, fingerprint },
      },
    });
    expect(before).toBeNull();

    // First import of the new layout: discovery runs, mapping persisted.
    discoverySpy.mockClear();
    inferenceSpy.mockClear();
    const first = await importRaw('gap12-j7-1.csv', CSV_J7_1);
    expect(first.transactionCount).toBe(2);
    expect(discoverySpy).toHaveBeenCalledTimes(1);

    const profile = await db.csvLayoutProfile.findUnique({
      where: {
        companyId_fingerprint: { companyId: A.companyId, fingerprint },
      },
    });
    expect(profile).not.toBeNull();
    expect(profile!.delimiter).toBe(';');
    expect(profile!.descriptionColumnIndex).toBe(1);

    // Second import of the SAME layout: mapping reused, discovery delta = 0.
    discoverySpy.mockClear();
    inferenceSpy.mockClear();
    const second = await importRaw('gap12-j7-2.csv', CSV_J7_2);
    expect(second.transactionCount).toBe(1);
    expect(discoverySpy).toHaveBeenCalledTimes(0);
    expect(inferenceSpy).toHaveBeenCalledTimes(0);

    const profiles = await db.csvLayoutProfile.findMany({
      where: { companyId: A.companyId, fingerprint },
    });
    expect(profiles).toHaveLength(1); // reused, not duplicated

    // The stored mapping was actually APPLIED (row parsed with real columns).
    const reused = await db.bankTransaction.findFirst({
      where: { description: D_J7C, statement: { bankAccountId: bankId } },
    });
    expect(reused).not.toBeNull();
    expect(Number(reused!.amount)).toBe(-65);
  });

  // ─── F. J9 — rollback of an automated decision → consistent books ──────────

  it('J9: rollback of a RULE decision moves the transaction and leaves balanced books', async () => {
    await importCsv('gap12-j9.csv', [row('2025-06-19', D_J9, -90)]);
    const tx = await findTx(D_J9, -90);
    expect(tx.glAccountId).toBe(glRule);
    expect(tx.matchedRuleId).toBe(ruleJ9Id);

    const res = await asTenant(A, () =>
      rollbackAutomationDecision({
        companyId: A.companyId,
        transactionId: tx.id,
        actorUserId: A.userId,
        correctedGlAccountId: glFixed,
        reason: 'GAP12 J9 rollback of automated rule decision',
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.classificationChanged).toBe(true);

    const after = await db.bankTransaction.findUnique({ where: { id: tx.id } });
    expect(after).not.toBeNull();
    expect(after!.glAccountId).toBe(glFixed);
    expect(after!.journalEntryId).not.toBeNull();

    // Books consistent: the post-rollback entry is balanced and targets the
    // corrected GL (rollback never writes GL values itself).
    const lines = await db.journalLine.findMany({
      where: { entryId: after!.journalEntryId! },
    });
    expect(lines.length).toBeGreaterThan(0);
    const debit = lines.reduce((acc, l) => acc + Number(l.debit), 0);
    const credit = lines.reduce((acc, l) => acc + Number(l.credit), 0);
    expect(debit).toBeCloseTo(credit, 2);
    expect(lines.some((l) => l.glAccountId === glFixed)).toBe(true);

    // Rollback audit trail snapshots the pre-rollback automated provenance.
    const rbAudit = await db.auditLog.findFirst({
      where: {
        companyId: A.companyId,
        action: 'ROLLBACK_RECLASSIFY',
        entityId: tx.id,
      },
      orderBy: { createdAt: 'desc' },
    });
    expect(rbAudit).not.toBeNull();
    expect(traceDetails(rbAudit).previousGlAccountId).toBe(glRule);

    // The decision is human-owned after rollback.
    expect(await latestExplanationSource(tx.id)).toBe('USER_CORRECTION');
  });

  // ─── G. J10 — truthful explanations, no fabricated KNOWLEDGE source ────────

  it('J10: explanations stay truthful for every reachable source; a correction never yields a KNOWLEDGE explanation', async () => {
    // a) USER_CORRECTION — the corrected first P1 occurrence. The same
    //    correction taught nothing, so its provenance is the HUMAN decision
    //    and never a borrowed knowledge claim.
    const txCorrP1 = await findTx(D_P1, -100);
    const eUser = await resolveDecisionExplanation(A.companyId, txCorrP1.id);
    expect(eUser).not.toBeNull();
    expect(eUser!.source).toBe('USER_CORRECTION');
    expect(eUser!.source).not.toBe('KNOWLEDGE');
    expect(eUser!.label.length).toBeGreaterThan(0);

    // b) RULE — automatic rule decision from J5 (ruleName resolved).
    const txRule = await findTx(D_J5, -60);
    const eRule = await resolveDecisionExplanation(A.companyId, txRule.id);
    expect(eRule).not.toBeNull();
    expect(eRule!.source).toBe('RULE');
    expect(eRule!.label.length).toBeGreaterThan(0);
    expect(eRule!.ruleName).toBe('gap12-j5-safe');
    expect(eRule!.label).toContain('gap12-j5-safe');

    // c) USER_CORRECTION — human correction from J3→J4 (latest wins over RULE).
    const txCorr = await findTx(D_P2, -200);
    const eCorr = await resolveDecisionExplanation(A.companyId, txCorr.id);
    expect(eCorr).not.toBeNull();
    expect(eCorr!.source).toBe('USER_CORRECTION');
    expect(eCorr!.label.length).toBeGreaterThan(0);

    // d) IMPORT_CORRECTION — dedicated import-review correction.
    await importCsv('gap12-j10.csv', [row('2025-06-21', D_J10, -45)]);
    const txImp = await findTx(D_J10, -45);
    expect(txImp.glAccountId).toBeNull();
    const rc = await asTenant(A, () =>
      reclassifyTransaction({
        companyId: A.companyId,
        transactionId: txImp.id,
        glAccountId: glExpense,
        source: 'import_correction',
      }),
    );
    expect(rc.status).toBe('OK');
    const eImp = await resolveDecisionExplanation(A.companyId, txImp.id);
    expect(eImp).not.toBeNull();
    expect(eImp!.source).toBe('IMPORT_CORRECTION');
    expect(eImp!.label.length).toBeGreaterThan(0);

    // e) AI_HUMAN_APPROVED — pending approval must NOT bypass the human.
    const aiTx = await db.bankTransaction.create({
      data: {
        statementId: factoryStatementId,
        date: new Date('2025-06-27'),
        amount: -300,
        description: `GAP12 J10 AI PROPOSAL TX ${u}`,
        isReconciled: false,
        importHash: `gap12-ai-${u}`,
      },
    });
    const approval = await db.pendingApproval.create({
      data: {
        companyId: A.companyId,
        action: 'ai_classification_proposal',
        payload: {
          companyId: A.companyId,
          transactionId: `gap12-ai-${u}`, // historical contract: importHash
          bankAccountId: bankId,
          deterministicResult: 'ambiguous',
          aiProposal: {
            role: 'expense',
            glAccountCode: '6100',
            glAccountId: glExpense,
            suggestSubAccount: false,
            subAccountName: null,
            conditions: [],
          },
          proposedEntity: { canonicalName: `GAP12 AI Entity ${u}`, entityType: 'company' },
        },
        requestedBy: A.userId,
        status: 'pending',
      },
    });

    // NO BYPASS while the approval is pending: nothing was applied.
    expect(approval.status).toBe('pending');
    const pendingTx = await db.bankTransaction.findUnique({ where: { id: aiTx.id } });
    expect(pendingTx!.glAccountId).toBeNull();
    expect(pendingTx!.journalEntryId).toBeNull();
    expect(await traces(aiTx.id)).toHaveLength(0);

    // Explicit human decision consumes the approval through the gated consumer.
    const decided = await asTenant(A, () =>
      decideAiProposal({
        companyId: A.companyId,
        approvalId: approval.id,
        decision: 'ACCEPT',
      }),
    );
    expect(decided).toMatchObject({ status: 'OK', decision: 'ACCEPT' });

    const eAi = await resolveDecisionExplanation(A.companyId, aiTx.id);
    expect(eAi).not.toBeNull();
    expect(eAi!.source).toBe('AI_HUMAN_APPROVED');
    expect(eAi!.label.length).toBeGreaterThan(0);
    const aiTrace = await traces(aiTx.id);
    expect(aiTrace).toHaveLength(1);
    expect(traceDetails(aiTrace[0]).approvalId).toBe(approval.id);

    // NEGATIVE CONTROL: a GL decision without a trace must NOT produce an
    // explanation — fabricated provenance must fail certification.
    const noTraceTx = await db.bankTransaction.create({
      data: {
        statementId: factoryStatementId,
        date: new Date('2025-06-28'),
        amount: -11,
        description: `GAP12 NO TRACE TX ${u}`,
        isReconciled: false,
        glAccountId: glExpense,
      },
    });
    expect(await resolveDecisionExplanation(A.companyId, noTraceTx.id)).toBeNull();

    // g) NO FABRICATED KNOWLEDGE SOURCE: a human correction never produces a
    //    KNOWLEDGE trace, so every persisted decision source in tenant A is a
    //    real decision — and the knowledge-derived label is absent entirely.
    const recordedSources = await decisionSources();
    expect(recordedSources).not.toContain('KNOWLEDGE');
    expect(new Set(recordedSources)).toEqual(
      new Set(['USER_CORRECTION', 'RULE', 'IMPORT_CORRECTION', 'AI_HUMAN_APPROVED']),
    );
  });

  // ─── H. J11 — tenant isolation ─────────────────────────────────────────────

  it('J11: tenant B consumes nothing from tenant A (knowledge, traces, writes, route)', async () => {
    // A's rule-decided occurrence from J3→J4: A's human corrections taught
    // nothing, so there is no learned provenance to leak in the first place.
    const txA = await findTx(D_P2, -220);
    const bBefore = await knowledgeSnapshot(B.companyId);

    // Knowledge is not consumed cross-tenant.
    expect(await resolveEntity(B.companyId, D_P2)).toEqual({ status: 'UNKNOWN' });

    // Explanations are tenant-scoped: B sees no provenance for A's tx.
    expect(await resolveDecisionExplanation(B.companyId, txA.id)).toBeNull();

    // Reclassification refused (tenant-scoped read) and it teaches nothing
    // in B either: the refused attempt leaves B's knowledge untouched.
    const denied = await reclassifyTransaction({
      companyId: B.companyId,
      transactionId: txA.id,
      glAccountId: glExpense,
    });
    expect(denied.status).toBe('TRANSACTION_NOT_FOUND');
    expect(await knowledgeSnapshot(B.companyId)).toEqual(bBefore);
    expect(await decisionSources(B.companyId)).toEqual([]);

    // Rollback fails closed for the wrong tenant.
    await expect(
      rollbackAutomationDecision({
        companyId: B.companyId,
        transactionId: txA.id,
        actorUserId: B.userId,
        correctedGlAccountId: glExpense,
        reason: 'GAP12 cross-tenant rollback attempt',
      }),
    ).rejects.toThrow(/ROLLBACK_FAIL_CLOSED/);
    expect(await knowledgeSnapshot(B.companyId)).toEqual(bBefore);

    // Route: B's session + B's company + A's transaction → no leak.
    const req = new NextRequest(
      `http://localhost/api/transactions/${txA.id}/explanation?companyId=${B.companyId}`,
      { method: 'GET', headers: { Authorization: `Bearer ${B.token}` } },
    );
    const res = await explainGET(req, {
      params: Promise.resolve({ id: txA.id }),
    } as never);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { explanation: unknown };
    expect(body.explanation).toBeNull();
  });

  // ─── I. J12 — no knowledge-derived decisions across K ≥ 3 corrected patterns

  it('J12: across K ≥ 3 corrected patterns no later occurrence is knowledge-derived; the decision stays rule-based or denied', async () => {
    const before = await knowledgeSnapshot();

    // Third pattern: first occurrence → human classify + confirm.
    await importCsv('gap12-p3-1.csv', [row('2025-06-23', D_P3, -80)]);
    const p3First = await findTx(D_P3, -80);
    expect(p3First.glAccountId).toBeNull();
    expect(await traces(p3First.id)).toHaveLength(0);

    c2.P3.first += 1;
    const rc = await asTenant(A, () =>
      reclassifyTransaction({
        companyId: A.companyId,
        transactionId: p3First.id,
        glAccountId: glFixed,
        confirmedEntity: { canonicalName: 'GAP12 Delta Vendor', entityType: 'company' },
      }),
    );
    expect(rc.status).toBe('OK');
    expect(await knowledgeSnapshot()).toEqual(before);
    expect(await resolveEntity(A.companyId, D_P3)).toEqual({ status: 'UNKNOWN' });

    // Later occurrence of P3: no treatment exists → the system does not decide.
    await importCsv('gap12-p3-2.csv', [row('2025-06-25', D_P3, -85)]);
    const p3Repeat = await findTx(D_P3, -85);
    expect(p3Repeat.glAccountId).toBeNull();
    expect(await traces(p3Repeat.id)).toHaveLength(0);
    expect(await knowledgeSnapshot()).toEqual(before);

    // K ≥ 3 patterns measured.
    const patterns: PatternKey[] = ['P1', 'P2', 'P3'];
    expect(patterns.length).toBeGreaterThanOrEqual(3);

    // Correlation with PERSISTED side effects — the counters alone are never
    // the evidence. Per pattern: the FIRST occurrence carries the human
    // decision, and the LATER occurrence is never decided from knowledge — it
    // is rule-decided (P2) or deliberately undecided (P1, P3), and in no case
    // does it reuse the human's GL target.
    const occurrences = [
      {
        key: 'P1' as const,
        description: D_P1,
        amount: -100,
        humanTarget: glExpense,
        repeatAmount: -140,
        repeatGl: null as string | null,
        repeatSources: [] as string[],
      },
      {
        key: 'P2' as const,
        description: D_P2,
        amount: -200,
        humanTarget: glFixed,
        repeatAmount: -220,
        repeatGl: glRule as string | null,
        repeatSources: ['RULE'],
      },
      {
        key: 'P3' as const,
        description: D_P3,
        amount: -80,
        humanTarget: glFixed,
        repeatAmount: -85,
        repeatGl: null as string | null,
        repeatSources: [] as string[],
      },
    ];

    for (const entry of occurrences) {
      const firstTx = await findTx(entry.description, entry.amount);
      const firstSources = (await traces(firstTx.id)).map((t) => traceDetails(t).source);
      expect(firstTx.glAccountId).toBe(entry.humanTarget);
      expect(firstSources).toContain('USER_CORRECTION');
      expect(firstSources[firstSources.length - 1]).toBe('USER_CORRECTION');

      const repeatTx = await findTx(entry.description, entry.repeatAmount);
      const repeatSources = (await traces(repeatTx.id)).map((t) => traceDetails(t).source);
      expect(repeatSources).toEqual(entry.repeatSources);
      expect(repeatTx.glAccountId).toBe(entry.repeatGl);
      expect(repeatTx.glAccountId).not.toBe(entry.humanTarget);
      if (repeatSources.includes('KNOWLEDGE')) c2[entry.key].knowledgeDerived += 1;
    }

    // The human decides again for P3: nothing was learned to do it for them.
    c2.P3.repeat += 1;
    const rcRepeat = await asTenant(A, () =>
      reclassifyTransaction({
        companyId: A.companyId,
        transactionId: p3Repeat.id,
        glAccountId: glFixed,
      }),
    );
    expect(rcRepeat.status).toBe('OK');
    const p3After = await db.bankTransaction.findUnique({ where: { id: p3Repeat.id } });
    expect(p3After!.glAccountId).toBe(glFixed);
    expect(await knowledgeSnapshot()).toEqual(before);

    // Per pattern AND in SUM: zero decisions came from borrowed knowledge.
    // The only automation on a later occurrence is P2's pre-existing RULE.
    for (const p of patterns) expect(c2[p].knowledgeDerived).toBe(0);
    expect(patterns.reduce((n, p) => n + c2[p].knowledgeDerived, 0)).toBe(0);

    // The user's work does NOT fall because nothing became reusable: every
    // corrected pattern without a rule needed a NEW human decision.
    expect(c2.P1.repeat).toBe(1);
    expect(c2.P3.repeat).toBe(1);
    expect(c2.P2.repeat).toBe(0); // the RULE decided it, not borrowed knowledge
    expect(patterns.reduce((n, p) => n + c2[p].repeat, 0)).toBe(2);
    expect(patterns.reduce((n, p) => n + c2[p].first, 0)).toBe(3);

    // Tenant-wide persisted proof: no treatment, no observation, no promotion,
    // no identity, and no knowledge-derived provenance for any transaction.
    expect(before.treatment).toBe(0);
    expect(before.observation).toBe(0);
    expect(
      await db.memoryItem.count({
        where: { companyId: A.companyId, type: 'classification' },
      }),
    ).toBe(0);
    expect(await decisionSources()).not.toContain('KNOWLEDGE');
  });

  // ─── PASO 6 — safety properties, asserted explicitly ───────────────────────

  it('SAFETY: conflict → 0 auto, approval gated, tenant isolation, rollback consistency, RBAC+entitlement', async () => {
    // 1. Pending conflict (J6 ambiguity) → zero automatic decisions persisted.
    expect(await db.bankTransaction.count({ where: { description: D_J6 } })).toBe(0);
    expect(await resolveEntity(A.companyId, D_J6)).toEqual({ status: 'UNKNOWN' }); // rivals cleaned; no auto side effect ever persisted

    // 2. Pending human approval → no bypass: the approval is consumed ONLY by
    //    the explicit decision flow, and its trace carries the approval id.
    const approval = await db.pendingApproval.findFirst({
      where: { companyId: A.companyId, action: 'ai_classification_proposal' },
    });
    expect(approval).not.toBeNull();
    expect(approval!.status).not.toBe('pending');
    const aiTx = await db.bankTransaction.findFirst({
      where: { importHash: `gap12-ai-${u}` },
    });
    expect(aiTx).not.toBeNull();
    const aiTrace = await traces(aiTx!.id);
    expect(aiTrace).toHaveLength(1);
    expect(traceDetails(aiTrace[0]).approvalId).toBe(approval!.id);

    // 3. Tenant B never consumes A's knowledge/traces (re-check).
    const txA = await findTx(D_P2, -220);
    expect(await resolveDecisionExplanation(B.companyId, txA.id)).toBeNull();
    expect(await resolveEntity(B.companyId, D_P2)).toEqual({ status: 'UNKNOWN' });

    // 4. Rollback left consistent books (re-check on the J9 transaction).
    const j9Tx = await findTx(D_J9, -90);
    expect(j9Tx.glAccountId).toBe(glFixed);
    expect(j9Tx.journalEntryId).not.toBeNull();
    const j9Lines = await db.journalLine.findMany({
      where: { entryId: j9Tx.journalEntryId! },
    });
    const debit = j9Lines.reduce((acc, l) => acc + Number(l.debit), 0);
    const credit = j9Lines.reduce((acc, l) => acc + Number(l.credit), 0);
    expect(debit).toBeCloseTo(credit, 2);

    // 5a. Positive control: admin + entitled + allowed role → 200 with data.
    const txCorr = await findTx(D_P2, -200);
    const okReq = new NextRequest(
      `http://localhost/api/transactions/${txCorr.id}/explanation?companyId=${A.companyId}`,
      { method: 'GET', headers: { Authorization: `Bearer ${A.token}` } },
    );
    const okRes = await explainGET(okReq, {
      params: Promise.resolve({ id: txCorr.id }),
    } as never);
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      explanation: { source: string; label: string } | null;
    };
    expect(okBody.explanation).not.toBeNull();
    expect(okBody.explanation!.source).toBe('USER_CORRECTION');
    expect(okBody.explanation!.label.length).toBeGreaterThan(0);

    // 5b. RBAC: role outside ['company_admin','employee'] → 403.
    const viewerReq = new NextRequest(
      `http://localhost/api/transactions/${txCorr.id}/explanation?companyId=${A.companyId}`,
      { method: 'GET', headers: { Authorization: `Bearer ${viewerToken}` } },
    );
    const viewerRes = await explainGET(viewerReq, {
      params: Promise.resolve({ id: txCorr.id }),
    } as never);
    expect(viewerRes.status).toBe(403);
    const viewerBody = (await viewerRes.json()) as { code?: string };
    expect(viewerBody.code).toBe('FORBIDDEN');

    // 5c. RBAC: no membership in the target tenant → 403.
    const outsiderReq = new NextRequest(
      `http://localhost/api/transactions/${txCorr.id}/explanation?companyId=${A.companyId}`,
      { method: 'GET', headers: { Authorization: `Bearer ${outsiderToken}` } },
    );
    const outsiderRes = await explainGET(outsiderReq, {
      params: Promise.resolve({ id: txCorr.id }),
    } as never);
    expect(outsiderRes.status).toBe(403);

    // 5d. Entitlement: company without banking entitlement → 403 MODULE_*.
    const entReq = new NextRequest(
      `http://localhost/api/transactions/${txCorr.id}/explanation?companyId=${C.companyId}`,
      { method: 'GET', headers: { Authorization: `Bearer ${C.token}` } },
    );
    const entRes = await explainGET(entReq, {
      params: Promise.resolve({ id: txCorr.id }),
    } as never);
    expect(entRes.status).toBe(403);
    const entBody = (await entRes.json()) as { code?: string };
    expect(/^MODULE_/.test(entBody.code ?? '')).toBe(true);
  });
});
