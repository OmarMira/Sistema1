import { db } from '@/lib/db';
import {
  loadPendingHumanDecisionRefs,
  lockBankTransactionsForDecision,
  withoutPendingHumanDecision,
} from '@/lib/services/transaction-invariants';

export async function revalidateAutoMatchCandidate(
  executor: Pick<typeof db, 'pendingApproval' | 'bankTransaction'>,
  txId: string,
  companyId: string,
): Promise<boolean> {
  await lockBankTransactionsForDecision(executor, companyId, [txId]);
  const pendingRefs = await loadPendingHumanDecisionRefs(executor, companyId);
  const row = await executor.bankTransaction.findFirst({
    where: { id: txId, AND: [withoutPendingHumanDecision(pendingRefs)] },
    select: { id: true },
  });
  return row !== null;
}
