import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { apiHandler } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { assertActiveFiscalPeriod } from '@/lib/fiscal-period-guard';
import { createAuditLogWithRetry } from '@/lib/audit';
import { JournalEntryService } from '@/lib/services/journal-entry.service';
import { appendEntryToJournalChain } from '@/lib/journal-chain';
import { excludePendingHumanDecisions } from '@/lib/services/single-rule-apply.service';
import {
  deriveMovementDirection,
  resolveEffectiveRuleGlAccountId,
} from '@/lib/services/active-rule-integrity';
import {
  loadEntityFirstContext,
  evaluateWinningRule,
  loadRolePriorities,
  type Transaction,
  type MatchingRule,
} from '@/lib/services/rule-matching-engine';
import { matchingActiveRules, type ApplyAllConflict } from '@/lib/services/apply-all-engine';
import { isRuleEngineAdapterEnabled } from '@/lib/rule-engine/flag';
import { revalidateAutoMatchCandidate } from './helpers';

// ─── POST /api/reconciliation/auto ─────────────────────────────────
// Auto-reconcile using bank rules + amount matching with journal entries.
// Body: { companyId, bankAccountId, createJournalEntries?, periodId?, matchByAmount? }
export const POST = apiHandler(async (request: NextRequest) => {
  const { userId, companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');

  const body = await request.json();
  const { bankAccountId, createJournalEntries = false, periodId, matchByAmount = true } = body;

  if (!bankAccountId) {
    return NextResponse.json({ error: 'bankAccountId is required' }, { status: 400 });
  }

  // Verify bank account
  const bankAccount = await db.bankAccount.findFirst({
    where: { id: bankAccountId, companyId },
    include: {
      glAccount: {
        select: { id: true, code: true, name: true, normalBalance: true },
      },
    },
  });
  if (!bankAccount) {
    return NextResponse.json({ error: 'Bank account not found' }, { status: 404 });
  }

  // Load entity-first context for SOCIO conflict detection
  const efCtx = await loadEntityFirstContext(companyId);

  // Get active rules sorted by priority
  const rules = await db.bankRule.findMany({
    where: { companyId, isActive: true },
    orderBy: { priority: 'asc' },
  });

  const result = await db.$transaction(async (tx) => {
    // Get unreconciled transactions
    const statements = await tx.bankStatement.findMany({
      where: { bankAccountId },
      select: { id: true },
    });
    const statementIds = statements.map((s) => s.id);

    // Match-time guard (§8): a transaction governed by an ACTIVE pending
    // human decision is never an auto-reconciliation candidate — the same
    // contract as the §2/§6 pending-decision guards.
    const unreconciledTransactions = await tx.bankTransaction.findMany({
      where: {
        statementId: { in: statementIds },
        isReconciled: false,
        AND: [await excludePendingHumanDecisions(tx, companyId)],
      },
    });

    if (unreconciledTransactions.length === 0) {
      return {
        matched: 0,
        matchedByRule: 0,
        matchedByAmount: 0,
        journalEntriesCreated: 0,
        unresolvedRuleMatches: 0,
        total: 0,
        message: 'No unreconciled transactions found.',
      };
    }

    // ── Step 1: Match by rules ──
    const matchedTxIds = new Set<string>();
    const matchMap = new Map<
      string,
      { ruleId: string; ruleName: string; glAccountId: string; journalEntryId?: string }
    >();

    // Movements matched by a rule whose destination account cannot be resolved
    // for their own direction are refused (not written) and reported here.
    let unresolvedRuleMatches = 0;
    const unresolvedTxIds = new Set<string>();
    // Product decision: when more than one active rule matches a movement the
    // system does not choose — nothing is applied and the competing rules are
    // reported (the same conflict notion Apply All uses).
    const conflicts: ApplyAllConflict[] = [];
    const conflictedTxIds = new Set<string>();

    const rolePriorities = await loadRolePriorities();
    const entityContexts = await db.entityContext.findMany({
      where: { companyId },
      select: { pattern: true, role: true },
    });

    for (const t of unreconciledTransactions) {
      if (matchedTxIds.has(t.id)) continue;

      const movement = {
        id: t.id,
        date: t.date,
        description: t.description,
        amount: Number(t.amount),
        bankAccountId: bankAccount.id,
      };
      const matchingRules = await matchingActiveRules(
        movement,
        rules,
        { knownSocioPatterns: efCtx.knownSocioPatterns, entityFirstMode: efCtx.entityFirstMode },
        isRuleEngineAdapterEnabled(),
      );

      if (matchingRules.length > 1) {
        conflictedTxIds.add(t.id);
        conflicts.push({
          transaction: {
            id: t.id,
            date: t.date,
            description: t.description,
            amount: Number(t.amount),
          },
          rules: matchingRules.map((rule) => ({ id: rule.id, name: rule.name })),
        });
        continue;
      }

      if (matchingRules.length > 0) {
        const winner = evaluateWinningRule(
          matchingRules as unknown as MatchingRule[],
          { ...t, bankAccountId: bankAccount.id } as Transaction,
          companyId,
          rolePriorities,
          entityContexts,
        );
        // BRE-012: canonical classifier may emit AMBIGUOUS (semantic tie) — no
        // winner, the transaction is left unmatched (like V2's ambiguous path).
        if (!winner) continue;

        // Direction-aware destination (the shared resolver every other flow uses):
        // when the rule defines bifurcated accounts, the destination comes from the
        // movement's own direction, never from the legacy `glAccountId` column.
        // An unresolvable direction means the movement is refused, not posted.
        const resolvedGlAccountId = resolveEffectiveRuleGlAccountId(
          winner,
          deriveMovementDirection(Number(t.amount)),
        );
        if (!resolvedGlAccountId) {
          unresolvedRuleMatches++;
          unresolvedTxIds.add(t.id);
          continue;
        }

        matchedTxIds.add(t.id);
        matchMap.set(t.id, {
          ruleId: winner.id,
          ruleName: winner.name,
          glAccountId: resolvedGlAccountId,
        });
      }
    }

    const matchedByRule = matchedTxIds.size;
    let matchedByAmount = 0;

    // ── Step 2: Match by amount with journal entries ──
    if (matchByAmount && unreconciledTransactions.length > matchedTxIds.size) {
      // Get posted journal lines for the bank GL account
      const journalLines = await tx.journalLine.findMany({
        where: {
          glAccountId: bankAccount.glAccountId,
          entry: { companyId, status: 'posted' },
        },
        include: {
          entry: {
            select: { id: true, date: true, description: true, reference: true, lines: true },
          },
        },
        orderBy: { entry: { date: 'asc' } },
      });

      // Build a map of journal entry amounts (net per entry on bank account)
      const journalEntryMap = new Map<
        string,
        { amount: number; date: string; description: string; counterGlAccountId: string }
      >();

      for (const jl of journalLines) {
        const existing = journalEntryMap.get(jl.entryId);
        const net = jl.debit - Number(jl.credit);
        if (existing) {
          existing.amount += net;
        } else {
          // Find the counter GL account
          const counterLine = jl.entry.lines.find((l) => l.glAccountId !== bankAccount.glAccountId);
          journalEntryMap.set(jl.entryId, {
            amount: net,
            date: jl.entry.date.toISOString().split('T')[0] ?? '',
            description: jl.entry.description,
            counterGlAccountId: counterLine?.glAccountId || '',
          });
        }
      }

      // Match remaining transactions by amount
      for (const t of unreconciledTransactions) {
        if (matchedTxIds.has(t.id)) continue;
        // A movement whose rule cannot resolve its own direction stays refused.
        if (unresolvedTxIds.has(t.id)) continue;
        // A conflicted movement is never reconciled by amount either: the
        // operator resolves the rule conflict first.
        if (conflictedTxIds.has(t.id)) continue;

        const txDate = t.date.toISOString().split('T')[0];
        const txAmount = t.amount;

        for (const [entryId, jeInfo] of journalEntryMap) {
          if (Math.abs(jeInfo.amount - txAmount) < 0.01 && jeInfo.date === txDate) {
            matchedTxIds.add(t.id);
            matchMap.set(t.id, {
              ruleId: '',
              ruleName: 'Amount Match',
              glAccountId: jeInfo.counterGlAccountId,
              journalEntryId: entryId,
            });
            matchedByAmount++;
            journalEntryMap.delete(entryId); // Don't reuse this entry
            break;
          }
        }
      }
    }

    // Pre-validate rules: if creating journal entries, all winning rules MUST have a GL account.
    const invalidRules = new Set<string>();
    for (const [_, match] of matchMap) {
      if (createJournalEntries && match.ruleId && (!match.glAccountId || !bankAccount.glAccountId)) {
        invalidRules.add(match.ruleName);
      }
    }

    if (invalidRules.size > 0) {
      const rulesList = Array.from(invalidRules).join(', ');
      return {
        isValidationError: true,
        message: `Error de Integridad: Las siguientes reglas no tienen una cuenta contable asignada y no pueden generar asientos automáticos: ${rulesList}. Por favor edita las reglas o desmarca la opción de crear asientos.`,
      };
    }

    let journalEntriesCreated = 0;
    const allAffectedGlAccountIds = new Set<string>();

    // Process matched transactions
    for (const [txId, match] of matchMap) {
      const transaction = unreconciledTransactions.find((t) => t.id === txId);
      if (!transaction) continue;

      // Write-time guard (§8): the match-time candidate may have gone stale —
      // if a pending human decision appeared, skip ALL writes (classification,
      // reconciliation flags, journal entry, links) for this transaction.
      if (!(await revalidateAutoMatchCandidate(tx, txId, companyId))) continue;

      // Verify that the transaction date is in an active fiscal period
       
      await assertActiveFiscalPeriod(companyId, transaction.date, tx as any);

      const updateData: Record<string, unknown> = {
        glAccountId: match.glAccountId,
        isReconciled: true,
        reconciledAt: new Date(),
      };

      if (match.ruleId) {
        updateData.matchedRuleId = match.ruleId;
      }
      if (match.journalEntryId) {
        updateData.journalEntryId = match.journalEntryId;
      }
      if (periodId) {
        updateData.reconciliationPeriodId = periodId;
      }

      await tx.bankTransaction.update({
        where: { id: txId },
        data: updateData,
      });

      // Create journal entry only for rule-matched, not amount-matched (those already have entries).
      // Contract 1:1 — BankTransaction.journalEntryId is @unique: never create a
      // second journal entry for a transaction that already has one. When an
      // existing entry is present, creation is skipped and the link is preserved.
      if (createJournalEntries && match.ruleId && !transaction.journalEntryId) {
        const amount = Math.abs(transaction.amount);
        const debitAccountId = Number(transaction.amount) > 0 ? bankAccount.glAccountId : match.glAccountId;
        const creditAccountId = Number(transaction.amount) > 0 ? match.glAccountId : bankAccount.glAccountId;

        const description = `Auto-reconcile: ${transaction.description} (Rule: ${match.ruleName})`;

        const entry = await tx.journalEntry.create({
          data: {
            companyId,
            date: transaction.date,
            description,
            status: 'posted',
            lines: {
              create: [
                { glAccountId: debitAccountId, description, debit: amount, credit: 0 },
                { glAccountId: creditAccountId, description, debit: 0, credit: amount },
              ],
            },
          },
        });

        // JH2 writer: this route creates POSTED entries directly (in its own
        // tx) — append in the same transaction (writer matrix JH2.7A).
        await appendEntryToJournalChain(tx as any, { companyId, entryId: entry.id });

        // Link the transaction to the created journal entry (contract 1:1).
        await tx.bankTransaction.update({
          where: { id: txId },
          data: { journalEntryId: entry.id },
        });

        allAffectedGlAccountIds.add(debitAccountId);
        allAffectedGlAccountIds.add(creditAccountId);
        journalEntriesCreated++;
      }
    }

    // Recalculate GL balances once per unique account after the loop.
    for (const glAccountId of allAffectedGlAccountIds) {
      await JournalEntryService.recalculateBalance(tx as any, glAccountId);
    }

    // Update period transaction count
    if (periodId) {
      const periodTxCount = await tx.bankTransaction.count({
        where: { reconciliationPeriodId: periodId },
      });
      await tx.reconciliationPeriod.update({
        where: { id: periodId, companyId },
        data: { transactionCount: periodTxCount },
      });
    }

    const totalMatched = matchedTxIds.size;

    await createAuditLogWithRetry({
      companyId,
      userId,
      action: 'auto_reconcile',
      entity: 'BankTransaction',
      details: JSON.stringify({
        bankAccountId,
        matchedByRule,
        matchedByAmount,
        totalMatched,
        journalEntriesCreated,
        periodId,
      }),
    }, tx as any);

    return {
      matched: totalMatched,
      matchedByRule,
      matchedByAmount,
      journalEntriesCreated,
      unresolvedRuleMatches,
      conflicts,
      total: unreconciledTransactions.length,
    };
  });

  if ('isValidationError' in result && result.isValidationError) {
    return NextResponse.json({ error: result.message }, { status: 400 });
  }

  if ('message' in result) {
    return NextResponse.json({
      success: true,
      matched: 0,
      matchedByRule: 0,
      matchedByAmount: 0,
      journalEntriesCreated: 0,
      unresolvedRuleMatches: 0,
      message: result.message,
    });
  }

  return NextResponse.json({
    success: true,
    matched: result.matched,
    total: result.total,
    matchedByRule: result.matchedByRule,
    matchedByAmount: result.matchedByAmount,
    journalEntriesCreated: result.journalEntriesCreated,
    unresolvedRuleMatches: result.unresolvedRuleMatches,
    ...('conflicts' in result && result.conflicts.length > 0
      ? { conflicts: result.conflicts }
      : {}),
  });
});

