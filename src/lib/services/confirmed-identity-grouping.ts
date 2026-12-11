import { clusterCandidates, type EntityCandidate } from './entity-detector';
import { movementEvidence, mergeMovementGroups, type EntityMovementGroup, type GroupableMovement } from './entity-movement-groups';

/** Resolve each extracted movement before the detector's lossy name key groups it. */
export function clusterWithConfirmedIdentities(
  transactions: GroupableMovement[],
  config: Parameters<typeof clusterCandidates>[1],
  identities: ConfirmedIdentityRecord[],
  clusterExtras?: { includeMatchedTransactionIds?: boolean },
): IdentityGroupedCandidate[] {
  const options = { mode: 'exact' as const, extraNumberStrip: true, smartFrequency: true };
  const confirmed: IdentityGroupedCandidate[] = [];
  const unresolved: Parameters<typeof clusterCandidates>[0] = [];
  for (const transaction of transactions) {
    const extracted = clusterCandidates([transaction], config, { ...options, minOccurrences: 1 });
    const known = groupConfirmedIdentities(extracted, identities, Number.POSITIVE_INFINITY)
      .filter(candidate => candidate.identityStatus === 'KNOWN');
    if (known.length) confirmed.push(...known.map(candidate => {
      const evidence = movementEvidence(candidate.resolvedEntityId!, transaction);
      evidence.complete = evidence.complete && candidate.occurrences === 1 && known.length === 1;
      return { ...candidate, movementGroups: [evidence] };
    }));

    else unresolved.push(transaction);
  }
  // Preserve the detector's historical behavior only for unresolved movements;
  // never attach confirmed identity to their already-normalized clusters.
  const legacy = clusterCandidates(unresolved, config, {
    ...options,
    ...(clusterExtras?.includeMatchedTransactionIds ? { includeMatchedTransactionIds: true } : {}),
  });
  return [...groupConfirmedIdentities(confirmed, identities, 1),
    ...legacy.filter(candidate => candidate.occurrences >= config.validation.minOccurrences)];
}

export interface ConfirmedIdentityRecord {
  id: string;
  canonicalName: string;
  aliases: string[];
  source: string;
  mergedIntoId?: string | null;
}
export type IdentityGroupedCandidate = EntityCandidate & {
  resolvedEntityId?: string;
  identityStatus?: 'KNOWN';
  movementGroups?: EntityMovementGroup[];
};

// Same exact whitespace/case comparison as entity resolution. No fuzzy match,
// punctuation removal or name similarity can establish identity here.
const exactKey = (name: string) => name.trim().replace(/\s+/g, ' ').toUpperCase();

/** Read-only projection of confirmed identities; never creates aliases or roles. */
export function groupConfirmedIdentities(
  candidates: IdentityGroupedCandidate[],
  identities: ConfirmedIdentityRecord[],
  minOccurrences: number,
): IdentityGroupedCandidate[] {
  const byName = new Map<string, Map<string, ConfirmedIdentityRecord>>();
  for (const identity of identities) {
    if (!identity.id || identity.mergedIntoId) continue;
    for (const name of [identity.canonicalName, ...(identity.aliases ?? [])]) {
      const key = exactKey(name);
      if (!key) continue;
      const owners = byName.get(key) ?? new Map<string, ConfirmedIdentityRecord>();
      owners.set(identity.id, identity);
      byName.set(key, owners);
    }
  }
  const result: IdentityGroupedCandidate[] = [];
  const confirmed = new Map<string, IdentityGroupedCandidate>();
  for (const candidate of candidates) {
    const owners = byName.get(exactKey(candidate.canonicalName));
    const identity = owners?.size === 1 ? owners.values().next().value : undefined;
    // Confirmation service persists company_knowledge, and manual records user.
    // AI/unknown provenance stays advisory. Ambiguity also blocks inheritance.
    if (!identity || !['user', 'company_knowledge'].includes(identity.source)) {
      if (candidate.occurrences >= minOccurrences) result.push(candidate);
      continue;
    }
    const existing = confirmed.get(identity.id);
    if (!existing) {
      const group: IdentityGroupedCandidate = {
        ...candidate, id: identity.id, resolvedEntityId: identity.id,
        identityStatus: 'KNOWN', canonicalName: identity.canonicalName,
        directionProfile: { ...candidate.directionProfile },
        sampleDescriptions: [...candidate.sampleDescriptions],
        ...(candidate.movementGroups ? { movementGroups: [...candidate.movementGroups] } : {}),
      };
      confirmed.set(identity.id, group);
      result.push(group);
      continue;
    }
    const count = existing.occurrences + candidate.occurrences;
    existing.directionProfile = {
      creditPct: (existing.directionProfile.creditPct * existing.occurrences + candidate.directionProfile.creditPct * candidate.occurrences) / count,
      debitPct: (existing.directionProfile.debitPct * existing.occurrences + candidate.directionProfile.debitPct * candidate.occurrences) / count,
    };
    existing.occurrences = count;
    // Do not silently invent a complete amount when one input omitted it.
    existing.totalAmount = existing.totalAmount !== undefined && candidate.totalAmount !== undefined
      ? existing.totalAmount + candidate.totalAmount : undefined;
    existing.sampleDescriptions = [...new Set([...existing.sampleDescriptions, ...candidate.sampleDescriptions])];
    if (existing.movementGroups || candidate.movementGroups) {
      existing.movementGroups ??= [];
      existing.movementGroups.push(...(candidate.movementGroups ?? []));
    }
  }
  for (const candidate of result) if (candidate.movementGroups) candidate.movementGroups = mergeMovementGroups(candidate.movementGroups);
  return result;
}
