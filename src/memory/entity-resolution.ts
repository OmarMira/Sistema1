/**
 * Entity Resolution — Phase 1 of single-memory Knowledge Engine.
 *
 * Resolves a bank transaction description to a known entity identity
 * using CompanyKnowledge (canonical names + aliases).
 *
 * This module is READ-ONLY for identity resolution.
 * It does NOT produce GL accounts, treatments, or accounting decisions.
 * It does NOT write to any table.
 * It does NOT call AI.
 *
 * Contract:
 *   KNOWN  → exactly one entityId found (exact match on canonicalName or alias)
 *   CANDIDATE → approximate (fuzzy) match only. An approximate match yields a
 *               candidate, NEVER a confirmed identity; confirmation still
 *               happens only in confirmEntityIdentity. Carries evidence
 *               provenance (source + consultedAt).
 *   UNKNOWN → no active entity matches this description
 *   ERROR  → persistence/reader failure, or ambiguous (>1 distinct entity matches)
 */

import { db } from '@/lib/db';
import { jaroWinkler } from '@/lib/utils/string-similarity';

// ───────────────────────────────────────────────
// Types
// ───────────────────────────────────────────────

export type EntityResolution =
  | { status: 'KNOWN'; entityId: string }
  | {
      status: 'CANDIDATE';
      entityId: string;
      score: number;
      /** Provenance: where the evidence came from (CompanyKnowledge.source or null). */
      source: string | null;
      /** Provenance: when the query was evaluated (ISO 8601). */
      consultedAt: string;
    }
  | { status: 'UNKNOWN' }
  | { status: 'ERROR'; reason: string };

/** Approximate-match threshold (same jaroWinkler cut used for clustering). */
export const CANDIDATE_THRESHOLD = 0.85;

// ───────────────────────────────────────────────
// Normalization
// ───────────────────────────────────────────────

/**
 * Normalize a description for entity resolution comparison.
 *
 * Steps:
 *   1. Trim leading/trailing whitespace
 *   2. Collapse multiple whitespace characters into one
 *   3. Uppercase
 *
 * This is deterministic and tenant-agnostic.
 * The original persisted value is NEVER modified.
 */
export function normalizeForResolution(input: string): string {
  return input.trim().replace(/\s+/g, ' ').toUpperCase();
}

// ───────────────────────────────────────────────
// Entity Resolution
// ───────────────────────────────────────────────

/**
 * Resolve a bank transaction description to a known entity identity.
 *
 * Searches CompanyKnowledge records for the given companyId,
 * matching against canonicalName and aliases using exact equality
 * after normalization.
 *
 * Collects ALL matching entityIds (deduped). If the same entity
 * matches via both canonicalName and alias, it counts as one.
 *
 *   0 distinct exact    → CANDIDATE { entityId, score, source, consultedAt } when exactly
 *                          one entity is approximately close (jaroWinkler >= 0.85);
 *                          ERROR when >1 are approximately close (ambiguous, fail closed);
 *                          otherwise UNKNOWN
 *   1 distinct entity   → KNOWN { entityId }
 *   >1 distinct entities → ERROR (ambiguous)
 *
 * @param companyId - Tenant scope (mandatory)
 * @param description - Raw bank transaction description
 * @returns EntityResolution: KNOWN, UNKNOWN, or ERROR
 */
export async function resolveEntity(
  companyId: string,
  description: string,
): Promise<EntityResolution> {
  // 1. Validate inputs
  if (!companyId || typeof companyId !== 'string') {
    return { status: 'ERROR', reason: 'Invalid companyId' };
  }

  if (!description || typeof description !== 'string') {
    return { status: 'ERROR', reason: 'Invalid description' };
  }

  // 2. Normalize the incoming description
  const normalized = normalizeForResolution(description);

  // 3. Load active CompanyKnowledge records for this tenant
  let records: Array<{
    id: string;
    canonicalName: string;
    aliases: string[];
    status: string;
    source: string | null;
  }>;

  try {
    records = await db.companyKnowledge.findMany({
      where: {
        companyId,
        status: 'active',
      },
      select: {
        id: true,
        canonicalName: true,
        aliases: true,
        status: true,
        source: true,
      },
    });
  } catch (error) {
    return {
      status: 'ERROR',
      reason: error instanceof Error ? error.message : 'Database read failed',
    };
  }

  // 4. Collect ALL matching entityIds (deduped)
  const matchedEntityIds = new Set<string>();

  for (const record of records) {
    // Match against canonicalName
    if (normalizeForResolution(record.canonicalName) === normalized) {
      matchedEntityIds.add(record.id);
      continue; // no need to check aliases for this record
    }

    // Match against aliases
    for (const alias of record.aliases ?? []) {
      if (normalizeForResolution(alias) === normalized) {
        matchedEntityIds.add(record.id);
        break; // one match per record is enough
      }
    }
  }

  // 5. Evaluate result
  if (matchedEntityIds.size === 0) {
    // 5a. Approximate match → CANDIDATE, never a confirmed identity.
    //     0 or >1 distinct approximate entities → UNKNOWN (no confirmable
    //     candidate); exact-match ambiguity stays ERROR (fail closed).
    const best = new Map<string, { score: number; source: string | null }>();
    for (const record of records) {
      const candidates = [record.canonicalName, ...(record.aliases ?? [])];
      let top = 0;
      for (const alias of candidates) {
        const score = jaroWinkler(normalized, normalizeForResolution(alias));
        if (score > top) top = score;
      }
      if (top >= CANDIDATE_THRESHOLD) {
        best.set(record.id, { score: top, source: record.source ?? null });
      }
    }

    if (best.size === 0) {
      return { status: 'UNKNOWN' };
    }
    if (best.size !== 1) {
      return { status: 'UNKNOWN' };
    }
    const [[entityId, { score, source }]] = best;
    return {
      status: 'CANDIDATE',
      entityId,
      score,
      source,
      consultedAt: new Date().toISOString(),
    };
  }

  if (matchedEntityIds.size === 1) {
    const entityId = matchedEntityIds.values().next().value!;
    return { status: 'KNOWN', entityId };
  }

  // >1 distinct entity matches → ambiguous
  return {
    status: 'ERROR',
    reason: `Ambiguous entity identity: ${matchedEntityIds.size} distinct entities match "${description}"`,
  };
}
