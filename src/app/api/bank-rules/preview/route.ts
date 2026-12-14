import { NextRequest, NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import {
  previewRuleDraft,
  RuleDraftPreviewError,
  type RuleDraft,
} from '@/lib/services/rule-draft-preview';

// ─── POST /api/bank-rules/preview ──────────────────────────────────
// Forecasts what a draft rule would match over the company's unclassified
// movements: the count, a small sample and the window scanned.
// READ-ONLY — the draft is never saved and no movement, journal line or audit
// row is written. Guards are the read-only neighbours' (apply-all/preview,
// simulate/candidate): company context + banking module entitlement.
//
// Body: the draft the form builds — { conditionType, conditionValue,
// conditions, transactionDirection }. The company comes from the context,
// never the body.
export const POST = apiHandler(async (request: NextRequest) => {
  const { companyId } = requireCompanyContext();
  await requireModuleEntitlement('banking');

  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const draft: RuleDraft = {
    conditionType: typeof body.conditionType === 'string' ? body.conditionType : null,
    conditionValue:
      typeof body.conditionValue === 'string' || typeof body.conditionValue === 'number'
        ? String(body.conditionValue)
        : null,
    conditions: body.conditions,
    transactionDirection:
      typeof body.transactionDirection === 'string' ? body.transactionDirection : null,
  };

  try {
    return NextResponse.json(await previewRuleDraft(companyId, draft));
  } catch (error) {
    if (error instanceof RuleDraftPreviewError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    throw error;
  }
});
