import { NextRequest, NextResponse } from 'next/server';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { parseConversationalContext } from '@/lib/services/conversational-service';
import { safeAuditLog } from '@/lib/services/audit-service';
import { logger } from '@/lib/logger';
import { readJsonConfig, fileExists } from '@/lib/config-loader';
import { db } from '@/lib/db';
import { conversationalParseSchema, movementDirectionSchema } from '@/lib/validations/conversational-parse';
import { serverT } from '@/lib/server-i18n';

// ── POST /api/learning/conversational-parse ──────────────────────
export const POST = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  // Cross-module policy (11D-D): REQUIRE_ALL — both modules must be effective.
  await requireModuleEntitlement('accounting');
  await requireModuleEntitlement('banking');
  const locale = request.headers.get('x-locale') ?? 'es';

  try {
    const raw = await request.json();
    if (raw.transactionDirection !== undefined && !movementDirectionSchema.safeParse(raw.transactionDirection).success) {
      return NextResponse.json({ error: serverT(locale, 'learning.movementDirectionInvalid') }, { status: 400 });
    }
    const parsed = conversationalParseSchema.safeParse(raw);

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues.map((i) => i.path[0] === 'directionProfile'
          ? serverT(locale, 'learning.movementProfileInvalid') : i.message).join('; ') },
        { status: 400 },
      );
    }

    const { pattern, directionProfile } = parsed.data;
    const userInput = (parsed.data.userInput || parsed.data.userAnswer)!.trim();

    // Dominance is not a movement fact. Only an explicit selection or a
    // wholly one-direction valid profile can scope the account proposal.
    const direction = parsed.data.transactionDirection ?? (
      directionProfile.creditPct === 1 && directionProfile.debitPct === 0 ? 'credit'
        : directionProfile.debitPct === 1 && directionProfile.creditPct === 0 ? 'debit'
          : undefined
    );

    // Ejecutar el parser (con userId para auditoría de respuesta IA externa)
    const result = await parseConversationalContext(
      companyId,
      pattern,
      userInput,
      userId,
      undefined,
      undefined,
      direction,
      locale,
    );

    // Clarification is a read-only pending result, not a classified context.
    if (!direction) return NextResponse.json({ success: true, data: result });

    // ─── VALIDACIÓN CRÍTICA DE DIRECCIONALIDAD (EXTERNALIZADA) ───
    const creditPct = parsed.data.transactionDirection ? Number(direction === 'credit') : directionProfile.creditPct;
    const debitPct = parsed.data.transactionDirection ? Number(direction === 'debit') : directionProfile.debitPct;

    // Look up accountType from DB instead of inferring from code prefix
    let suggestedAccountType: string | undefined;
    if (result.glAccountCode) {
      const accountRecord = await db.glAccount.findFirst({
        where: { companyId, code: result.glAccountCode, isActive: true },
        select: { accountType: true },
      });
      suggestedAccountType = accountRecord?.accountType ?? undefined;
    }

    if (suggestedAccountType) {
      let directionProfiles: Record<
        string,
        { normalBalance: 'credit' | 'debit'; deviationThreshold: number; allowOpposite?: boolean }
      > = {};
      try {
        directionProfiles = await readJsonConfig('direction-profiles.json');
      } catch (fsErr) {
        logger.error('FS_ERROR_DIRECTION_PROFILES', { error: String(fsErr) });
      }

      const profile = directionProfiles[suggestedAccountType];
      const threshold = profile?.deviationThreshold ?? 0.9;
      const allowOpposite = profile?.allowOpposite ?? false;
      const isMixed = creditPct > 0.15 && debitPct > 0.15;

      // Only block if: entity is NOT mixed, opposite is not allowed,
      // AND the account's normal balance clearly contradicts the observed flow.
      if (!allowOpposite && !isMixed) {
        if (creditPct >= threshold && profile?.normalBalance === 'debit') {
          return NextResponse.json(
            {
              error: serverT(locale, 'learning.directionCreditError'),
            },
            { status: 400 },
          );
        }

        if (debitPct >= threshold && profile?.normalBalance === 'credit') {
          return NextResponse.json(
            {
              error: serverT(locale, 'learning.directionDebitError'),
            },
            { status: 400 },
          );
        }
      }

      // Warn (structured) when a mixed entity maps to Equity
      if (isMixed && suggestedAccountType === 'equity') {
        logger.warn('MIXED_ENTITY_CLASSIFIED_AS_EQUITY', { pattern, creditPct, debitPct });
      }
    }

    // ─── FIX: Proteger el AuditLog usando el servicio seguro ───
    try {
      await safeAuditLog({
        companyId,
        userId,
        action: 'CONVERSATIONAL_CONTEXT_PARSED',
        entity: 'EntityContext',
        details: {
          pattern,
          userInput,
          parsedRole: result.role,
          parsedGlAccountCode: result.glAccountCode,
          suggestSubAccount: result.suggestSubAccount,
        },
      });
    } catch (auditErr) {
      logger.warn('AUDIT_LOG_FAILED', { error: String(auditErr) });
    }
    // ──────────────────────────────────────────────────────────────

    return NextResponse.json({ success: true, data: result });
  } catch (error: unknown) {
    logger.error('CONVERSATIONAL_PARSE_ROUTE_ERROR', { errorName: error instanceof Error ? error.name : 'UnknownError' });
    return NextResponse.json(
      { error: 'Error al parsear contexto conversacional' },
      { status: 500 },
    );
  }
});
