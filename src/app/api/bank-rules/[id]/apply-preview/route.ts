import { NextResponse } from 'next/server';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { reviewedApplyPreview } from '@/lib/services/reviewed-activation-service';
import { ScopedRuleWriteError } from '@/lib/services/scoped-bank-rule-write';

// POST /api/bank-rules/[id]/apply-preview — read-only preview, no writes.
export const POST = apiHandler(async (_request, context: RouteContext) => {
  const { companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const { id } = await context.params;

  try {
    const result = await reviewedApplyPreview(companyId, id);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof ScopedRuleWriteError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    throw error;
  }
});
