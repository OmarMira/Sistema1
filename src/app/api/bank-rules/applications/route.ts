import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { apiHandler } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';

// ─── GET /api/bank-rules/applications ──────────────────────────────
// Lists the revertible applications of the active company so the UI can offer
// the rollback action that lives at POST /api/bank-rules/applications/[id]/rollback.
//
// Read-only: no state, journal, balance or audit mutation. Company scoping,
// membership and module guard are the same ones the rollback endpoint enforces,
// so the list never advertises a batch the caller could not revert.
// Returns only { id, ruleName, appliedAt, transactionCount } per applied batch.

export const GET = apiHandler(async () => {
  const { companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');

  const records = await db.ruleApplyRecord.findMany({
    where: { companyId, state: 'applied' },
    orderBy: { appliedAt: 'desc' },
    // The list exists to undo what was just applied; the most recent 100
    // applications are always enough for that and keep the response bounded.
    take: 100,
    select: {
      id: true,
      appliedAt: true,
      rule: { select: { name: true } },
      _count: { select: { transactions: true } },
    },
  });

  return NextResponse.json({
    data: records.map((record) => ({
      id: record.id,
      ruleName: record.rule?.name ?? null,
      appliedAt: record.appliedAt.toISOString(),
      transactionCount: record._count.transactions,
    })),
  });
});
