import { NextResponse } from 'next/server';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { reviewedApplyPreview } from '@/lib/services/reviewed-activation-service';
import { ScopedRuleWriteError } from '@/lib/services/scoped-bank-rule-write';

// POST /api/bank-rules/[id]/apply-preview — read-only preview, no writes.
//
// Fase 3c — optional body { period }: when present ('YYYY-MM' or
// 'YYYY-MM..YYYY-MM'), the FIRST preview is scoped to it through the SAME
// server-side filter the apply re-verifies with. Absent body/period → the
// legacy unscoped preview, byte-identical (no period argument forwarded).
export const POST = apiHandler(async (request, context: RouteContext) => {
  const { companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const { id } = await context.params;

  let period: string | undefined;
  try {
    const body = await request.json();
    const raw = (body as { period?: unknown } | null)?.period;
    if (raw !== undefined) {
      if (typeof raw !== 'string' || raw.length === 0) {
        return NextResponse.json(
          { error: 'period must be a month (YYYY-MM) or range (YYYY-MM..YYYY-MM)' },
          { status: 400 },
        );
      }
      period = raw;
    }
  } catch {
    // Body-less / invalid-JSON request: keep the legacy unscoped preview.
  }

  try {
    const result = await reviewedApplyPreview(companyId, id, period);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof ScopedRuleWriteError) {
      return NextResponse.json({ error: error.message }, { status: error.statusCode });
    }
    throw error;
  }
});
