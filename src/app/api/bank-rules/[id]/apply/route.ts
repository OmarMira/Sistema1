import { NextResponse } from 'next/server';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { applyReviewedRule } from '@/lib/services/reviewed-activation-service';
import { ScopedRuleWriteError } from '@/lib/services/scoped-bank-rule-write';

// POST /api/bank-rules/[id]/apply — applies an activated scoped rule.
//
// Fase 3 — the reviewed "Aplicar al historial" button MUST confirm the exact
// movement set it reviewed. Body: { reviewedTxIds: string[], period: string }.
// - Missing reviewed list or missing period → 400, NO writes.
// - The server verifies the exact set and the period; applies ONLY the
//   verified ids.
// - Set changed (same total included) → HTTP 200 with status 'STALE_PREVIEW'
//   and a fresh preview (movements + period) for re-review; no writes.
// - Period mismatch → 409, no writes.
export const POST = apiHandler(async (request, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const { id } = await context.params;

  let body: unknown = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const reviewedTxIds = (body as { reviewedTxIds?: unknown } | null)?.reviewedTxIds;
  const period = (body as { period?: unknown } | null)?.period;

  if (
    !Array.isArray(reviewedTxIds) ||
    reviewedTxIds.length === 0 ||
    !reviewedTxIds.every((value) => typeof value === 'string')
  ) {
    return NextResponse.json(
      { error: 'reviewedTxIds is required: the exact movement ids from the reviewed preview' },
      { status: 400 },
    );
  }
  if (typeof period !== 'string' || period.length === 0) {
    return NextResponse.json(
      { error: 'period is required: the period shown in the reviewed preview' },
      { status: 400 },
    );
  }

  const previewSnapshot = (body as { previewSnapshot?: unknown } | null)?.previewSnapshot;
  if (typeof previewSnapshot !== 'string' || !/^[a-f0-9]{64}$/.test(previewSnapshot)) {
    return NextResponse.json({ error: 'The reviewed preview snapshot is required' }, { status: 400 });
  }

  try {
    const result = await applyReviewedRule(companyId, id, userId, {
      reviewedTxIds,
      previewSnapshot,
      period,
    });
    if (result.status === 'STALE_PREVIEW') {
      // Fail closed: nothing was written; the caller re-reviews the fresh preview.
      return NextResponse.json(result);
    }
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof ScopedRuleWriteError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    throw error;
  }
});
