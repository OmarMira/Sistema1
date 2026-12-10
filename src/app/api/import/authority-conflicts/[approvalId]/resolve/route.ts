import { NextRequest, NextResponse } from 'next/server';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import {
  resolveAuthorityConflict,
  resolveAuthorityConflictBodySchema,
} from '@/lib/services/authority-conflict-resolution.service';

export const POST = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  if (!userId || userId === 'anonymous') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');

  const { approvalId } = await context.params;
  if (!approvalId) {
    return NextResponse.json({ error: 'Conflict not found' }, { status: 404 });
  }

  const rawBody = await request.json().catch(() => null);
  const parsed = resolveAuthorityConflictBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: parsed.error.issues.map((i) => i.message).join('; ') || 'Invalid resolution payload',
      },
      { status: 400 },
    );
  }

  const result = await resolveAuthorityConflict({
    companyId,
    userId,
    approvalId,
    input: parsed.data,
  });

  switch (result.status) {
    case 'OK':
      return NextResponse.json({
        decision: result.decision,
        approval: result.approval,
        transaction: result.transaction,
      });
    case 'APPROVAL_NOT_FOUND':
    case 'INVALID_ACTION':
    case 'TENANT_MISMATCH':
      return NextResponse.json({ error: 'Conflict not found' }, { status: 404 });
    case 'NOT_PENDING':
      return NextResponse.json({ error: 'Conflict already resolved' }, { status: 409 });
    case 'MOVEMENT_ALREADY_CLASSIFIED':
      return NextResponse.json(
        { error: 'Movement is already classified or reconciled' },
        { status: 409 },
      );
    case 'CONFLICT_STALE':
      return NextResponse.json(
        { error: 'Conflict rule or pattern is stale and cannot be applied', code: 'CONFLICT_STALE', detail: result.detail },
        { status: 409 },
      );
    case 'INVALID_GL_ACCOUNT':
      return NextResponse.json({ error: 'GL account not found or inactive' }, { status: 400 });
    case 'DIRECTION_PROFILE_MISMATCH':
      return NextResponse.json(
        { error: result.detail ?? 'GL account failed direction profile validation' },
        { status: 400 },
      );
  }
});
