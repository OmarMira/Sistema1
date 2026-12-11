// S10 Step 1B.2 — E2E causal circuit (TEST ONLY — product code frozen).
//
// One causal chain against the REAL database:
//   ImportService.importFile (real CSV import)
//     → PendingApproval{action:'ai_classification_proposal'} PRODUCED BY THE
//       IMPORT (this test never seeds it with db.pendingApproval.create)
//     → GET /api/import/ai-proposals (real handler)
//     → POST {approvalId, decision:'ACCEPT'} (real handler)
//     → decideAiProposal CAS → reclassifyTransaction (same tx) → atomic
//       accounting + journal commit → post-commit phase DENIED (BR-04 part 3).
//
// BR-04 part 3 — CONTRACT UPDATED: this boundary corrects ONE movement and
// never authorizes reusable entity knowledge. `decideAiProposal` declares no
// `learnTreatment`, `isTreatmentLearningAuthorized` denies by default, and
// `executeKnowledgeEnginePhase` returns before resolving any identity or
// writing any knowledge (transaction-reclassification.service.ts:302-308 and
// :785-796). The two cases below therefore pin the opposite guarantee on the
// same real wiring: ACCEPT applies the books and teaches NOTHING, so a second
// equivalent movement is NOT resolved by learned knowledge and reaches the AI
// boundary again.
//
// Stub boundary (§7): ONLY the AI provider response surface —
// runRuleEngineV2 / runRuleEngineV2Shadow in @/lib/services/rule-engine-adapter.
// Engine mode v2 is product configuration via the product's own env switch
// (vi.stubEnv), not a stub. Everything else — ImportService, PendingApproval
// persistence, the route handlers, decideAiProposal, reclassifyTransaction,
// accounting, journal and the (denied) post-commit phase — runs product code
// unmodified. resolveEntity is observed through a passthrough spy whose
// implementation still invokes the real function (certified observation
// technique from ai-proposal-approval.service.test.ts), so the test can prove
// that the learning phase is never even entered.
//
// Out of scope (by order): UI, tenant matrices, CORRECT/REJECT, concurrency,
// reuse semantics, browser runs.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { GET, POST } from '../../src/app/api/import/ai-proposals/route';
import { ImportService } from '@/lib/services/import.service';
import {
  normalizeForResolution,
  resolveEntity,
} from '@/memory/entity-resolution';
import { createSession } from '@/lib/sessions';
import {
  createAdapter,
  lookupTreatment,
  getClassificationObservations,
} from '@/memory/classification-knowledge';
import {
  createTestUser,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  createTestBankAccount,
  clearDatabase,
} from '../helpers/factories';

// ─── §7 — the ONLY stub: AI provider response boundary ─────────────────────

const mockRunRuleEngineV2 = vi.hoisted(() => ({ fn: vi.fn() }));
const mockRunRuleEngineV2Shadow = vi.hoisted(() => ({ fn: vi.fn() }));

vi.mock('@/lib/services/rule-engine-adapter', () => ({
  runRuleEngineV2: mockRunRuleEngineV2.fn,
  runRuleEngineV2Shadow: mockRunRuleEngineV2Shadow.fn,
}));

// Observe-only passthrough (same certified technique as
// ai-proposal-approval.service.test.ts): every call still executes the REAL
// resolveEntity; the wrapper exists only to prove the phase is never entered.
vi.mock('@/memory/entity-resolution', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/memory/entity-resolution')>();
  return { ...actual, resolveEntity: vi.fn(actual.resolveEntity) };
});
const resolveEntitySpy = vi.mocked(resolveEntity);

// ─── Fixtures ──────────────────────────────────────────────────────────────

// One CSV row: one import → exactly one PendingApproval from the product.
const CSV = 'date,description,amount\n2026-01-15,WALMART MEXICO,-250.00';

async function setupCompany(tag: string) {
  const user = await createTestUser(`${tag}@example.com`);
  const company = await createTestCompany(`${tag} Co`);
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);

  // Bank GL linked to the bank account → journal entries are created.
  const bankGl = await createTestGlAccount({
    companyId: company.id,
    code: '1000',
    name: 'Bank',
  });
  // Target GL the AI proposes.
  const aiGl = await createTestGlAccount({
    companyId: company.id,
    code: '6100',
    name: 'AI proposed expense',
    accountType: 'expense',
  });
  const bankAccount = await createTestBankAccount(company.id, bankGl.id);

  // Pre-existing company knowledge: the company already knows this merchant.
  // This is an entity-identity FIXTURE, not a learning artifact of the
  // decision under test — the treatment/observation rows asserted below are.
  const entity = await db.companyKnowledge.create({
    data: {
      companyId: company.id,
      type: 'COMPANY',
      canonicalName: 'WALMART MEXICO',
      aliases: [],
      metadata: {},
      source: 'test',
      status: 'active',
    },
  });

  // Deterministic AI provider response at the ONLY stubbed boundary.
  mockRunRuleEngineV2.fn.mockResolvedValue({
    outcome: 'pending',
    deterministicResult: 'no_match',
    aiProposal: {
      role: 'expense',
      glAccountCode: '6100',
      glAccountId: aiGl.id,
      suggestSubAccount: false,
      subAccountName: null,
      conditions: [],
    },
  });

  return { user, company, token, bankGl, aiGl, bankAccount, entity };
}

type Setup = Awaited<ReturnType<typeof setupCompany>>;

function getReq(s: Setup) {
  return new NextRequest(
    `http://localhost/api/import/ai-proposals?companyId=${s.company.id}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${s.token}` },
    },
  );
}

function postReq(s: Setup, body: unknown) {
  return new NextRequest(
    `http://localhost/api/import/ai-proposals?companyId=${s.company.id}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${s.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
  );
}

const emptyParams = { params: Promise.resolve({}) };

// This file's fixture rows must be removed BEFORE clearDatabase(): the shared
// helper does not delete companyKnowledge (its restrict FK blocks the company
// cascade) and never discovers companies whose membership is already gone.
// Only rows of this file's company (legalName 's10-e2e Co') are touched.
async function purgeOwnFixtures() {
  const companies = await db.company.findMany({
    where: { legalName: 's10-e2e Co' },
    select: { id: true },
  });
  const ids = companies.map((c) => c.id);
  if (ids.length === 0) return;
  const companyFilter = { companyId: { in: ids } };
  const statements = await db.bankStatement.findMany({
    where: companyFilter,
    select: { id: true },
  });
  const entries = await db.journalEntry.findMany({
    where: companyFilter,
    select: { id: true },
  });
  await db.bankTransaction
    .deleteMany({ where: { statementId: { in: statements.map((x) => x.id) } } })
    .catch(() => {});
  await db.journalLine
    .deleteMany({ where: { entryId: { in: entries.map((x) => x.id) } } })
    .catch(() => {});
  await db.journalEntry.deleteMany({ where: companyFilter }).catch(() => {});
  await db.bankStatement.deleteMany({ where: companyFilter }).catch(() => {});
  await db.bankAccount.deleteMany({ where: companyFilter }).catch(() => {});
  await db.glAccount.deleteMany({ where: companyFilter }).catch(() => {});
  await db.auditLog.deleteMany({ where: companyFilter }).catch(() => {});
  await db.entityContext.deleteMany({ where: companyFilter }).catch(() => {});
  await db.fiscalPeriod.deleteMany({ where: companyFilter }).catch(() => {});
  await db.companyMember.deleteMany({ where: companyFilter }).catch(() => {});
  // Restrict FK — must go before the company row itself.
  await db.companyKnowledge.deleteMany({ where: companyFilter }).catch(() => {});
  await db.company.deleteMany({ where: { id: { in: ids } } }).catch(() => {});
}

describe('S10 Step 1B.2 — E2E causal circuit: import → human ACCEPT → accounting → KE learning', () => {
  beforeEach(async () => {
    await purgeOwnFixtures();
    await clearDatabase();
    vi.unstubAllEnvs();
    resolveEntitySpy.mockClear();
  });

  afterEach(async () => {
    await purgeOwnFixtures();
    await clearDatabase();
    vi.unstubAllEnvs();
  });

  it(
    'A→H: the import produces the pending proposal; human ACCEPT applies the proposed GL through the sole authority and teaches nothing reusable',
    async () => {
      // Product configuration (not a stub): the productive v2 engine mode —
      // the switch production uses to enable the AI proposal chain.
      vi.stubEnv('BANK_RULE_ENGINE', 'v2');

      const s = await setupCompany('s10-e2e');

      // ─── A. Real import over the real DB ───────────────────────────────
      await ImportService.importFile({
        companyId: s.company.id,
        bankAccountId: s.bankAccount.id,
        fileName: 'walmart.csv',
        extension: 'csv',
        buffer: Buffer.from(CSV),
        content: CSV,
        userId: s.user.id,
      });

      // ─── B. The proposal exists BECAUSE of the import (never seeded).
      // requestedBy scopes to THIS run's user — the shared test DB may hold
      // pending approvals from other files/runs (clearDatabase never deletes
      // pendingApproval, which has no company FK to discover it by).
      const approval = await db.pendingApproval.findFirst({
        where: { action: 'ai_classification_proposal', requestedBy: s.user.id },
      });
      expect(approval).not.toBeNull();
      expect(approval!.status).toBe('pending');
      expect(approval!.requestedBy).toBe(s.user.id);

      const payload = approval!.payload as unknown as {
        companyId: string;
        transactionId: string;
        bankAccountId: string;
        deterministicResult: string;
        aiProposal: { role: string; glAccountCode: string; glAccountId: string };
      };
      expect(payload.companyId).toBe(s.company.id);
      expect(payload.bankAccountId).toBe(s.bankAccount.id);
      expect(payload.transactionId).toMatch(/^[0-9a-f]{64}$/);
      expect(payload.deterministicResult).toBe('no_match');
      expect(payload.aiProposal).toMatchObject({
        role: 'expense',
        glAccountCode: '6100',
        glAccountId: s.aiGl.id,
      });

      // The import created the real BankTransaction, still unclassified.
      // importHash is @unique → this lookup is unambiguous across the DB.
      const importHash = payload.transactionId;
      const bankTx = await db.bankTransaction.findFirst({
        where: { importHash },
      });
      expect(bankTx).not.toBeNull();
      expect(bankTx!.description).toBe('WALMART MEXICO');
      expect(bankTx!.glAccountId).toBeNull();
      expect(bankTx!.matchedRuleId).toBeNull();
      expect(bankTx!.journalEntryId).toBeNull();

      // ─── C. Pre-decision: no accounting, no learning ───────────────────
      expect(
        await db.journalEntry.count({ where: { companyId: s.company.id } }),
      ).toBe(0);
      const adapter = createAdapter(db, (fn) => db.$transaction(fn));
      expect(
        (await lookupTreatment(adapter, s.company.id, s.entity.id)).status,
      ).toBe('NOT_FOUND');
      expect(
        await getClassificationObservations(adapter, s.company.id, s.entity.id),
      ).toHaveLength(0);

      // ─── D. GET listing (real handler, real data) ──────────────────────
      const getRes = await GET(getReq(s), emptyParams);
      expect(getRes.status).toBe(200);
      const getBody = await getRes.json();
      expect(getBody.proposals).toHaveLength(1);
      const item = getBody.proposals[0];
      expect(item.approvalId).toBe(approval!.id);
      expect(item.transaction.id).toBe(bankTx!.id);
      expect(item.transaction.description).toBe('WALMART MEXICO');
      expect(item.proposedGlAccount).toMatchObject({
        code: '6100',
        name: 'AI proposed expense',
      });
      expect(item.deterministicResult).toBe('no_match');
      expect(item.aiProposal).toMatchObject({ role: 'expense' });
      expect(item.bankAccountId).toBe(s.bankAccount.id);

      // ─── E. POST human ACCEPT (real handler → real authority chain) ────
      resolveEntitySpy.mockClear();
      const postRes = await POST(
        postReq(s, { approvalId: approval!.id, decision: 'ACCEPT' }),
        emptyParams,
      );
      expect(postRes.status).toBe(200);
      const postBody = await postRes.json();
      expect(postBody).toMatchObject({
        decision: 'ACCEPT',
        approval: { id: approval!.id, status: 'accepted' },
      });

      // ─── F. CAS consumed ───────────────────────────────────────────────
      expect(
        (await db.pendingApproval.findUnique({ where: { id: approval!.id } }))!
          .status,
      ).toBe('accepted');

      // ─── G1. Accounting: the sole authority applied the proposed GL and
      //         produced the journal effect ──────────────────────────────
      const decidedTx = await db.bankTransaction.findUnique({
        where: { id: bankTx!.id },
      });
      expect(decidedTx!.glAccountId).toBe(s.aiGl.id);
      expect(decidedTx!.journalEntryId).not.toBeNull();

      const journal = await db.journalEntry.findUnique({
        where: { id: decidedTx!.journalEntryId! },
        include: { lines: true },
      });
      expect(journal).not.toBeNull();
      expect(journal!.companyId).toBe(s.company.id);
      expect(journal!.status).toBe('posted');
      expect(journal!.lines).toHaveLength(2);
      expect(journal!.lines.map((l) => l.glAccountId).sort()).toEqual(
        [s.aiGl.id, s.bankGl.id].sort(),
      );
      const totalDebit = journal!.lines.reduce(
        (sum, l) => sum + Number(l.debit),
        0,
      );
      expect(totalDebit).toBe(250);

      // ─── G2. BR-04 part 3: the post-commit learning phase never starts ──
      // `decideAiProposal` declares no `learnTreatment`, the authority denies
      // by default (transaction-reclassification.service.ts:302-308) and the
      // phase returns before resolving any identity (:785-796).
      expect(resolveEntitySpy).not.toHaveBeenCalled();

      // ─── G3. No learning artifact exists — not even a tentative one ────
      expect(
        (await lookupTreatment(adapter, s.company.id, s.entity.id)).status,
      ).toBe('NOT_FOUND');
      expect(
        await getClassificationObservations(adapter, s.company.id, s.entity.id),
      ).toHaveLength(0);

      // ─── H. No internal HTTP hop: GET/POST were invoked as in-process
      //         handlers above; no decision/accounting/KE logic is
      //         re-implemented anywhere in this file (code fact — audit
      //         this file; no assertion needed).
    },
    30_000,
  );

  // ─── Block 2 certification: nothing learned, so nothing is reused ──────
  // BR-04 part 3: the first human ACCEPT applies the books but teaches no
  // reusable knowledge, so a second, equivalent occurrence must reach the
  // same AI boundary again and stay pending. This is the same real pipeline
  // as above — the assertion pair (boundary crossed once per occurrence) is
  // the load-bearing observation.
  //
  // Observability boundary (FASE D): runRuleEngineV2 is the single product
  // boundary at which BOTH the deterministic v2 engine evaluation and the AI
  // proposal are produced (see rule-precedence-import-resolver.resolveWithV2).
  // import.service passes it in as the `resolveRule` callback of
  // resolveImportDecision, so the real ImportService, the real
  // resolveImportDecision and the real resolveEntity/lookupTreatment all
  // execute.
  it(
    'I: a second equivalent occurrence is NOT resolved by learned knowledge — it reaches the AI boundary again and stays pending',
    async () => {
      // Product configuration (not a stub), same switch the certified
      // A→H circuit uses for the AI proposal chain.
      vi.stubEnv('BANK_RULE_ENGINE', 'v2');

      const s = await setupCompany('s10-e2e');
      const adapter = createAdapter(db, (fn) => db.$transaction(fn));

      const FIRST_DESCRIPTION = 'WALMART MEXICO';
      // Textually different, semantically equivalent FOR THE KE: bank
      // statements routinely vary in spacing and case, and the KE's own
      // identity key is normalizeForResolution (trim + collapse runs of
      // whitespace + uppercase). Proven below rather than asserted in prose.
      const SECOND_DESCRIPTION = 'Walmart  Mexico';

      // ─── A. First occurrence: no KE treatment exists yet ─────────────
      expect(
        (await lookupTreatment(adapter, s.company.id, s.entity.id)).status,
      ).toBe('NOT_FOUND');

      await ImportService.importFile({
        companyId: s.company.id,
        bankAccountId: s.bankAccount.id,
        fileName: 'walmart-first.csv',
        extension: 'csv',
        buffer: Buffer.from(CSV),
        content: CSV,
        userId: s.user.id,
      });

      const approval = await db.pendingApproval.findFirst({
        where: { action: 'ai_classification_proposal', requestedBy: s.user.id },
      });
      expect(approval).not.toBeNull();
      expect(approval!.status).toBe('pending');

      const firstPayload = approval!.payload as unknown as {
        transactionId: string;
        aiProposal: { glAccountId: string };
      };
      const firstTx = await db.bankTransaction.findFirst({
        where: { importHash: firstPayload.transactionId },
      });
      expect(firstTx).not.toBeNull();
      expect(firstTx!.description).toBe(FIRST_DESCRIPTION);
      expect(firstTx!.glAccountId).toBeNull();

      // ─── B. Human ACCEPT through the real handler ────────────────────
      const postRes = await POST(
        postReq(s, { approvalId: approval!.id, decision: 'ACCEPT' }),
        emptyParams,
      );
      expect(postRes.status).toBe(200);
      expect(
        (await db.pendingApproval.findUnique({ where: { id: approval!.id } }))!
          .status,
      ).toBe('accepted');

      // ─── C. BR-04 part 3: the ACCEPT taught nothing reusable ────────
      const learned = await lookupTreatment(adapter, s.company.id, s.entity.id);
      // The books are committed (G1 above) but the post-commit phase returned
      // before any write (transaction-reclassification.service.ts:785-796).
      expect(learned.status).toBe('NOT_FOUND');
      expect(
        await getClassificationObservations(adapter, s.company.id, s.entity.id),
      ).toHaveLength(0);

      // ─── D. Equivalence is a property of the KE key, proven ──────────
      // Identity is KNOWN for both forms; the missing piece is the TREATMENT,
      // which the denied learning phase never created.
      expect(SECOND_DESCRIPTION).not.toBe(FIRST_DESCRIPTION);
      expect(normalizeForResolution(SECOND_DESCRIPTION)).toBe(
        normalizeForResolution(FIRST_DESCRIPTION),
      );
      // The product's own resolver must agree both occurrences are the same
      // entity — this runs the REAL resolveEntity, not a stub.
      expect(await resolveEntity(s.company.id, SECOND_DESCRIPTION)).toEqual({
        status: 'KNOWN',
        entityId: s.entity.id,
      });

      // ─── E. Second occurrence through the REAL import pipeline ───────
      const SECOND_CSV = `date,description,amount\n2026-02-20,${SECOND_DESCRIPTION},-310.00`;

      const ruleEngineCallsBefore =
        mockRunRuleEngineV2.fn.mock.calls.length;
      // Load-bearing control: the boundary WAS crossed by the first
      // occurrence (it produced that occurrence's AI proposal), so it is live
      // and reachable in this very run. Because nothing was learned, it must
      // be crossed again for the second occurrence.
      expect(ruleEngineCallsBefore).toBeGreaterThan(0);
      const approvalsBefore = await db.pendingApproval.count({
        where: { action: 'ai_classification_proposal', requestedBy: s.user.id },
      });
      const txsBefore = await db.bankTransaction.count({
        where: { statement: { companyId: s.company.id } },
      });

      await ImportService.importFile({
        companyId: s.company.id,
        bankAccountId: s.bankAccount.id,
        fileName: 'walmart-second.csv',
        extension: 'csv',
        buffer: Buffer.from(SECOND_CSV),
        content: SECOND_CSV,
        userId: s.user.id,
      });

      // ─── F. The AI boundary is reached again — no short-circuit exists ─
      // Without learned knowledge the deterministic/AI boundary runs once more
      // for the second occurrence and persists a second proposal.
      expect(mockRunRuleEngineV2.fn.mock.calls.length).toBe(
        ruleEngineCallsBefore + 1,
      );
      expect(
        await db.pendingApproval.count({
          where: { action: 'ai_classification_proposal', requestedBy: s.user.id },
        }),
      ).toBe(approvalsBefore + 1);

      // ─── G. The new movement stays pending a human decision ──────────
      const txsAfter = await db.bankTransaction.count({
        where: { statement: { companyId: s.company.id } },
      });
      expect(txsAfter).toBe(txsBefore + 1);

      const secondTx = await db.bankTransaction.findFirst({
        where: {
          statement: { companyId: s.company.id },
          id: { not: firstTx!.id },
        },
      });
      expect(secondTx).not.toBeNull();
      expect(secondTx!.id).not.toBe(firstTx!.id);
      expect(secondTx!.description).toBe(SECOND_DESCRIPTION);
      // Nothing was applied: no learned treatment, no rule attribution.
      expect(secondTx!.glAccountId).toBeNull();
      expect(secondTx!.matchedRuleId).toBeNull();

      // The first occurrence's own classification is untouched.
      const firstAfter = await db.bankTransaction.findUnique({
        where: { id: firstTx!.id },
      });
      expect(firstAfter!.glAccountId).toBe(s.aiGl.id);
    },
    30_000,
  );
});
