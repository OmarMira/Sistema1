import { NextRequest, NextResponse } from 'next/server';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { parseConversationalContext } from '@/lib/services/conversational-service';
import { safeAuditLog } from '@/lib/services/audit-service';
import { logger } from '@/lib/logger';
import {
  isValidNormalBalance,
  loadDirectionProfiles,
  resolveDirectionProfile,
} from '@/lib/services/direction-validation';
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

    // Look up accountType, code and normalBalance from DB instead of inferring from code prefix
    const accountRecord = result.glAccountCode
      ? await db.glAccount.findFirst({
          where: { companyId, code: result.glAccountCode, isActive: true },
          select: { accountType: true, code: true, normalBalance: true },
        })
      : null;

    const suggestedAccountType =
      accountRecord?.accountType ??
      result.suggestedGlAccount?.accountType ??
      result.account?.accountType ??
      undefined;
    const suggestedAccountCode =
      accountRecord?.code ??
      result.suggestedGlAccount?.code ??
      result.account?.code ??
      (result.glAccountCode || undefined);
    const suggestedNormalBalance =
      accountRecord?.normalBalance ??
      result.suggestedGlAccount?.normalBalance ??
      result.account?.normalBalance ??
      undefined;

    let directionProfiles: Record<string, unknown>;
    try {
      directionProfiles = loadDirectionProfiles();
    } catch (cfgErr) {
      logger.error('DIRECTION_PROFILES_CONFIG_ERROR', { error: String(cfgErr) });
      return NextResponse.json(
        { error: 'Direction profiles configuration is invalid or unavailable.' },
        { status: 500 },
      );
    }

    if (suggestedAccountType) {
      const profile = resolveDirectionProfile(
        directionProfiles,
        suggestedAccountType,
        suggestedAccountCode,
      );
      if (!profile) {
        logger.error('DIRECTION_PROFILE_NOT_FOUND', {
          accountType: suggestedAccountType,
          accountCode: suggestedAccountCode,
        });
        return NextResponse.json(
          { error: `Direction profile missing or invalid for accountType "${suggestedAccountType}".` },
          { status: 500 },
        );
      }

      if (!isValidNormalBalance(suggestedNormalBalance)) {
        logger.error('SUGGESTED_ACCOUNT_INVALID_NORMAL_BALANCE', {
          accountCode: suggestedAccountCode,
          normalBalance: suggestedNormalBalance,
        });
        return NextResponse.json(
          { error: 'Suggested GL account has no valid normalBalance defined.' },
          { status: 500 },
        );
      }

      const threshold = profile.deviationThreshold;
      const allowOpposite = profile.allowOpposite === true;
      const isMixed = creditPct > 0.15 && debitPct > 0.15;

      // Only block if: entity is NOT mixed, opposite is not allowed,
      // AND the account's own normal balance clearly contradicts the observed flow.
      if (!allowOpposite && !isMixed) {
        if (creditPct >= threshold && suggestedNormalBalance === 'debit') {
          return NextResponse.json(
            {
              error: serverT(locale, 'learning.directionCreditError'),
            },
            { status: 400 },
          );
        }

        if (debitPct >= threshold && suggestedNormalBalance === 'credit') {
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
