import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { loadConfig } from '@/lib/services/entity-detector';
import { clusterWithConfirmedIdentities, type ConfirmedIdentityRecord } from '@/lib/services/confirmed-identity-grouping';
import { logger } from '@/lib/logger';
import { toNum } from '@/lib/utils/decimal';
import { toCents } from '@/lib/money';
import { eligibleForClassificationWhere } from '@/lib/services/transaction-invariants';

function normalizeForComparison(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

// ─── GET /api/learning/smart-classify ─────────────────────────────────
// Dedicated endpoint that uses clusterByBehavior() for the wizard flow.
// Does NOT replace classify-entity — this is additive for the wizard only.
export const GET = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireModuleEntitlement('banking');

  try {
    // Fetch unclassified, unreconciled bank transactions for this company
    const transactions = await db.bankTransaction.findMany({
      where: eligibleForClassificationWhere({
        statement: {
          bankAccount: { companyId },
        },
      }),
      select: {
        id: true,
        statement: { select: { bankAccountId: true } },
        description: true,
        amount: true,
        date: true,
      },
    });

    // Convert Prisma models to the raw format expected by clusterByBehavior
    const rawTransactions = transactions.map((t) => ({
      id: t.id,
      bankAccountId: t.statement?.bankAccountId,
      amountCents: toCents(t.amount),
      description: t.description,
      amount: toNum(t.amount),
      date: t.date.toISOString(),
    }));

    const config = loadConfig();
    let identities: ConfirmedIdentityRecord[] = [];

    // Relationship context is advisory, never evidence that movements are resolved.
    // Keep the existing exact normalized-name lookup; do not infer confirmed identity.
    const relationships = new Map<string, { role: string; source: string }>();
    try {
      const entityContexts = await db.entityContext.findMany({
        where: { companyId },
        select: { pattern: true, role: true, source: true },
      });
      for (const ctx of entityContexts) {
        relationships.set(normalizeForComparison(ctx.pattern), { role: ctx.role, source: ctx.source });
      }
    } catch (error) {
      logger.warn('SMART_CLASSIFY_CONTEXT_ERROR', { error: String(error) });
    }

    try {
      const knowledgeEntries = await db.companyKnowledge.findMany({
        where: { companyId, status: 'active' },
        select: { id: true, canonicalName: true, aliases: true, relationship: true, source: true, mergedIntoId: true },
      });
      identities = knowledgeEntries;
      for (const entry of knowledgeEntries) {
        if (!entry.relationship) continue;
        for (const name of [entry.canonicalName, ...(entry.aliases ?? [])]) {
          const key = normalizeForComparison(name);
          if (!relationships.has(key)) {
            relationships.set(key, { role: entry.relationship, source: entry.source });
          }
        }
      }
    } catch {
      // CompanyKnowledge may not exist. Missing context must not hide pending work.
    }

    const candidates = clusterWithConfirmedIdentities(rawTransactions, config, identities);
    return NextResponse.json({ data: candidates.map((candidate) => {
      const existingRelationship = relationships.get(normalizeForComparison(candidate.canonicalName));
      return existingRelationship ? { ...candidate, existingRelationship } : candidate;
    }) });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Internal server error';
    logger.error('SMART_CLASSIFY_ERROR', { error: msg });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
