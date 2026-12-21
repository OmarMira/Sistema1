import crypto from 'crypto';
import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { createAuditLogWithRetry } from '@/lib/audit';
import {
  eligibleForClassificationWhere,
  loadPendingHumanDecisionRefs,
  lockBankTransactionsForDecision,
  withoutPendingHumanDecision,
} from '@/lib/services/transaction-invariants';
import {
  findConflictingMovement,
  postJournalEntriesForClassifiedMovements,
} from '@/lib/services/apply-all-engine';
import { ScopedRuleWriteError } from '@/lib/services/scoped-bank-rule-write';

// ─── Pending human-decision guard (E2E Decision-Learning Loop §6) ──────
//
// Same contract as the Apply-All guard (§2): a BankTransaction governed by an
// ACTIVE human decision must never be classified by single-rule apply. The
// governing decision is a PendingApproval row with
// action='ai_classification_proposal' and status='pending'; it references the
// transaction through payload.transactionId, whose real value is
// BankTransaction.importHash (documented in ai-proposal-approval.service).
// Resolved approvals (accepted/corrected/rejected/...) never exclude — only
// the still-pending decision does.

export async function excludePendingHumanDecisions(
  executor: Pick<typeof db, 'pendingApproval'>,
  companyId: string,
): Promise<Prisma.BankTransactionWhereInput> {
  return withoutPendingHumanDecision(
    await loadPendingHumanDecisionRefs(executor, companyId),
  );
}

export interface SingleRuleApplyInput {
  reviewedPeriod?: string;
  companyId: string;
  userId: string;
  rule: {
    id: string;
    name: string;
    glAccountId: string | null;
    debitGlAccountId: string | null;
    creditGlAccountId: string | null;
    postingMode?: string | null;
  };
  debitIds: string[];
  creditIds: string[];
}

export interface SingleRuleApplyResult {
  actualMatched: number;
  acquiredIds: string[];
  applyRecordId?: string;
}

/**
 * Executes the single-rule classification application in a transactional scope.
 *
 * Acquisition is the single source of truth: rows are claimed via
 * `updateManyAndReturn` and the RuleApplyRecord is created, linked, and linked
 * to journals ONLY for actually acquired rows. A concurrent loser that acquires
 * zero rows creates no durable record and cannot overwrite another apply's
 * ruleApplyRecordId.
 *
 * Applying a rule ALWAYS posts the accounting entry (product decision, Step 6):
 * the classified rows get the SAME posted journal entry Apply All posts, written
 * through the ONE shared posting routine on this same transaction — so the
 * classification and its entry commit or roll back together, and a movement
 * that already carries an entry is never posted twice.
 */
export async function executeSingleRuleClassificationApply(
  tx: any,
  input: SingleRuleApplyInput,
): Promise<SingleRuleApplyResult> {
  const { companyId, userId, rule, debitIds, creditIds } = input;
  let actualMatched = 0;
  const acquiredIds: string[] = [];

  // "Clasificar sin asentar": this rule only classifies future matches for the
  // accountant report. It never posts, so it cannot be executed from "Apply"
  // (which always posts). Refuse before any write.
  if (rule.postingMode === 'classify_only') {
    throw new ScopedRuleWriteError(
      'This rule only classifies (classify without posting); it cannot be applied from here.',
      409,
    );
  }

  // Level 1 + Level 2 lock before reading PendingApproval and claiming rows:
  // prevents TOCTOU races with concurrent conflict creation or resolution.
  await lockBankTransactionsForDecision(tx, companyId, [...debitIds, ...creditIds]);

  // Write-time guard (§6): re-read ACTIVE human decisions inside THIS same
  // locked transaction before any write.
  const pendingHumanDecision = withoutPendingHumanDecision(
    await loadPendingHumanDecisionRefs(tx, companyId),
  );

  // Conflict refusal: the SAME write-path conflict notion Apply All reports —
  // a movement matched by more than one ACTIVE rule is never applied. Runs
  // inside the locked transaction, before any write, so a conflict leaves
  // neither a classification nor an entry behind.
  const candidateIds = [...new Set([...debitIds, ...creditIds])];
  if (candidateIds.length > 0) {
    const candidateRows = await tx.bankTransaction.findMany({
      where: { id: { in: candidateIds } },
      select: { id: true, date: true, description: true, amount: true, statementId: true },
    });
    const candidateStatementIds = [...new Set<string>(candidateRows.map((r: any) => r.statementId))];
    const candidateStatements = await tx.bankStatement.findMany({
      where: { id: { in: candidateStatementIds } },
      select: { id: true, bankAccountId: true },
    });
    const bankAccountByStatement = new Map<string, string>(
      candidateStatements.map((s: any) => [s.id, s.bankAccountId]),
    );
    const conflict = await findConflictingMovement(
      tx,
      companyId,
      candidateRows.map((row: any) => ({
        id: row.id,
        date: row.date,
        description: row.description,
        amount: Number(row.amount),
        bankAccountId: bankAccountByStatement.get(row.statementId),
      })),
    );
    if (conflict) {
      throw new ScopedRuleWriteError(
        `Conflict: movement ${conflict.transactionId} is matched by more than one active rule (${conflict.rules
          .map((r) => r.name)
          .join(', ')}). Resolve the conflict before applying.`,
        409,
      );
    }
  }

  if (debitIds.length > 0) {
    const debitAccountId = rule.debitGlAccountId || rule.glAccountId;
    const updatedRows = await tx.bankTransaction.updateManyAndReturn({
      where: {
        AND: [
          eligibleForClassificationWhere({ id: { in: debitIds } }),
          pendingHumanDecision,
        ],
      },
      data: { glAccountId: debitAccountId, matchedRuleId: rule.id },
      select: { id: true },
    });
    actualMatched += updatedRows.length;
    acquiredIds.push(...updatedRows.map((r: any) => r.id));
  }

  if (creditIds.length > 0) {
    const creditAccountId = rule.creditGlAccountId || rule.glAccountId;
    const updatedRows = await tx.bankTransaction.updateManyAndReturn({
      where: {
        AND: [
          eligibleForClassificationWhere({ id: { in: creditIds } }),
          pendingHumanDecision,
        ],
      },
      data: { glAccountId: creditAccountId, matchedRuleId: rule.id },
      select: { id: true },
    });
    actualMatched += updatedRows.length;
    acquiredIds.push(...updatedRows.map((r: any) => r.id));
  }

  let applyRecordId: string | undefined;

  // Only create RuleApplyRecord and link if we actually acquired rows!
  if (acquiredIds.length > 0) {
    const record = await tx.ruleApplyRecord.create({
      data: {
        companyId,
        origin: 'single-rule',
        ruleId: rule.id,
        userId,
        state: 'applied',
        idempotencyKey: crypto.randomUUID(),
      },
    });
    applyRecordId = record.id;

    await tx.bankTransaction.updateMany({
      where: { id: { in: acquiredIds } },
      data: { ruleApplyRecordId: record.id },
    });
  }

  // Post the accounting entry for exactly the rows this apply acquired. Inside
  // THIS transaction: a posting failure rolls the classification back too, and
  // the writer skips rows that already carry an entry (idempotency).
  const { journalEntryByTx } = await postJournalEntriesForClassifiedMovements(
    tx,
    companyId,
    acquiredIds,
  );

  // Anchor the generated entries to the apply record, as Apply All does: the
  // revert/rollback path voids this record's journal entries, so an unlinked
  // entry would survive a revert of the classification that produced it.
  if (applyRecordId && journalEntryByTx.size > 0) {
    await tx.journalEntry.updateMany({
      where: { id: { in: [...journalEntryByTx.values()] } },
      data: { ruleApplyRecordId: applyRecordId },
    });
  }

  await createAuditLogWithRetry(
    {
      companyId,
      userId,
      action: 'RULE_APPLIED',
      entity: 'BankRule',
      entityId: rule.id,
      details: JSON.stringify({ matchedCount: actualMatched, ruleName: rule.name,
        ...(input.reviewedPeriod ? { verified: true, period: input.reviewedPeriod } : {}),
      }),
    },
    tx as any,
  );

  return {
    actualMatched,
    acquiredIds,
    applyRecordId,
  };
}