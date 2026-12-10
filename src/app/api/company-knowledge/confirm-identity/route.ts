import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { logger } from '@/lib/logger';
import { confirmEntityIdentity } from '@/internal/company-knowledge/entity/service';
import { entityTypeSchema } from '@/internal/company-knowledge/entity/types';
import { readIdentityMeaningEnvelope, type IdentityMeaningEnvelope } from '@/lib/services/entity-classifier';

const inputSchema = z.object({
  canonicalName: z.string().trim().min(1).max(200),
  observedAlias: z.string().trim().min(1).max(200),
  entityType: entityTypeSchema,
  targetEntityId: z.string().trim().min(1).max(200).optional(),
}).strict();

// Explicit administrative identity confirmation only: no role, rule or movement writes.
// The response carries the BR-04 read-only envelope (identity + remembered
// meaning). Reading it never writes: a pending or contradictory meaning stays
// pending until a separate human confirmation exists.
export const POST = apiHandler(async (request: NextRequest, _context: RouteContext) => {
  const { companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);

  // Optional meaning scope: the same identity can be confirmed for one direction only.
  const rawDirection = new URL(request.url).searchParams.get('direction');
  if (rawDirection !== null && rawDirection !== 'debit' && rawDirection !== 'credit') {
    return NextResponse.json({ error: 'Invalid direction' }, { status: 400 });
  }

  const parsed = inputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: 'Invalid identity confirmation' }, { status: 400 });
  try {
    const record = await confirmEntityIdentity({ ...parsed.data, companyId, rejectUnconfirmedExisting: true });
    let identityMeaning: IdentityMeaningEnvelope | undefined;
    try {
      identityMeaning = await readIdentityMeaningEnvelope(companyId, {
        entityId: record.id,
        ...(rawDirection ? { direction: rawDirection } : {}),
      });
    } catch (envelopeError) {
      // A read failure must not turn a persisted confirmation into an HTTP error.
      logger.info('[IDENTITY_MEANING_UNAVAILABLE]', {
        companyId,
        entityId: record.id,
        error: envelopeError instanceof Error ? envelopeError.message : String(envelopeError),
      });
    }
    return NextResponse.json({
      data: {
        id: record.id,
        canonicalName: record.canonicalName,
        identityStatus: 'KNOWN',
        ...(identityMeaning ? { identityMeaning } : {}),
      },
    });
  } catch (error) {
    // Do not echo conflicting names or internal storage details into the response.
    return NextResponse.json({ error: 'Identity could not be confirmed. Refresh and review existing identities.' }, { status: 409 });
  }
});
