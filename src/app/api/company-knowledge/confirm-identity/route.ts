import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { confirmEntityIdentity } from '@/internal/company-knowledge/entity/service';
import { entityTypeSchema } from '@/internal/company-knowledge/entity/types';

const inputSchema = z.object({
  canonicalName: z.string().trim().min(1).max(200),
  observedAlias: z.string().trim().min(1).max(200),
  entityType: entityTypeSchema,
  targetEntityId: z.string().trim().min(1).max(200).optional(),
}).strict();

// Explicit administrative identity confirmation only: no role, rule or movement writes.
export const POST = apiHandler(async (request: NextRequest, _context: RouteContext) => {
  const { companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  const parsed = inputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid identity confirmation' }, { status: 400 });
  try {
    const record = await confirmEntityIdentity({ ...parsed.data, companyId, rejectUnconfirmedExisting: true });
    return NextResponse.json({ data: { id: record.id, canonicalName: record.canonicalName, identityStatus: 'KNOWN' } });
  } catch (error) {
    // Do not echo conflicting names or internal storage details into the response.
    return NextResponse.json({ error: 'Identity could not be confirmed. Refresh and review existing identities.' }, { status: 409 });
  }
});
