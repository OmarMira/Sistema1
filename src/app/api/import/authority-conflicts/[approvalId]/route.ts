import { NextRequest, NextResponse } from 'next/server';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { getAuthorityConflictDetail } from '@/lib/services/authority-conflict-resolution.service';

export const GET = apiHandler(async (_request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  if (!userId || userId === 'anonymous') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  await requireCompanyRole(companyId, ['company_admin', 'employee']);
  await requireModuleEntitlement('banking');

  const { approvalId } = await context.params;
  if (!approvalId) {
    return NextResponse.json({ error: 'Conflict not found' }, { status: 404 });
  }

  const conflict = await getAuthorityConflictDetail(companyId, approvalId);
  if (!conflict) {
    return NextResponse.json({ error: 'Conflict not found' }, { status: 404 });
  }

  return NextResponse.json({ conflict });
});
