import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/api-error';
import { assertActiveFiscalPeriod } from '@/lib/fiscal-period-guard';
import { appendEntryToJournalChain } from '@/lib/journal-chain';
import { recordFinalDecisionTrace } from '@/lib/final-decision-trace';
import { fromCents, sumCents, toCents } from '@/lib/money';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import {
  eligibleForClassificationWhere,
  IMPORT_AUTHORITY_CONFLICT_ACTION,
  lockBankTransactionsForDecision,
  PENDING_HUMAN_DECISION_ACTIONS,
} from '@/lib/services/transaction-invariants';
import { isUnclassifiedMovement, requiresMovementBreakdown } from './movement-breakdown-policy';
export { requiresMovementBreakdown } from './movement-breakdown-policy';

// Explicit human amounts only: no ratios, guessed defaults, rounding of extra
// decimals or generic-account fallback. Nonzero legs must resolve in the live plan.
const leg = z.object({
  glAccountId: z.string().trim().nullable().optional().transform(value => value ?? ''),
  amount: z.union([z.string(), z.number()]).transform(String)
    .refine(value => /^\d+(?:\.\d{1,2})?$/.test(value), 'Use a positive amount with at most two decimals'),
});
const answerSchema = z.object({ principal: leg, interest: leg });

/**
 * Classify one still-unclassified payment using its explicitly supplied split.
 * An unanswered/invalid payment remains unchanged in the review queue; pending
 * clarification is derived from its description, including after a reload.
 * No entity-wide rule or single-account learning is created from a split.
 */
export async function submitMovementBreakdown(companyId: string, transactionId: string, answer: unknown) {
  const parsed = answerSchema.safeParse(answer);
  if (!parsed.success) throw new ValidationError('A valid principal and interest breakdown is required');
  const legs = [parsed.data.principal, parsed.data.interest];
  let amounts: number[];
  try { amounts = legs.map(item => toCents(item.amount)); }
  catch { throw new ValidationError('Breakdown amounts are outside the supported money range'); }
  const postingLegs = legs.map((item, index) => ({
    glAccountId: item.glAccountId, amount: amounts[index]!,
    description: index === 0 ? 'Principal (user breakdown)' : 'Interest (user breakdown)',
  })).filter(item => item.amount > 0);
  if (!postingLegs.length || postingLegs.some(item => !item.glAccountId)) {
    throw new ValidationError('Each nonzero component needs an active account');
  }

  return db.$transaction(async rawTx => {
    // The extended client normalizes Decimal results; existing ledger primitives
    // accept the generated Prisma transaction interface (same runtime client).
    const tx = rawTx as unknown as Prisma.TransactionClient;
    await lockBankTransactionsForDecision(tx, companyId, [transactionId]);

    const transaction = await tx.bankTransaction.findFirst({
      where: { id: transactionId, statement: { bankAccount: { companyId } } },
      include: { statement: { include: { bankAccount: true } } },
    });
    if (!transaction) throw new NotFoundError('Transaction not found');
    if (!isUnclassifiedMovement(transaction)) {
      throw new ConflictError('This movement has already been classified, reviewed or ignored');
    }
    const pendingDecision = await tx.pendingApproval.findFirst({
      where: {
        companyId,
        action: { in: [...PENDING_HUMAN_DECISION_ACTIONS] },
        status: 'pending',
        OR: [
          { payload: { path: ['transactionId'], equals: transaction.id } },
          ...(transaction.importHash
            ? [
                { payload: { path: ['transactionId'], equals: transaction.importHash } },
                { payload: { path: ['importHash'], equals: transaction.importHash } },
              ]
            : []),
        ],
      },
    });
    if (pendingDecision) {
      throw new ConflictError(
        pendingDecision.action === IMPORT_AUTHORITY_CONFLICT_ACTION
          ? 'Resolve the pending authority conflict through its review flow first'
          : 'Resolve the pending AI proposal through its review flow first',
      );
    }
    if (!requiresMovementBreakdown(transaction.description)) {
      throw new ValidationError('This movement does not require a loan breakdown');
    }
    const bankAmount = Math.abs(toCents(transaction.amount));
    if (sumCents(...amounts) !== bankAmount) {
      throw new ValidationError('Principal and interest must equal the movement amount exactly');
    }
    const bankGlId = transaction.statement.bankAccount.glAccountId;
    if (!bankGlId) throw new ValidationError('Bank account has no linked GL account');
    const accountIds = [...new Set([bankGlId, ...postingLegs.map(item => item.glAccountId)])];
    const accounts = await tx.glAccount.findMany({
      where: { id: { in: accountIds }, companyId, isActive: true },
    });
    if (accounts.length !== accountIds.length) {
      throw new ValidationError('Every breakdown account must belong to the active company plan');
    }
    if (postingLegs.some(item => item.glAccountId === bankGlId)) {
      throw new ValidationError('The bank account cannot be a principal or interest counterparty');
    }
    await assertActiveFiscalPeriod(companyId, transaction.date, tx);

    // Claim the still-eligible row atomically. A competing classification wins
    // at most once; any later failure rolls back the claim and all journal work.
    const claimed = await tx.bankTransaction.updateMany({
      where: eligibleForClassificationWhere({ id: transactionId, statement: { bankAccount: { companyId } } }),
      data: { glAccountId: postingLegs[0]!.glAccountId },
    });
    if (claimed.count !== 1) throw new ConflictError('Movement changed; reload before submitting');

    const deposit = toCents(transaction.amount) > 0;
    const entry = await tx.journalEntry.create({
      data: {
        companyId, date: transaction.date, description: `Bank: ${transaction.description}`, status: 'posted',
        lines: { create: [
          { glAccountId: bankGlId, description: transaction.description,
            debit: deposit ? fromCents(bankAmount) : 0, credit: deposit ? 0 : fromCents(bankAmount) },
          ...postingLegs.map(item => ({
            glAccountId: item.glAccountId, description: item.description,
            debit: deposit ? 0 : fromCents(item.amount), credit: deposit ? fromCents(item.amount) : 0,
          })),
        ] },
      },
    });
    await appendEntryToJournalChain(tx, { companyId, entryId: entry.id });
    await tx.bankTransaction.update({ where: { id: transactionId }, data: { journalEntryId: entry.id } });
    await recordFinalDecisionTrace({ companyId, transactionId, source: 'USER_CORRECTION' }, tx);
    for (const accountId of accountIds) await JournalEntryService.recalculateBalance(tx, accountId);
    return { transactionId, glAccountId: postingLegs[0]!.glAccountId, journalEntryId: entry.id };
  });
}
