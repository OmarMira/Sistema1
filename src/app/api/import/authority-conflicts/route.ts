import { NextRequest, NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { listAuthorityConflicts } from '@/lib/services/authority-conflict-resolution.service';

export const GET = apiHandler(async (request: NextRequest) => {
  const { userId, companyId } = requireCompanyContext();
  if (!userId || userId === 'anonymous') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  await requireCompanyRole(companyId, ['company_admin', 'employee']);
  await requireModuleEntitlement('banking');

  const { searchParams } = new URL(request.url);
  const statusParam = searchParams.get('status') || 'pending';
  if (!['pending', 'resolved'].includes(statusParam)) {
    return NextResponse.json({ error: 'Unsupported status filter' }, { status: 400 });
  }
  const bankAccountId = searchParams.get('bankAccountId') || undefined;

  const conflicts = await listAuthorityConflicts(companyId, {
    status: statusParam,
    bankAccountId,
  });

  return NextResponse.json({ conflicts });
});
