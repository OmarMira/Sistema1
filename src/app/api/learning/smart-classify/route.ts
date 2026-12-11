import { NextRequest, NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyContext } from '@/lib/context-storage';
import { loadConfig } from '@/lib/services/entity-detector';
import { clusterWithConfirmedIdentities, type ConfirmedIdentityRecord } from '@/lib/services/confirmed-identity-grouping';
import {
  readIdentityMeaningEnvelopes,
  readEntityBehaviorMeanings,
  combineBehaviorMeaningResolutions,
  type IdentityMeaningEnvelope,
} from '@/lib/services/entity-classifier';
import type { BehaviorMeaningResolution } from '@/memory/classification-knowledge';
import { logger } from '@/lib/logger';
import { toNum } from '@/lib/utils/decimal';
import { toCents } from '@/lib/money';
import { eligibleForClassificationWhere } from '@/lib/services/transaction-invariants';
import {
  proposeMovementGroupPatterns,
  type MovementGroupPatternInput,
} from '@/lib/services/movement-group-patterns';

function normalizeForComparison(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

// ─── GET /api/learning/smart-classify ─────────────────────────────────
// Dedicated endpoint that uses clusterByBehavior() for the wizard flow.
// Does NOT replace classify-entity — this is additive for the wizard only.
export const GET = apiHandler(async (request: NextRequest, context: RouteContext) => {
  const { userId, companyId } = requireCompanyContext();
  await requireModuleEntitlement('banking');

  // Optional meaning scope for the advisory envelope (see BR-04).
  const searchParams = new URL(request.url).searchParams;
  const rawDirection = searchParams.get('direction');
  if (rawDirection !== null && rawDirection !== 'debit' && rawDirection !== 'credit') {
    return NextResponse.json({ error: 'Invalid direction' }, { status: 400 });
  }
  const rawCandidateId = searchParams.get('candidateId')?.trim() || null;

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
        statement: { select: { bankAccountId: true, bankAccount: { select: { currency: true } } } },
        description: true,
        reference: true,
        amount: true,
        date: true,
      },
    });

    const currencyByBankAccount = new Map<string, string>();
    for (const t of transactions) {
      const bankAccountId = t.statement?.bankAccountId;
      const currency = t.statement?.bankAccount?.currency;
      if (
        bankAccountId &&
        typeof currency === 'string' &&
        currency.trim().length > 0 &&
        !currencyByBankAccount.has(bankAccountId)
      ) {
        currencyByBankAccount.set(bankAccountId, currency.trim());
      }
    }

    const txMetaById = new Map(
      transactions.map((t) => [
        t.id,
        {
          reference: typeof t.reference === 'string' && t.reference.trim().length > 0 ? t.reference.trim() : null,
          amount: toNum(t.amount),
        },
      ]),
    );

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

    if (rawCandidateId) {
      const detailedCandidates = clusterWithConfirmedIdentities(rawTransactions, config, identities, {
        includeMatchedTransactionIds: true,
      });
      const target = detailedCandidates.find((c) => c.id === rawCandidateId);
      if (!target) {
        return NextResponse.json({ error: 'Candidate not found' }, { status: 404 });
      }
      const txById = new Map(transactions.map((t) => [t.id, t]));
      const orderedIds: string[] = [];
      const seenIds = new Set<string>();
      if (Array.isArray(target.movementGroups) && target.movementGroups.length > 0) {
        for (const group of target.movementGroups) {
          for (const member of group.members ?? []) {
            if (member.transactionId && !seenIds.has(member.transactionId)) {
              seenIds.add(member.transactionId);
              orderedIds.push(member.transactionId);
            }
          }
        }
      } else if (Array.isArray(target.matchedTransactionIds)) {
        for (const id of target.matchedTransactionIds) {
          if (id && !seenIds.has(id)) {
            seenIds.add(id);
            orderedIds.push(id);
          }
        }
      }

      const operations = orderedIds
        .map((id) => txById.get(id))
        .filter((tx): tx is (typeof transactions)[number] => Boolean(tx))
        .map((tx) => {
          const amountCents = toCents(tx.amount);
          const isoDate =
            tx.date instanceof Date && Number.isFinite(tx.date.getTime())
              ? tx.date.toISOString()
              : null;
          return {
            transactionId: tx.id,
            date: isoDate,
            description: tx.description,
            amountCents,
            direction: amountCents > 0 ? ('credit' as const) : amountCents < 0 ? ('debit' as const) : ('zero' as const),
            bankAccountId: tx.statement?.bankAccountId ?? null,
            reference:
              typeof tx.reference === 'string' && tx.reference.trim().length > 0
                ? tx.reference.trim()
                : null,
            currency:
              typeof tx.statement?.bankAccount?.currency === 'string' &&
              tx.statement.bankAccount.currency.trim().length > 0
                ? tx.statement.bankAccount.currency.trim()
                : null,
          };
        })
        .sort((a, b) => {
          if (a.date && b.date) {
            const cmp = a.date.localeCompare(b.date);
            return cmp !== 0 ? cmp : a.transactionId.localeCompare(b.transactionId);
          }
          if (a.date) return -1;
          if (b.date) return 1;
          return a.transactionId.localeCompare(b.transactionId);
        });

      return NextResponse.json({
        candidateId: target.id,
        totalCount: target.occurrences,
        operations,
      });
    }

    const candidates = clusterWithConfirmedIdentities(rawTransactions, config, identities);

    // BR-04 read-only envelope: which candidates have a confirmed identity and,
    // when they do, whether their accounting meaning is pending, confirmed or
    // contradictory. This is advisory reporting only — it never confirms an
    // identity, never remembers a treatment and never creates a rule.
    let envelopes: IdentityMeaningEnvelope[] = [];
    try {
      envelopes = await readIdentityMeaningEnvelopes(
        companyId,
        candidates.map((candidate) => ({
          entityId: candidate.resolvedEntityId ?? null,
          ...(rawDirection ? { direction: rawDirection } : {}),
        })),
      );
    } catch (error) {
      // A reporting failure must not hide the pending work of the list.
      logger.warn('SMART_CLASSIFY_ENVELOPE_ERROR', { error: String(error) });
    }

    // BR-04 Phase 3A/3C: read multi-behavior meanings using ONLY real observable evidence per movement group.
    const behaviorSubjects: Array<{
      candidateIndex: number;
      groupId: string;
      subject: Parameters<typeof readEntityBehaviorMeanings>[1][number];
    }> = [];
    for (let cIdx = 0; cIdx < candidates.length; cIdx++) {
      const candidate = candidates[cIdx]!;
      if (!candidate.resolvedEntityId || !Array.isArray(candidate.movementGroups)) continue;
      for (const group of candidate.movementGroups) {
        const direction = group.direction === 'debit' || group.direction === 'credit' ? group.direction : null;
        if (!direction) continue;
        if (rawDirection && direction !== rawDirection) continue;

        const memberMeta = (group.members ?? [])
          .map((m) => (m.transactionId ? txMetaById.get(m.transactionId) : undefined))
          .filter((v): v is { reference: string | null; amount: number } => Boolean(v));
        const refs = [...new Set(memberMeta.map((m) => m.reference))];
        const amounts = [...new Set(memberMeta.map((m) => m.amount))];

        behaviorSubjects.push({
          candidateIndex: cIdx,
          groupId: group.id,
          subject: {
            entityId: candidate.resolvedEntityId,
            direction,
            bankAccountId: group.bankAccountId,
            description: group.description,
            reference: refs.length === 1 ? refs[0] : null,
            amount: amounts.length === 1 ? amounts[0] : null,
          },
        });
      }
    }

    const behaviorByCandidate = new Map<number, BehaviorMeaningResolution>();
    const behaviorByGroupByCandidate = new Map<number, Record<string, BehaviorMeaningResolution>>();
    try {
      const resolvedGroups = await readEntityBehaviorMeanings(
        companyId,
        behaviorSubjects.map((b) => b.subject),
      );
      const perCandidate = new Map<number, BehaviorMeaningResolution[]>();
      for (let i = 0; i < behaviorSubjects.length; i++) {
        const { candidateIndex: cIdx, groupId } = behaviorSubjects[i]!;
        const resolved = resolvedGroups[i]!;
        const list = perCandidate.get(cIdx) ?? [];
        list.push(resolved);
        perCandidate.set(cIdx, list);

        const groupMap = behaviorByGroupByCandidate.get(cIdx) ?? {};
        groupMap[groupId] = resolved;
        behaviorByGroupByCandidate.set(cIdx, groupMap);
      }
      for (const [cIdx, list] of perCandidate.entries()) {
        behaviorByCandidate.set(cIdx, combineBehaviorMeaningResolutions(list));
      }
    } catch (error) {
      logger.warn('SMART_CLASSIFY_BEHAVIOR_MEANING_ERROR', { error: String(error) });
    }

    return NextResponse.json({ data: candidates.map((candidate, index) => {
      const existingRelationship = relationships.get(normalizeForComparison(candidate.canonicalName));
      const identityMeaning = envelopes[index];
      const behaviorMeaning: BehaviorMeaningResolution =
        behaviorByCandidate.get(index) ?? { status: 'NOT_FOUND' };
      const groupMap: Record<string, BehaviorMeaningResolution> = {
        ...(behaviorByGroupByCandidate.get(index) ?? {}),
      };
      if (Array.isArray(candidate.movementGroups)) {
        for (const group of candidate.movementGroups) {
          if (!groupMap[group.id]) {
            groupMap[group.id] = { status: 'NOT_FOUND' };
          }
        }
      }
      const movementPatterns =
        candidate.identityStatus === 'KNOWN' &&
        candidate.resolvedEntityId &&
        Array.isArray(candidate.movementGroups) &&
        candidate.movementGroups.length > 0
          ? proposeMovementGroupPatterns(
              candidate.movementGroups.map((group): MovementGroupPatternInput => {
                const resolved = groupMap[group.id];
                return {
                  group,
                  entityId: candidate.resolvedEntityId ?? null,
                  currency: group.bankAccountId
                    ? (currencyByBankAccount.get(group.bankAccountId) ?? null)
                    : null,
                  confirmedMeaning:
                    resolved?.status === 'FOUND_CONFIRMED'
                      ? {
                          itemId: resolved.meaning.itemId,
                          intent: resolved.meaning.intent,
                          glAccountId: resolved.meaning.glAccountId,
                        }
                      : null,
                };
              }),
            )
          : undefined;

      return {
        ...candidate,
        ...(existingRelationship ? { existingRelationship } : {}),
        ...(identityMeaning ? { identityMeaning } : {}),
        behaviorMeaning,
        behaviorMeaningByGroupId: groupMap,
        ...(movementPatterns ? { movementPatterns } : {}),
      };
    }) });
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'Internal server error';
    logger.error('SMART_CLASSIFY_ERROR', { error: msg });
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
});
