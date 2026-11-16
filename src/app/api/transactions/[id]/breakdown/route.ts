import { NextRequest, NextResponse } from 'next/server';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { submitMovementBreakdown } from '@/lib/services/movement-breakdown';

/** Explicit human clarification of one payment; no entity/rule changes. */
export const POST = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin', 'employee']);
  await requireModuleEntitlement('banking');
  const { id } = await context.params;
  const answer: unknown = await request.json();
  const transaction = await submitMovementBreakdown(companyId, id, answer);
  return NextResponse.json({ transaction });
});
