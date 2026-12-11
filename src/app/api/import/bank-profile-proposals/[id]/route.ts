import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { decideBankProfileProposal, getBankProfileProposal } from '@/lib/services/bank-profile-proposal.service';

const decisionSchema = z.object({
  companyId: z.string().optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['accept', 'reject']),
}).strict();

export const GET = apiHandler(async (_request: NextRequest, context: RouteContext) => {
  const { companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const { id } = await context.params;
  const result = await getBankProfileProposal({ companyId, approvalId: id ?? '' });
  if (result.status !== 'OK') return NextResponse.json({ status: result.status }, { status: 404 });
  return NextResponse.json(result);
});

export const POST = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { companyId, userId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  let body: unknown;
  try { body = await request.json(); } catch { return NextResponse.json({ status: 'INVALID_INPUT' }, { status: 400 }); }
  const parsed = decisionSchema.safeParse(body);
  if (!parsed.success || (parsed.data.companyId !== undefined && parsed.data.companyId !== companyId)) {
    return NextResponse.json({ status: 'INVALID_INPUT' }, { status: 400 });
  }
  const { id } = await context.params;
  const result = await decideBankProfileProposal({
    companyId, userId, approvalId: id ?? '', digest: parsed.data.digest, decision: parsed.data.decision,
  });
  const status = result.status === 'ACCEPTED' || result.status === 'REJECTED' ? 200
    : result.status === 'NOT_FOUND' ? 404 : result.status === 'INVALID_INPUT' ? 400 : 409;
  return NextResponse.json(result, { status });
});
