import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';

export interface MovementGroupPatternInput {
  readonly group: EntityMovementGroup;
  readonly entityId?: string | null;
  readonly currency?: string | null;
  readonly confirmedMeaning?: {
    readonly itemId: string;
    readonly intent: string;
    readonly glAccountId: string;
  } | null;
}

export type PatternCadence = 'monthly' | 'biweekly' | 'weekly' | 'irregular' | 'single' | 'unknown';

export type UnmatchedGroupReason =
  | 'missing_boundary_metadata'
  | 'unsupported_direction'
  | 'ambiguous_description'
  | 'isolated_group'
  | 'insufficient_evidence'
  | 'atypical_amount';

export interface ProposedPatternEvidence {
  readonly sharedBoundary: {
    readonly entityId: string;
    readonly bankAccountId: string;
    readonly direction: 'debit' | 'credit';
    readonly currency: string;
  };
  readonly structuralTemplate: string;
  readonly strippedReferenceTokens: readonly string[];
  readonly totalOccurrences: number;
  readonly cadence: PatternCadence;
  readonly medianIntervalDays: number | null;
  readonly dateRange: { readonly first: string; readonly last: string } | null;
  readonly amountRangeCents: {
    readonly min: number;
    readonly max: number;
    readonly uniform: boolean;
    readonly similar: boolean;
  } | null;
  readonly reasons: readonly string[];
}

export interface ProposedMovementPattern {
  readonly patternId: string;
  readonly groupIds: readonly string[];
  readonly confirmsMeaning: false;
  readonly propagatesConfirmedKnowledge: false;
  readonly confirmedGroupIds: readonly string[];
  readonly unconfirmedGroupIds: readonly string[];
  readonly evidence: ProposedPatternEvidence;
}

export interface UnmatchedMovementGroup {
  readonly groupId: string;
  readonly reason: UnmatchedGroupReason;
  readonly hasConfirmedMeaning: boolean;
  readonly detail: string;
}

export interface MovementGroupPatternProposalResult {
  readonly patterns: readonly ProposedMovementPattern[];
  readonly unmatchedGroups: readonly UnmatchedMovementGroup[];
}

// Unambiguous bank-rail transaction markers (never unlabeled numbers, dates, or entity names).
const BANK_RAIL_REF_PREFIX =
  /\b(?:CONF|CONFIRM|CONFIRMATION|CONFIRMATION\s+NO|TRACE|TXN|TRX|AUTH|SEQ|BATCH|WEB\s+ID|PPD\s+ID|CCD\s+ID|BANK\s+REF)\s*(?:#|:|-|\/|\s)\s*[A-Z0-9][A-Z0-9-]{2,}\b/gi;

// Delimited REF#... / REF:... markers only when NOT qualifying a contract/object/unit reference.
const DELIMITED_REF_PREFIX = /\bREF\s*(?:#|:)\s*[A-Z0-9][A-Z0-9-]{2,}\b/gi;

const OBJECT_QUALIFIER_WORDS = new Set([
  'CONTRATO',
  'CONTRACT',
  'CTR',
  'UNIDAD',
  'UNIT',
  'POLIZA',
  'POLICY',
  'POL',
  'PRESTAMO',
  'LOAN',
  'FACTURA',
  'INVOICE',
  'INV',
  'CUENTA',
  'ACCOUNT',
  'ACCT',
  'LEASE',
  'LOTE',
  'LOT',
  'LOCAL',
  'OFICINA',
  'DEPTO',
  'APT',
  'SUITE',
  'STE',
  'PLAN',
  'PROP',
  'PROPERTY',
]);

// Generic single/two-word banking verbs/nouns that alone are ambiguous without context.
const GENERIC_AMBIGUOUS_WORDS = new Set([
  'PAYMENT',
  'TRANSFER',
  'DEBIT',
  'CREDIT',
  'DEPOSIT',
  'WITHDRAWAL',
  'CHARGE',
  'ACH',
  'WIRE',
  'POS',
  'CARD',
  'ZELLE',
  'CHECK',
  'PAGO',
  'TRANSFERENCIA',
  'DEBITO',
  'CREDITO',
  'DEPOSITO',
  'CARGO',
  'RETIRO',
  'MOVIMIENTO',
]);

const BANK_REF_PLACEHOLDER = '<BANK_REF>';

function normalizeCurrency(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(trimmed) ? trimmed : null;
}

function normalizeNonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

interface TemplateExtraction {
  readonly template: string;
  readonly strippedTokens: readonly string[];
  readonly lexicalTokens: readonly string[];
  readonly isAmbiguous: boolean;
}

/**
 * Extracts a strict structural template from a bank description.
 * Only replaces tokens carrying an explicit bank-reference marker;
 * preserves all unlabeled numbers (short or long), dates, and lexical words.
 */
function extractStructuralTemplate(description: string): TemplateExtraction {
  const normalizedSpace = description.trim().replace(/\s+/g, ' ').toUpperCase();
  if (!normalizedSpace) {
    return { template: '', strippedTokens: [], lexicalTokens: [], isAmbiguous: true };
  }

  const strippedTokens: string[] = [];

  const afterRailMarkers = normalizedSpace.replace(BANK_RAIL_REF_PREFIX, (match) => {
    strippedTokens.push(match.trim());
    return BANK_REF_PLACEHOLDER;
  });

  const afterMarkers = afterRailMarkers.replace(DELIMITED_REF_PREFIX, (match, offset: number, full: string) => {
    const before = full.slice(0, offset).trimEnd();
    const prevWord = before.split(/\s+/).pop()?.replace(/[^A-Z]/g, '') ?? '';
    if (prevWord && OBJECT_QUALIFIER_WORDS.has(prevWord)) {
      return match;
    }
    strippedTokens.push(match.trim());
    return BANK_REF_PLACEHOLDER;
  });

  const rawTokens = afterMarkers.split(' ').filter(Boolean);

  // Collapse adjacent placeholders only.
  const collapsed: string[] = [];
  for (const token of rawTokens) {
    if (token === BANK_REF_PLACEHOLDER && collapsed[collapsed.length - 1] === BANK_REF_PLACEHOLDER) {
      continue;
    }
    collapsed.push(token);
  }

  const lexicalTokens = collapsed.filter((t) => t !== BANK_REF_PLACEHOLDER && /[A-Z0-9]/.test(t));
  const nonGenericLexical = lexicalTokens.filter(
    (t) => !GENERIC_AMBIGUOUS_WORDS.has(t.replace(/[^A-Z]/g, '')),
  );

  // Descriptions with fewer than 2 non-placeholder tokens, or composed solely of
  // generic banking words (e.g. "ACH PAYMENT", "TRANSFER"), are ambiguous.
  const isAmbiguous = lexicalTokens.length < 2 || nonGenericLexical.length === 0;

  return {
    template: collapsed.join(' '),
    strippedTokens,
    lexicalTokens,
    isAmbiguous,
  };
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function parseIsoDayMs(dateStr: string): number | null {
  if (typeof dateStr !== 'string') return null;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isFinite(ms) ? ms : null;
}

function analyzeDates(groups: readonly EntityMovementGroup[]): {
  cadence: PatternCadence;
  medianIntervalDays: number | null;
  dateRange: { first: string; last: string } | null;
} {
  const timestamps: number[] = [];
  for (const group of groups) {
    for (const member of group.members) {
      const ms = parseIsoDayMs(member.date);
      if (ms !== null) timestamps.push(ms);
    }
  }
  if (timestamps.length === 0) {
    return { cadence: 'unknown', medianIntervalDays: null, dateRange: null };
  }
  timestamps.sort((a, b) => a - b);
  const dateRange = {
    first: new Date(timestamps[0]!).toISOString().slice(0, 10),
    last: new Date(timestamps[timestamps.length - 1]!).toISOString().slice(0, 10),
  };
  if (timestamps.length === 1) {
    return { cadence: 'single', medianIntervalDays: null, dateRange };
  }

  const intervals: number[] = [];
  for (let i = 1; i < timestamps.length; i++) {
    const diffDays = Math.round((timestamps[i]! - timestamps[i - 1]!) / 86_400_000);
    if (diffDays > 0) intervals.push(diffDays);
  }
  if (intervals.length < 2) {
    return {
      cadence: 'irregular',
      medianIntervalDays: intervals.length === 1 ? intervals[0]! : 0,
      dateRange,
    };
  }

  const sortedIntervals = [...intervals].sort((a, b) => a - b);
  const med = median(sortedIntervals);
  if (med === null) return { cadence: 'irregular', medianIntervalDays: null, dateRange };

  const inRange = (min: number, max: number) =>
    intervals.filter((d) => d >= min && d <= max).length / intervals.length;

  if (med >= 26 && med <= 35 && inRange(24, 38) >= 0.7) {
    return { cadence: 'monthly', medianIntervalDays: Math.round(med), dateRange };
  }
  if (med >= 12 && med <= 16 && inRange(11, 18) >= 0.7) {
    return { cadence: 'biweekly', medianIntervalDays: Math.round(med), dateRange };
  }
  if (med >= 6 && med <= 8 && inRange(5, 9) >= 0.7) {
    return { cadence: 'weekly', medianIntervalDays: Math.round(med), dateRange };
  }
  return { cadence: 'irregular', medianIntervalDays: Math.round(med), dateRange };
}

function analyzeAmounts(groups: readonly EntityMovementGroup[]): ProposedPatternEvidence['amountRangeCents'] {
  const absAmounts: number[] = [];
  for (const group of groups) {
    for (const member of group.members) {
      if (typeof member.amountCents === 'number' && Number.isSafeInteger(member.amountCents)) {
        absAmounts.push(Math.abs(member.amountCents));
      }
    }
  }
  if (absAmounts.length === 0) return null;
  absAmounts.sort((a, b) => a - b);
  const min = absAmounts[0]!;
  const max = absAmounts[absAmounts.length - 1]!;
  const uniform = absAmounts.length >= 2 && min === max;
  const med = median(absAmounts) ?? 0;
  const similar =
    absAmounts.length >= 2 &&
    med > 0 &&
    absAmounts.every((v) => Math.abs(v - med) / med <= 0.1);

  return { min, max, uniform, similar };
}

function representativeAmountCents(group: EntityMovementGroup): number | null {
  const absAmounts: number[] = [];
  for (const member of group.members) {
    if (typeof member.amountCents !== 'number' || !Number.isSafeInteger(member.amountCents)) {
      return null;
    }
    absAmounts.push(Math.abs(member.amountCents));
  }
  if (absAmounts.length === 0) return null;
  absAmounts.sort((a, b) => a - b);
  const med = median(absAmounts);
  if (med === null || med <= 0) return null;
  // Require the group's own members to be amount-coherent before using it in an amount subset.
  if (!absAmounts.every((v) => Math.abs(v - med) / med <= 0.1)) return null;
  return med;
}

function partitionBySimilarAmount<T extends { readonly input: MovementGroupPatternInput }>(
  entries: readonly T[],
): T[][] {
  const sortable: Array<{ entry: T; amount: number }> = [];
  for (const entry of entries) {
    const amount = representativeAmountCents(entry.input.group);
    if (amount !== null) sortable.push({ entry, amount });
  }
  sortable.sort((a, b) => a.amount - b.amount);

  const clusters: Array<Array<{ entry: T; amount: number }>> = [];
  for (const item of sortable) {
    const current = clusters[clusters.length - 1];
    if (!current) {
      clusters.push([item]);
      continue;
    }
    const candidateAmounts = [...current.map((c) => c.amount), item.amount];
    const med = median(candidateAmounts) ?? 0;
    const staysCoherent = med > 0 && candidateAmounts.every((v) => Math.abs(v - med) / med <= 0.1);
    if (staysCoherent) {
      current.push(item);
    } else {
      clusters.push([item]);
    }
  }

  return clusters.map((cluster) => cluster.map((c) => c.entry));
}

/**
 * Pure, read-only function that proposes relationships between existing
 * `movementGroups` without mutating inputs, confirming meanings, or
 * propagating already-confirmed knowledge across groups.
 *
 * Fail-closed boundaries:
 * - Only compares groups with verified identical (entityId, bankAccountId, direction, currency).
 * - Never groups by amount or frequency alone.
 * - Never deletes numbers or dates indiscriminately (preserves contract/unit/object IDs).
 * - Never uses an ambiguous movement as a bridge between patterns.
 */
export function proposeMovementGroupPatterns(
  inputs: readonly MovementGroupPatternInput[],
): MovementGroupPatternProposalResult {
  const unmatchedGroups: UnmatchedMovementGroup[] = [];

  interface EligibleEntry {
    readonly input: MovementGroupPatternInput;
    readonly entityId: string;
    readonly bankAccountId: string;
    readonly direction: 'debit' | 'credit';
    readonly currency: string;
    readonly extraction: TemplateExtraction;
  }

  const buckets = new Map<string, EligibleEntry[]>();

  for (const item of inputs) {
    const group = item.group;
    const hasConfirmedMeaning = Boolean(item.confirmedMeaning);
    const entityId = normalizeNonEmpty(item.entityId);
    const bankAccountId = normalizeNonEmpty(group.bankAccountId);
    const currency = normalizeCurrency(item.currency);

    if (!entityId || !bankAccountId || !currency) {
      unmatchedGroups.push({
        groupId: group.id,
        reason: 'missing_boundary_metadata',
        hasConfirmedMeaning,
        detail: 'Cannot verify entityId, bankAccountId, and currency boundary; kept separate.',
      });
      continue;
    }

    if (group.direction !== 'debit' && group.direction !== 'credit') {
      unmatchedGroups.push({
        groupId: group.id,
        reason: 'unsupported_direction',
        hasConfirmedMeaning,
        detail: `Direction "${group.direction}" cannot be safely grouped; kept separate.`,
      });
      continue;
    }

    const extraction = extractStructuralTemplate(group.description);
    if (extraction.isAmbiguous) {
      unmatchedGroups.push({
        groupId: group.id,
        reason: 'ambiguous_description',
        hasConfirmedMeaning,
        detail: 'Description is too generic or ambiguous; kept visible and separate so it cannot bridge patterns.',
      });
      continue;
    }

    // Exact equivalence partition: no transitive chaining, no fuzzy bridging.
    const bucketKey = JSON.stringify([
      entityId,
      bankAccountId,
      group.direction,
      currency,
      extraction.template,
    ]);
    const list = buckets.get(bucketKey) ?? [];
    list.push({
      input: item,
      entityId,
      bankAccountId,
      direction: group.direction,
      currency,
      extraction,
    });
    buckets.set(bucketKey, list);
  }

  const patterns: ProposedMovementPattern[] = [];

  const evaluateEntries = (subset: readonly EligibleEntry[]) => {
    const groups = subset.map((e) => e.input.group);
    const totalOccurrences = groups.reduce((sum, g) => sum + g.occurrences, 0);
    const { cadence, medianIntervalDays, dateRange } = analyzeDates(groups);
    const amountRangeCents = analyzeAmounts(groups);
    const strippedReferenceTokens = [
      ...new Set(subset.flatMap((e) => e.extraction.strippedTokens)),
    ];
    const hasPeriodicCadence = cadence === 'monthly' || cadence === 'biweekly' || cadence === 'weekly';
    const hasConsistentAmounts = Boolean(amountRangeCents && (amountRangeCents.uniform || amountRangeCents.similar));
    const sufficientEvidence =
      subset.length >= 2 &&
      ((hasPeriodicCadence && totalOccurrences >= 3) ||
        (hasConsistentAmounts && strippedReferenceTokens.length > 0));
    return {
      totalOccurrences,
      cadence,
      medianIntervalDays,
      dateRange,
      amountRangeCents,
      strippedReferenceTokens,
      hasPeriodicCadence,
      hasConsistentAmounts,
      sufficientEvidence,
    };
  };

  const buildPattern = (
    bucketKey: string,
    subset: readonly EligibleEntry[],
    metrics: ReturnType<typeof evaluateEntries>,
  ): ProposedMovementPattern => {
    const reasons: string[] = [
      `Matched verified boundary (entity, bankAccountId, ${subset[0]!.direction}, ${subset[0]!.currency}) and identical non-reference structural template "${subset[0]!.extraction.template}".`,
    ];
    if (metrics.strippedReferenceTokens.length > 0) {
      reasons.push(
        `Descriptions differ only in variable bank reference tokens (${metrics.strippedReferenceTokens.length} distinct tokens observed).`,
      );
    }
    if (metrics.hasPeriodicCadence) {
      reasons.push(
        `Observed ${metrics.cadence} cadence across ${metrics.totalOccurrences} movements (median interval ~${metrics.medianIntervalDays} days).`,
      );
    }
    if (metrics.amountRangeCents?.uniform) {
      reasons.push(`Observed uniform movement amounts (${metrics.amountRangeCents.min} cents).`);
    } else if (metrics.amountRangeCents?.similar) {
      reasons.push(
        `Observed similar movement amounts (${metrics.amountRangeCents.min}..${metrics.amountRangeCents.max} cents, within 10% of median).`,
      );
    }

    const confirmedGroupIds = subset
      .filter((e) => Boolean(e.input.confirmedMeaning))
      .map((e) => e.input.group.id);
    const unconfirmedGroupIds = subset
      .filter((e) => !e.input.confirmedMeaning)
      .map((e) => e.input.group.id);

    return {
      patternId: `pattern:${bucketKey}`,
      groupIds: subset.map((e) => e.input.group.id),
      confirmsMeaning: false,
      propagatesConfirmedKnowledge: false,
      confirmedGroupIds,
      unconfirmedGroupIds,
      evidence: {
        sharedBoundary: {
          entityId: subset[0]!.entityId,
          bankAccountId: subset[0]!.bankAccountId,
          direction: subset[0]!.direction,
          currency: subset[0]!.currency,
        },
        structuralTemplate: subset[0]!.extraction.template,
        strippedReferenceTokens: metrics.strippedReferenceTokens,
        totalOccurrences: metrics.totalOccurrences,
        cadence: metrics.cadence,
        medianIntervalDays: metrics.medianIntervalDays,
        dateRange: metrics.dateRange,
        amountRangeCents: metrics.amountRangeCents,
        reasons,
      },
    };
  };

  for (const [bucketKey, entries] of buckets.entries()) {
    if (entries.length < 2) {
      const only = entries[0]!;
      unmatchedGroups.push({
        groupId: only.input.group.id,
        reason: 'isolated_group',
        hasConfirmedMeaning: Boolean(only.input.confirmedMeaning),
        detail: 'No other group shares the same verified boundary and structural template.',
      });
      continue;
    }

    const wholeMetrics = evaluateEntries(entries);
    if (wholeMetrics.sufficientEvidence) {
      patterns.push(buildPattern(bucketKey, entries, wholeMetrics));
      continue;
    }

    // Evaluate similar-amount subsets within the same verified boundary and structural template.
    // Never force a choice when multiple plausible subsets exist or no strict majority is backed.
    const clusters = partitionBySimilarAmount(entries);
    const plausible = clusters
      .map((cluster) => ({ cluster, metrics: evaluateEntries(cluster) }))
      .filter((c) => c.metrics.sufficientEvidence);

    if (plausible.length === 1 && plausible[0]!.cluster.length > entries.length / 2) {
      const winner = plausible[0]!;
      const winnerIds = new Set(winner.cluster.map((e) => e.input.group.id));
      // Preserve original input order for the winning subset.
      const orderedWinner = entries.filter((e) => winnerIds.has(e.input.group.id));
      patterns.push(buildPattern(bucketKey, orderedWinner, evaluateEntries(orderedWinner)));

      for (const entry of entries) {
        if (!winnerIds.has(entry.input.group.id)) {
          unmatchedGroups.push({
            groupId: entry.input.group.id,
            reason: 'atypical_amount',
            hasConfirmedMeaning: Boolean(entry.input.confirmedMeaning),
            detail: 'Amount diverges from the coherent pattern within the same structural template; kept visible and separate.',
          });
        }
      }
      continue;
    }

    for (const entry of entries) {
      unmatchedGroups.push({
        groupId: entry.input.group.id,
        reason: 'insufficient_evidence',
        hasConfirmedMeaning: Boolean(entry.input.confirmedMeaning),
        detail:
          plausible.length > 1
            ? 'Multiple competing amount subsets exist within the same structural template; none forced.'
            : 'Shared structural template lacks sufficient recurrence or amount consistency to propose a relationship.',
      });
    }
  }

  return { patterns, unmatchedGroups };
}
