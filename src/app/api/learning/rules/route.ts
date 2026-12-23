import { NextRequest, NextResponse } from 'next/server';
import type { GlAccountAccountType, GlAccountNormalBalance } from '@prisma/client';
import { db } from '@/lib/db';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { createAuditLogWithRetry } from '@/lib/audit';
import { createLearningRuleSchema } from '@/lib/validations/learning-rule';
import { handleRouteError } from '@/lib/route-error-handler';
import { validateDirectionProfile } from '@/lib/services/direction-validation';

export const POST = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  // Cross-module policy (11D-D): REQUIRE_ALL — both modules must be effective.
  await requireModuleEntitlement('accounting');
  await requireModuleEntitlement('banking');

  const body = await request.json();
  const parsed = createLearningRuleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Validation failed', details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
  const {
      pattern,
      lockedDirection,
      glAccountCode,
      role,
      createSubAccount,
      subAccountName,
      // v2 parameters
      conditions,
      debitGlAccountId,
      creditGlAccountId,
      debitGlAccountCode,
      creditGlAccountCode,
      priority,
    } = parsed.data;

    if (!pattern && (!conditions || !Array.isArray(conditions))) {
      return NextResponse.json(
        { error: 'companyId, and pattern or conditions are required' },
        { status: 400 },
      );
    }

    // Pre-resolve GL account IDs outside the transaction (read-only lookups)
    let resolvedDebitGlAccountId = debitGlAccountId || null;
    let resolvedCreditGlAccountId = creditGlAccountId || null;

    if (debitGlAccountCode) {
      const dbAcc = await db.glAccount.findFirst({
        where: { companyId, code: debitGlAccountCode, isActive: true },
      });
      if (!dbAcc) {
        return NextResponse.json(
          {
            error: `Debit GL account ${debitGlAccountCode} not found in this company.`,
            code: 'GL_ACCOUNT_NOT_FOUND',
          },
          { status: 400 },
        );
      }
      resolvedDebitGlAccountId = dbAcc.id;
    }

    if (creditGlAccountCode) {
      const dbAcc = await db.glAccount.findFirst({
        where: { companyId, code: creditGlAccountCode, isActive: true },
      });
      if (!dbAcc) {
        return NextResponse.json(
          {
            error: `Credit GL account ${creditGlAccountCode} not found in this company.`,
            code: 'GL_ACCOUNT_NOT_FOUND',
          },
          { status: 400 },
        );
      }
      resolvedCreditGlAccountId = dbAcc.id;
    }

    // Validate direct GL account IDs against the authenticated company.
    // Raw IDs must belong to this company (mirrors POST /api/bank-rules).
    const glAccountIdsToCheck = [resolvedDebitGlAccountId, resolvedCreditGlAccountId].filter(
      (id): id is string => Boolean(id),
    );
    if (glAccountIdsToCheck.length > 0) {
      const ownedAccounts = await db.glAccount.findMany({
        where: { id: { in: glAccountIdsToCheck }, companyId, isActive: true },
        select: { id: true },
      });
      const ownedAccountIds = new Set(ownedAccounts.map((a) => a.id));
      if (resolvedDebitGlAccountId && !ownedAccountIds.has(resolvedDebitGlAccountId)) {
        return NextResponse.json(
          { error: 'Debit GL account not found or does not belong to this company' },
          { status: 400 },
        );
      }
      if (resolvedCreditGlAccountId && !ownedAccountIds.has(resolvedCreditGlAccountId)) {
        return NextResponse.json(
          { error: 'Credit GL account not found or does not belong to this company' },
          { status: 400 },
        );
      }
    }

    // Pre-resolve parent GL account for legacy path
    // S3 (Wave 6): the annotation mirrors the Prisma enum columns, so the
    // sub-account create below can copy accountType/normalBalance unchanged.
    let parentAccount: {
      id: string;
      code: string;
      accountType: GlAccountAccountType;
      normalBalance: GlAccountNormalBalance;
      name: string;
      parentId: string | null;
    } | null = null;
    if (glAccountCode) {
      parentAccount = await db.glAccount.findFirst({
        where: { companyId, code: glAccountCode, isActive: true },
        select: {
          id: true,
          code: true,
          accountType: true,
          normalBalance: true,
          name: true,
          parentId: true,
        },
      });
      if (!parentAccount) {
        return NextResponse.json(
          {
            error: `GL account ${glAccountCode} not found in this company. Select a valid account or create one first.`,
            code: 'GL_ACCOUNT_NOT_FOUND',
          },
          { status: 400 },
        );
      }
    }

    // Validate effective direction profile before opening the transaction so
    // rejected rules perform zero writes (no sub-account, EntityContext, BankRule or AuditLog).
    // When createSubAccount is true, the child inherits parentAccount's accountType and normalBalance.
    let effectiveDebitGlAccountId = resolvedDebitGlAccountId;
    let effectiveCreditGlAccountId = resolvedCreditGlAccountId;
    if (!effectiveDebitGlAccountId && !effectiveCreditGlAccountId && parentAccount) {
      const direction = lockedDirection || 'any';
      if (direction === 'debit') {
        effectiveDebitGlAccountId = parentAccount.id;
      } else if (direction === 'credit') {
        effectiveCreditGlAccountId = parentAccount.id;
      } else {
        effectiveDebitGlAccountId = parentAccount.id;
        effectiveCreditGlAccountId = parentAccount.id;
      }
    }

    if (effectiveDebitGlAccountId || effectiveCreditGlAccountId) {
      try {
        await validateDirectionProfile(
          companyId,
          effectiveDebitGlAccountId,
          effectiveCreditGlAccountId,
        );
      } catch (validationErr: unknown) {
        const validationMsg =
          validationErr instanceof Error
            ? validationErr.message
            : 'Direction profile validation failed';
        return NextResponse.json({ error: validationMsg }, { status: 400 });
      }
    }

    // The legacy columns every created row carries. The conflict check below
    // and the create inside the transaction read these same two values, so a
    // legacy row (no conditions array) compares through one fallback rule.
    const defaultConditionType = pattern ? 'contains' : conditions?.[0]?.operator || 'contains';
    const defaultConditionValue = pattern || conditions?.[0]?.value || '';

    // ─── Conflict detection ──────────────────────────────────────────
    // The same signature — normalised conditions plus direction — must not be
    // persisted twice, whichever creation path produced the first row. This is
    // the notion the manual door already enforces (POST /api/bank-rules): a
    // legacy row stores its condition in conditionType/conditionValue and no
    // conditions array, so both sides normalise through the same fallback, and
    // 'any' is compatible with every direction.
    const normaliseCondition = (cond: {
      field: string;
      operator: string | null;
      value: unknown;
    }): string =>
      `${cond.field}|${cond.operator}|${
        cond.field === 'bankAccountId'
          ? String(cond.value)
          : String(cond.value).toLowerCase().trim()
      }`;

    const incomingConditions: Array<{
      field: string;
      operator: string | null;
      value: unknown;
    }> =
      conditions && conditions.length > 0
        ? conditions
        : [
            {
              field: 'description',
              operator: defaultConditionType,
              value: defaultConditionValue,
            },
          ];
    const incomingNorm = incomingConditions.map(normaliseCondition).sort().join('::');
    const incomingDirection = lockedDirection || 'any';

    const existingRules = await db.bankRule.findMany({
      where: { companyId },
      select: {
        id: true,
        name: true,
        isActive: true,
        transactionDirection: true,
        conditions: true,
        conditionType: true,
        conditionValue: true,
      },
    });

    for (const existing of existingRules) {
      const existingConditions: Array<{
        field: string;
        operator: string | null;
        value: unknown;
      }> =
        Array.isArray(existing.conditions) && existing.conditions.length > 0
          ? (existing.conditions as Array<{
              field: string;
              operator: string | null;
              value: unknown;
            }>)
          : [
              {
                field: 'description',
                operator: existing.conditionType,
                value: existing.conditionValue,
              },
            ];

      const existingNorm = existingConditions.map(normaliseCondition).sort().join('::');
      const existingDirection = existing.transactionDirection;
      const directionCompatible =
        incomingDirection === 'any' ||
        existingDirection === 'any' ||
        incomingDirection === existingDirection;

      if (incomingNorm === existingNorm && directionCompatible) {
        return NextResponse.json(
          {
            error: `A rule with identical conditions and direction already exists ("${existing.name}", ${existing.isActive ? 'active' : 'inactive'}). Edit that rule instead of creating a duplicate.`,
            conflictingRuleId: existing.id,
            conflictingRuleName: existing.name,
          },
          { status: 409 },
        );
      }
    }

    // Pre-fetch siblings for sub-account code generation is now done INSIDE
    // the transaction to prevent race conditions (two partners created at the
    // same time would both see 0 siblings and collide on 3040-01).

    // ─── Single atomic transaction ────────────────────────────────────
    const rule = await db.$transaction(async (tx) => {
      let legacyGlAccountId: string | null = null;

      if (parentAccount) {
        let finalGlAccountId = parentAccount.id;

        if (createSubAccount && subAccountName?.trim()) {
          // Fetch siblings INSIDE the transaction so concurrent partner creation
          // cannot produce duplicate codes. PostgreSQL serializes writes per transaction.
          const siblings = await tx.glAccount.findMany({
            where: { companyId, parentId: parentAccount.id },
            orderBy: { code: 'desc' },
            select: { code: true },
          });

          let nextCode = `${parentAccount.code}-01`;
          if (siblings.length > 0) {
            const lastCode = siblings[0]!.code;
            const parts = lastCode.split('-');
            if (parts.length > 1) {
              const suffixNum = parseInt(parts[parts.length - 1]!, 10) + 1;
              const suffixStr = suffixNum.toString().padStart(2, '0');
              nextCode = `${parentAccount.code}-${suffixStr}`;
            }
          }

          // Create new sub-account inside transaction — find free code if race
          while (
            await tx.glAccount.findUnique({
              where: { companyId_code: { companyId, code: nextCode } },
            })
          ) {
            const parts = nextCode.split('-');
            const suffixNum = parseInt(parts[parts.length - 1]!, 10) + 1;
            nextCode = `${parentAccount.code}-${suffixNum.toString().padStart(2, '0')}`;
          }
          const capitalizedSubName = subAccountName
            .trim()
            .split(/\s+/)
            .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
            .join(' ');
          const subAccount = await tx.glAccount.create({
            data: {
              companyId,
              code: nextCode,
              name: `${parentAccount.name} - ${capitalizedSubName}`,
              accountType: parentAccount.accountType,
              normalBalance: parentAccount.normalBalance,
              parentId: parentAccount.id,
              isActive: true,
            },
          });
          finalGlAccountId = subAccount.id;
        }

        legacyGlAccountId = finalGlAccountId;

        // Apply 3-way mapping logic to set bifurcated accounts if not explicitly set
        if (!resolvedDebitGlAccountId && !resolvedCreditGlAccountId) {
          const direction = lockedDirection || 'any';
          if (direction === 'debit') {
            resolvedDebitGlAccountId = finalGlAccountId;
          } else if (direction === 'credit') {
            resolvedCreditGlAccountId = finalGlAccountId;
          } else {
            resolvedDebitGlAccountId = finalGlAccountId;
            resolvedCreditGlAccountId = finalGlAccountId;
          }
        }
      }

      const capitalizedPattern = pattern
        ? pattern
            .trim()
            .split(/\s+/)
            .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
            .join(' ')
        : 'V2 Composite';

      // Determine the parent account's name dynamically. If it is already a sub-account (parentId exists and code contains a hyphen), use its parent's name.
      let ruleParentName = parentAccount?.name || '';
      if (parentAccount && !createSubAccount && parentAccount.parentId) {
        if (parentAccount.code.includes('-')) {
          const gp = await tx.glAccount.findUnique({
            where: { id: parentAccount.parentId },
            select: { name: true },
          });
          if (gp) {
            ruleParentName = gp.name;
          }
        }
      }

      // Create Bank Matching Rule inside transaction
      const newRule = await tx.bankRule.create({
        data: {
          companyId,
          name:
            parsed.data.name ||
            (parentAccount
              ? `${parentAccount.code} / ${ruleParentName} - ${capitalizedPattern}`
              : `Rule: ${capitalizedPattern}`),
          conditionType: defaultConditionType,
          conditionValue: defaultConditionValue,
          transactionDirection: lockedDirection || 'any',
          glAccountId: legacyGlAccountId,
          conditions:
            (conditions as Array<{ field: string; operator: string; value: string | number }>) ??
            null,
          debitGlAccountId: resolvedDebitGlAccountId,
          creditGlAccountId: resolvedCreditGlAccountId,
          priority: parsed.data.priority ?? 10,
          // BR-03: a candidate is saved inactive unless the caller explicitly
          // states otherwise; activating is a separate permission.
          isActive: parsed.data.isActive ?? false,
        },
      });

      // Upsert Entity Context inside transaction (role only — GL authority is KE, not EntityContext)
      if (newRule.isActive && pattern && role) {
        const normalizedPattern = pattern.toLowerCase();
        await tx.entityContext.upsert({
          where: {
            companyId_pattern: {
              companyId,
              pattern: normalizedPattern,
            },
          },
          update: {
            role,
            source: 'user',
          },
          create: {
            companyId,
            pattern: normalizedPattern,
            role,
            source: 'user',
          },
        });
      }

      // Write Audit Log inside transaction — if this throws, everything rolls back
      await createAuditLogWithRetry(
        {
          companyId,
          userId,
          action: 'RULE_CREATED_WITH_CONTEXT',
          entity: 'BankRule',
          details: JSON.stringify({
            ruleId: newRule.id,
            pattern,
            lockedDirection,
            glAccountId: legacyGlAccountId,
            debitGlAccountId: resolvedDebitGlAccountId,
            creditGlAccountId: resolvedCreditGlAccountId,
            role,
            createSubAccount,
            subAccountName,
          }),
        },
         
        tx as any,
      );

      return newRule;
    });
    // ─────────────────────────────────────────────────────────────────

    // BR-03: flags describe what actually happened. `ruleSaved` is not a
    // synonym of "active", and `ruleActivated` reports the persisted state.
    return NextResponse.json({
      success: true,
      data: rule,
      ruleSaved: true,
      ruleActivated: rule.isActive === true,
    });
  } catch (error) {
    return handleRouteError(error, '[POST LEARNING RULE ERROR]');
  }
});
