import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { ObservedNameRole } from '@prisma/client';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { AppError } from '@/lib/api-error';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { classifyEntity, getEntityCandidates } from '@/lib/services/entity-classifier';
import { parseConversationalContext } from '@/lib/services/conversational-service';
import { safeAuditLog } from '@/lib/services/audit-service';
import { db } from '@/lib/db';
import { movementDirectionSchema } from '@/lib/validations/conversational-parse';
import { transactionIntentSchema } from '@/lib/constants/transaction-intent';
import { logger } from '@/lib/logger';
import { serverT } from '@/lib/server-i18n';
import { handleRouteError } from '@/lib/route-error-handler';

// Advisory metadata: an unrecognised name role is ignored, never fatal, so confirming an
// entity can never fail because of it. The Prisma enum is the authority for the labels.
const observedNameRoleSchema = z.enum(ObservedNameRole);

export const POST = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const locale = request.headers.get('x-locale') ?? 'en';

  try {
    const body = await request.json();
    const { pattern, userInput, glAccountCode, role, transactionDirection, directionOverride, userDescription, intent, autoAssign, createRule } = body;

    if (!pattern) {
      return NextResponse.json(
        { error: serverT(locale, 'learning.patternRequired') },
        { status: 400 },
      );
    }

    if (body.entityId !== undefined && (typeof body.entityId !== 'string' || !body.entityId.trim() || body.entityId.length > 200)) {
      return NextResponse.json({ error: 'Invalid entity identity.' }, { status: 400 });
    }

    const directionResult = movementDirectionSchema.optional().safeParse(transactionDirection);
    if (!directionResult.success) {
      return NextResponse.json({ error: serverT(locale, 'learning.movementDirectionInvalid') }, { status: 400 });
    }
    const movementDirection = directionResult.data;
    // Relationship-only saves remain independent of movement classification.
    if ((!role || autoAssign || createRule === true) && !movementDirection) {
      return NextResponse.json({ error: serverT(locale, 'learning.movementDirectionRequired') }, { status: 400 });
    }

    // Validate intent only when a concrete value is provided; null/undefined mean no intent.
    const intentResult = intent == null ? null : transactionIntentSchema.safeParse(intent);
    if (intentResult !== null && !intentResult.success) {
      return NextResponse.json(
        { error: 'Invalid intent value' },
        { status: 400 },
      );
    }
    const parsedIntent = intentResult === null ? null : intentResult.data;

    const observedNameRoleResult = observedNameRoleSchema.safeParse(body.observedNameRole);
    const parsedObservedNameRole = observedNameRoleResult.success ? observedNameRoleResult.data : null;

    const trimmedUserDescription = typeof userDescription === 'string' ? userDescription.trim() : userDescription;

    // Log direction override for audit trail
    if (directionOverride) {
      logger.warn('[DIRECTION OVERRIDE]', { pattern, role, userId });
    }

    let finalRole = role;
    let finalGlAccountCode = glAccountCode;

    if (!finalRole) {
      // Fallback AI inference for conversational flow
      const parseResult = await parseConversationalContext(
        companyId,
        pattern,
        userInput || pattern,
        userId,
        undefined,
        undefined,
        movementDirection,
        locale,
      );
      if (!parseResult.role) {
        return NextResponse.json({ error: serverT(locale, 'learning.movementDirectionRequired') }, { status: 400 });
      }
      finalRole = parseResult.role;
      finalGlAccountCode = finalGlAccountCode || parseResult.glAccountCode;
    }

    // Validate userDescription is required when role resolves to OTRO
    if (finalRole === 'OTRO' && !trimmedUserDescription) {
      return NextResponse.json(
        { error: 'userDescription is required when role is OTRO' },
        { status: 400 },
      );
    }

    // Validate createRule prerequisite
    if (createRule === true && (!parsedIntent || !finalGlAccountCode)) {
      return NextResponse.json(
        { error: 'Intent and GL account are required when createRule is true' },
        { status: 400 },
      );
    }

    const classifyResult = await classifyEntity({
      companyId,
      pattern,
      ...(body.entityId !== undefined ? { entityId: body.entityId } : {}),
      role: finalRole,
      roles: [finalRole],
      glAccountCode: finalGlAccountCode || undefined,
      source: 'user',
      userId,
      transactionDirection: movementDirection,
      userDescription: trimmedUserDescription ?? null,
      intent: parsedIntent,
      createRule: createRule === true,
      ...(autoAssign !== undefined ? { autoAssign } : {}),
      observedNameRole: parsedObservedNameRole,
    });

    const ruleRequested = createRule === true;
    const ruleCreationWarning = classifyResult.warning ? true : false;
    // BR-03: additive rule-state reporting. `ruleCreated` keeps meaning "a rule
    // was created" (now inactive by default); activation is never implied.
    const ruleState = classifyResult.ruleState;
    const ruleCreated = ruleRequested && !ruleCreationWarning
      && (ruleState === undefined || ruleState === 'created-inactive');
    const requiresReview = ruleRequested && (ruleCreationWarning || ruleState === 'requires-decision');

    // ENTITY-CLASSIFY-AUDIT-001: the domain classification is already
    // persisted (EntityContext + optional active BankRule, inside the
    // classifyEntity transaction). An audit failure must NOT convert the
    // successful classification into an HTTP failure (pattern published in
    // AUDIT-SIDE-EFFECT-001: resolve/rehabilitate/authorize).
    try {
      await safeAuditLog({
        companyId,
        userId,
        action: 'ENTITY_CLASSIFIED',
        entity: 'EntityContext',
        details: {
          pattern,
          role: finalRole,
          glAccountCode: finalGlAccountCode || null,
          directionOverride: directionOverride || undefined,
          intent: parsedIntent,
          userDescription: trimmedUserDescription ?? null,
          ruleCreated,
          requiresReview,
          ruleState: ruleState ?? null,
          ruleId: classifyResult.ruleId ?? null,
          createRule: ruleRequested,
        },
      });
    } catch (auditError) {
      logger.error('[ENTITY_CLASSIFIED_AUDIT_FAILED]', {
        companyId,
        userId,
        pattern,
        role: finalRole,
        error: auditError instanceof Error ? auditError.message : String(auditError),
      });
    }

    return NextResponse.json({
      success: true,
      data: { role: finalRole, entityContext: classifyResult.context },
      ...(classifyResult.warning ? { warning: classifyResult.warning } : {}),
      ...(ruleState ? { ruleState } : {}),
      ...(classifyResult.ruleId ? { ruleId: classifyResult.ruleId } : {}),
      ...(classifyResult.ruleMessage ? { ruleMessage: classifyResult.ruleMessage } : {}),
      ...(ruleRequested && ruleCreated ? { ruleCreated: true } : {}),
      ...(ruleRequested && !ruleCreated ? { ruleCreated: false } : {}),
      ...(requiresReview ? { requiresReview: true } : {}),
    });
  } catch (error: unknown) {
    return handleRouteError(error, '[CLASSIFY ENTITY ERROR]', 'Error al clasificar la entidad');
  }
});

export const GET = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireModuleEntitlement('banking');
  const locale = request.headers.get('x-locale') ?? 'en';
  const { searchParams } = new URL(request.url);
  const includeOtro = searchParams.get('includeOtro') === 'true';

  try {
    if (includeOtro) {
      // Return OTRO entities for review/re-classification
      const otroEntities = await db.entityContext.findMany({
        where: { companyId, role: 'OTRO' },
        orderBy: { updatedAt: 'desc' },
      });

      await safeAuditLog({
        companyId,
        userId,
        action: 'ENTITY_OTRO_FETCHED',
        entity: 'EntityContext',
        details: { count: otroEntities.length },
      });

      return NextResponse.json({ success: true, data: otroEntities });
    }

    const candidates = await getEntityCandidates(companyId);

    await safeAuditLog({
      companyId,
      userId,
      action: 'ENTITY_CANDIDATES_FETCHED',
      entity: 'EntityContext',
      details: { count: candidates.length },
    });

    return NextResponse.json({ success: true, data: candidates });
  } catch (error: unknown) {
    return handleRouteError(error, '[ENTITY CANDIDATES ERROR]', 'Error al obtener candidatos');
  }
});
