import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';

export type ObservedCadence = 'monthly' | 'biweekly' | 'weekly' | 'irregular' | 'single' | 'unknown';

export interface MovementGroupAmountSummary {
  minCents: number | null;
  maxCents: number | null;
  totalCents: number | null;
  uniform: boolean;
  similar: boolean;
  distinctCount: number;
}

export interface MovementGroupDateSummary {
  firstDate: string | null;
  lastDate: string | null;
  validDateCount: number;
  cadence: ObservedCadence;
  medianIntervalDays: number | null;
}

export interface MovementGroupSummary {
  groupId: string;
  bankAccountId: string | null;
  direction: EntityMovementGroup['direction'];
  description: string;
  occurrences: number;
  complete: boolean;
  amounts: MovementGroupAmountSummary;
  dates: MovementGroupDateSummary;
  sampleDescriptions: string[];
  deterministicObservation: string;
  distinctionFromPeers: string | null;
}

export interface ConfirmedGroupMeaningInput {
  intent: string;
  glAccountId: string;
  glAccountLabel?: string | null;
  direction?: string | null;
}

export interface GroupInterpretation {
  groupId: string;
  source: 'confirmed_knowledge' | 'ai' | 'deterministic_only';
  /** A. What the group appears to represent */
  whatItRepresents: string;
  /** B. Verifiable movement evidence supporting the interpretation */
  evidence: string;
  /** C. Uncertainties or missing information */
  uncertainty: string;
  /** D. Concrete confirmation question only when evidence is insufficient */
  confirmationQuestion: string | null;
  /** Suggested GL account code only when backed by evidence or confirmed knowledge */
  suggestedAccountCode: string | null;
  /** Deterministic observation always anchored to real movement fields */
  deterministicSummary: string;
  /** True when AI failed/timed out/exhausted tokens — distinct from lack of evidence */
  aiUnavailable?: boolean;
}

export interface RawAiGroupInterpretation {
  groupId?: unknown;
  whatItRepresents?: unknown;
  evidence?: unknown;
  uncertainty?: unknown;
  confirmationQuestion?: unknown;
  suggestedAccountCode?: unknown;
}

function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function formatCents(cents: number, locale: 'es' | 'en'): string {
  return (Math.abs(cents) / 100).toLocaleString(locale === 'es' ? 'es-ES' : 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function parseIsoDayMs(dateStr: string): number | null {
  if (typeof dateStr !== 'string' || !dateStr.trim()) return null;
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const ms = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isFinite(ms) ? ms : null;
}

function toIsoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function detectCadence(dayTimestamps: number[]): { cadence: ObservedCadence; medianIntervalDays: number | null } {
  if (dayTimestamps.length === 0) return { cadence: 'unknown', medianIntervalDays: null };
  if (dayTimestamps.length === 1) return { cadence: 'single', medianIntervalDays: null };

  const sorted = [...dayTimestamps].sort((a, b) => a - b);
  const intervals: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const diffDays = Math.round((sorted[i]! - sorted[i - 1]!) / 86_400_000);
    if (diffDays > 0) intervals.push(diffDays);
  }
  if (intervals.length === 0) return { cadence: 'irregular', medianIntervalDays: 0 };

  const sortedIntervals = [...intervals].sort((a, b) => a - b);
  const med = median(sortedIntervals);
  if (med === null || intervals.length < 2) {
    return { cadence: 'irregular', medianIntervalDays: med };
  }

  const ratioInRange = (min: number, max: number) =>
    intervals.filter((d) => d >= min && d <= max).length / intervals.length;

  if (med >= 26 && med <= 35 && ratioInRange(24, 38) >= 0.7) {
    return { cadence: 'monthly', medianIntervalDays: Math.round(med) };
  }
  if (med >= 12 && med <= 16 && ratioInRange(11, 18) >= 0.7) {
    return { cadence: 'biweekly', medianIntervalDays: Math.round(med) };
  }
  if (med >= 6 && med <= 8 && ratioInRange(5, 9) >= 0.7) {
    return { cadence: 'weekly', medianIntervalDays: Math.round(med) };
  }
  return { cadence: 'irregular', medianIntervalDays: Math.round(med) };
}

function summarizeAmounts(group: EntityMovementGroup): MovementGroupAmountSummary {
  const validAbs = (group.members ?? [])
    .map((m) => m.amountCents)
    .filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v))
    .map((v) => Math.abs(v));

  if (validAbs.length === 0) {
    return {
      minCents: null,
      maxCents: null,
      totalCents: group.amountCents,
      uniform: false,
      similar: false,
      distinctCount: 0,
    };
  }

  const sorted = [...validAbs].sort((a, b) => a - b);
  const minCents = sorted[0]!;
  const maxCents = sorted[sorted.length - 1]!;
  const distinctCount = new Set(validAbs).size;
  const uniform = validAbs.length >= 2 && distinctCount === 1;
  const med = median(sorted) ?? 0;
  const similar =
    validAbs.length >= 2 &&
    med > 0 &&
    sorted.every((value) => Math.abs(value - med) / med <= 0.1);

  return {
    minCents,
    maxCents,
    totalCents: group.amountCents,
    uniform,
    similar,
    distinctCount,
  };
}

function summarizeDates(group: EntityMovementGroup): MovementGroupDateSummary {
  const parsed = (group.members ?? [])
    .map((m) => parseIsoDayMs(m.date))
    .filter((ms): ms is number => ms !== null)
    .sort((a, b) => a - b);

  if (parsed.length === 0) {
    return {
      firstDate: null,
      lastDate: null,
      validDateCount: 0,
      cadence: 'unknown',
      medianIntervalDays: null,
    };
  }

  const { cadence, medianIntervalDays } = detectCadence(parsed);
  return {
    firstDate: toIsoDate(parsed[0]!),
    lastDate: toIsoDate(parsed[parsed.length - 1]!),
    validDateCount: parsed.length,
    cadence,
    medianIntervalDays,
  };
}

function cadenceLabel(cadence: ObservedCadence, locale: 'es' | 'en'): string {
  if (locale === 'es') {
    switch (cadence) {
      case 'monthly': return 'aproximadamente mensuales';
      case 'biweekly': return 'aproximadamente quincenales';
      case 'weekly': return 'aproximadamente semanales';
      case 'irregular': return 'en fechas sin periodicidad regular';
      case 'single': return 'en una sola fecha registrada';
      default: return 'sin fechas suficientes para evaluar recurrencia';
    }
  }
  switch (cadence) {
    case 'monthly': return 'approximately monthly';
    case 'biweekly': return 'approximately biweekly';
    case 'weekly': return 'approximately weekly';
    case 'irregular': return 'on irregular dates';
    case 'single': return 'on a single recorded date';
    default: return 'without enough dates to assess recurrence';
  }
}

function directionLabel(direction: EntityMovementGroup['direction'], locale: 'es' | 'en'): string {
  if (locale === 'es') {
    switch (direction) {
      case 'debit': return 'salientes (débito)';
      case 'credit': return 'entrantes (crédito)';
      case 'zero': return 'de importe cero';
      default: return 'sin dirección confirmada';
    }
  }
  switch (direction) {
    case 'debit': return 'outgoing (debit)';
    case 'credit': return 'incoming (credit)';
    case 'zero': return 'zero-amount';
    default: return 'with unconfirmed direction';
  }
}

function buildDeterministicObservation(
  group: EntityMovementGroup,
  amounts: MovementGroupAmountSummary,
  dates: MovementGroupDateSummary,
  locale: 'es' | 'en',
): string {
  const count = group.occurrences;
  const dir = directionLabel(group.direction, locale);
  const cad = cadenceLabel(dates.cadence, locale);

  const datePart =
    dates.firstDate && dates.lastDate && dates.firstDate !== dates.lastDate
      ? locale === 'es'
        ? `entre ${dates.firstDate} y ${dates.lastDate}`
        : `between ${dates.firstDate} and ${dates.lastDate}`
      : dates.firstDate
        ? locale === 'es'
          ? `el ${dates.firstDate}`
          : `on ${dates.firstDate}`
        : '';

  let amountPart = '';
  if (amounts.minCents !== null && amounts.maxCents !== null) {
    if (amounts.uniform) {
      amountPart = locale === 'es'
        ? `con importe idéntico de ${formatCents(amounts.minCents, locale)}`
        : `with identical amounts of ${formatCents(amounts.minCents, locale)}`;
    } else if (amounts.similar) {
      amountPart = locale === 'es'
        ? `con importes similares entre ${formatCents(amounts.minCents, locale)} y ${formatCents(amounts.maxCents, locale)}`
        : `with similar amounts between ${formatCents(amounts.minCents, locale)} and ${formatCents(amounts.maxCents, locale)}`;
    } else if (amounts.minCents === amounts.maxCents) {
      amountPart = locale === 'es'
        ? `por ${formatCents(amounts.minCents, locale)}`
        : `for ${formatCents(amounts.minCents, locale)}`;
    } else {
      amountPart = locale === 'es'
        ? `con importes variables entre ${formatCents(amounts.minCents, locale)} y ${formatCents(amounts.maxCents, locale)}`
        : `with varying amounts between ${formatCents(amounts.minCents, locale)} and ${formatCents(amounts.maxCents, locale)}`;
    }
  }

  if (locale === 'es') {
    const noun = count === 1 ? 'movimiento' : 'movimientos';
    const pieces = [`Se observan ${count} ${noun} ${dir}`, cad, datePart, amountPart].filter(Boolean);
    return `${pieces.join(', ')} (descripción: "${group.description}").`;
  }
  const noun = count === 1 ? 'movement' : 'movements';
  const pieces = [`Observed ${count} ${dir} ${noun}`, cad, datePart, amountPart].filter(Boolean);
  return `${pieces.join(', ')} (description: "${group.description}").`;
}

/**
 * Pure deterministic summary of already-built movement groups.
 * Never invents business nature, never hardcodes entity names/amounts/dates.
 */
export function summarizeEntityMovementGroups(
  groups: EntityMovementGroup[],
  locale: 'es' | 'en',
): MovementGroupSummary[] {
  const baseSummaries = groups.map((group) => {
    const amounts = summarizeAmounts(group);
    const dates = summarizeDates(group);
    const sampleDescriptions = [...new Set(
      (group.members ?? [])
        .map((m) => m.description.trim())
        .filter(Boolean),
    )].slice(0, 3);

    return {
      groupId: group.id,
      bankAccountId: group.bankAccountId,
      direction: group.direction,
      description: group.description,
      occurrences: group.occurrences,
      complete: group.complete,
      amounts,
      dates,
      sampleDescriptions,
      deterministicObservation: buildDeterministicObservation(group, amounts, dates, locale),
      distinctionFromPeers: null as string | null,
    };
  });

  if (baseSummaries.length > 1) {
    for (const current of baseSummaries) {
      const peers = baseSummaries.filter((other) => other.groupId !== current.groupId);
      const differences: string[] = [];
      if (peers.some((p) => p.direction !== current.direction)) {
        differences.push(locale === 'es' ? 'dirección distinta' : 'different direction');
      }
      if (peers.some((p) => p.description !== current.description)) {
        differences.push(locale === 'es' ? 'descripción bancaria distinta' : 'different bank description');
      }
      if (peers.some((p) => p.dates.cadence !== current.dates.cadence)) {
        differences.push(locale === 'es' ? 'periodicidad distinta' : 'different cadence');
      }
      if (
        current.amounts.minCents !== null &&
        current.amounts.maxCents !== null &&
        peers.some(
          (p) =>
            p.amounts.minCents !== null &&
            p.amounts.maxCents !== null &&
            (p.amounts.maxCents < current.amounts.minCents! || p.amounts.minCents > current.amounts.maxCents!),
        )
      ) {
        differences.push(locale === 'es' ? 'rango de importes distinto' : 'different amount range');
      }
      if (differences.length > 0) {
        current.distinctionFromPeers =
          locale === 'es'
            ? `Se separa de otros grupos de esta entidad por: ${differences.join(', ')}.`
            : `Separated from other groups of this entity by: ${differences.join(', ')}.`;
      }
    }
  }

  return baseSummaries;
}

/**
 * Formats a compact, structured prompt block for AI interpretation per group.
 */
export function formatMovementGroupsForPrompt(
  summaries: MovementGroupSummary[],
  confirmedByGroupId: Record<string, ConfirmedGroupMeaningInput> = {},
): string {
  const payload = summaries.map((s) => {
    const confirmed = confirmedByGroupId[s.groupId];
    return {
      groupId: s.groupId,
      direction: s.direction,
      description: s.description,
      occurrences: s.occurrences,
      bankAccountId: s.bankAccountId,
      cadence: s.dates.cadence,
      dateRange: s.dates.firstDate && s.dates.lastDate ? `${s.dates.firstDate}..${s.dates.lastDate}` : null,
      medianIntervalDays: s.dates.medianIntervalDays,
      amountMinCents: s.amounts.minCents,
      amountMaxCents: s.amounts.maxCents,
      amountsUniform: s.amounts.uniform,
      amountsSimilar: s.amounts.similar,
      alreadyConfirmed: confirmed
        ? { intent: confirmed.intent, glAccountId: confirmed.glAccountId }
        : null,
    };
  });
  return JSON.stringify(payload);
}

/**
 * Builds an interpretation directly from previously confirmed company knowledge
 * for a single matching group — never extrapolated to other groups.
 */
export function buildConfirmedGroupInterpretation(
  summary: MovementGroupSummary,
  confirmed: ConfirmedGroupMeaningInput,
  locale: 'es' | 'en',
): GroupInterpretation {
  const accountText = confirmed.glAccountLabel ? ` (${confirmed.glAccountLabel})` : '';
  return {
    groupId: summary.groupId,
    source: 'confirmed_knowledge',
    whatItRepresents:
      locale === 'es'
        ? `Significado ya confirmado para este grupo: ${confirmed.intent}${accountText}.`
        : `Confirmed meaning already recorded for this group: ${confirmed.intent}${accountText}.`,
    evidence: summary.deterministicObservation,
    uncertainty:
      locale === 'es'
        ? 'No requiere volver a confirmar este grupo salvo que cambie el comportamiento observado; no se extrapola a otros grupos distintos.'
        : 'No re-confirmation needed for this group unless observed behavior changes; not extrapolated to other distinct groups.',
    confirmationQuestion: null,
    suggestedAccountCode: null,
    deterministicSummary: summary.deterministicObservation,
  };
}

/**
 * Builds deterministic-only observations for groups when AI is unavailable or
 * omitted a group. Never invents generative meaning and clearly distinguishes
 * AI unavailability from insufficient evidence.
 */
export function buildDeterministicGroupInterpretation(
  summary: MovementGroupSummary,
  locale: 'es' | 'en',
  options?: { aiUnavailable?: boolean },
): GroupInterpretation {
  const aiUnavailable = options?.aiUnavailable === true;
  const isPeriodic =
    summary.dates.cadence === 'monthly' ||
    summary.dates.cadence === 'biweekly' ||
    summary.dates.cadence === 'weekly';

  let whatItRepresents: string;
  if (aiUnavailable) {
    whatItRepresents =
      locale === 'es'
        ? 'Interpretación asistida por IA no disponible; se muestran únicamente observaciones deterministas de los movimientos.'
        : 'AI-assisted interpretation unavailable; showing deterministic observations from the movements only.';
  } else if (isPeriodic && (summary.amounts.uniform || summary.amounts.similar)) {
    whatItRepresents =
      locale === 'es'
        ? summary.direction === 'debit'
          ? 'Patrón compatible con un pago periódico recurrente, sin confirmación de su naturaleza comercial exacta.'
          : summary.direction === 'credit'
            ? 'Patrón compatible con un cobro o ingreso periódico recurrente, sin confirmación de su concepto contable exacto.'
            : 'Patrón de movimientos periódicos recurrentes.'
        : summary.direction === 'debit'
          ? 'Pattern consistent with a recurring periodic outgoing payment, without confirming its exact commercial nature.'
          : summary.direction === 'credit'
            ? 'Pattern consistent with a recurring periodic incoming receipt, without confirming its exact accounting concept.'
            : 'Pattern of recurring periodic movements.';
  } else {
    whatItRepresents =
      locale === 'es'
        ? 'Comportamiento bancario observado sin patrón suficiente para inferir un concepto contable específico.'
        : 'Observed banking behavior without enough pattern to infer a specific accounting concept.';
  }

  const evidencePieces = [summary.deterministicObservation, summary.distinctionFromPeers].filter(Boolean);
  const uncertainty = aiUnavailable
    ? locale === 'es'
      ? 'No se pudo consultar la IA para interpretar este grupo; los movimientos observados no confirman por sí solos el concepto ni la cuenta contable.'
      : 'AI could not be consulted to interpret this group; observed movements alone do not confirm the concept or GL account.'
    : locale === 'es'
      ? 'Los movimientos bancarios por sí solos no permiten confirmar la naturaleza contable exacta ni una cuenta GL definitiva.'
      : 'Bank movements alone cannot confirm the exact accounting nature or a definitive GL account.';

  const confirmationQuestion =
    locale === 'es'
      ? '¿Qué operación representa este grupo de movimientos?'
      : 'What operation does this group of movements represent?';

  return {
    groupId: summary.groupId,
    source: 'deterministic_only',
    whatItRepresents,
    evidence: evidencePieces.join(' '),
    uncertainty,
    confirmationQuestion,
    suggestedAccountCode: null,
    deterministicSummary: summary.deterministicObservation,
    ...(aiUnavailable ? { aiUnavailable: true } : {}),
  };
}

/**
 * Merges confirmed knowledge, validated AI per-group interpretations, and
 * deterministic fallback without ever overriding confirmed knowledge or
 * extrapolating across groups.
 */
export function resolveGroupInterpretations(
  summaries: MovementGroupSummary[],
  rawAiGroups: unknown,
  confirmedByGroupId: Record<string, ConfirmedGroupMeaningInput>,
  allowedAccountCodes: Set<string>,
  locale: 'es' | 'en',
): GroupInterpretation[] {
  const aiByGroupId = new Map<string, RawAiGroupInterpretation>();
  if (Array.isArray(rawAiGroups)) {
    for (const item of rawAiGroups) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const entry = item as RawAiGroupInterpretation;
      if (typeof entry.groupId === 'string' && entry.groupId.trim() && !aiByGroupId.has(entry.groupId)) {
        aiByGroupId.set(entry.groupId, entry);
      }
    }
  }

  return summaries.map((summary) => {
    const confirmed = confirmedByGroupId[summary.groupId];
    if (confirmed) {
      return buildConfirmedGroupInterpretation(summary, confirmed, locale);
    }

    const ai = aiByGroupId.get(summary.groupId);
    const what = typeof ai?.whatItRepresents === 'string' ? ai.whatItRepresents.trim() : '';
    const evidence = typeof ai?.evidence === 'string' ? ai.evidence.trim() : '';
    const uncertainty = typeof ai?.uncertainty === 'string' ? ai.uncertainty.trim() : '';
    const rawQuestion = typeof ai?.confirmationQuestion === 'string' ? ai.confirmationQuestion.trim() : '';
    const rawCode = typeof ai?.suggestedAccountCode === 'string' ? ai.suggestedAccountCode.trim() : '';

    if (!what || !evidence) {
      return buildDeterministicGroupInterpretation(summary, locale, { aiUnavailable: false });
    }

    const combinedEvidence = summary.distinctionFromPeers && !evidence.includes(summary.distinctionFromPeers)
      ? `${evidence} ${summary.distinctionFromPeers}`
      : evidence;

    return {
      groupId: summary.groupId,
      source: 'ai',
      whatItRepresents: what,
      evidence: combinedEvidence,
      uncertainty:
        uncertainty ||
        (locale === 'es'
          ? 'Requiere confirmación humana antes de recordar el significado o automatizar.'
          : 'Requires human confirmation before remembering the meaning or automating.'),
      confirmationQuestion: rawQuestion || null,
      suggestedAccountCode: rawCode && allowedAccountCodes.has(rawCode) ? rawCode : null,
      deterministicSummary: summary.deterministicObservation,
    };
  });
}

/**
 * Builds per-group views when AI failed/is unavailable: preserves confirmed
 * knowledge for confirmed groups and shows deterministic observations for the rest.
 */
export function buildFallbackGroupInterpretations(
  groups: EntityMovementGroup[],
  confirmedByGroupId: Record<string, ConfirmedGroupMeaningInput>,
  locale: 'es' | 'en',
): GroupInterpretation[] {
  const summaries = summarizeEntityMovementGroups(groups, locale);
  return summaries.map((summary) => {
    const confirmed = confirmedByGroupId[summary.groupId];
    if (confirmed) {
      return buildConfirmedGroupInterpretation(summary, confirmed, locale);
    }
    return buildDeterministicGroupInterpretation(summary, locale, { aiUnavailable: true });
  });
}

/* ── Pending-identity read-only evidence summary (all eligible operations) ── */

export type ObservedNameRole = 'payer' | 'payee' | 'mentioned_only' | 'mixed' | 'unknown';

export interface PendingIdentityOperationInput {
  transactionId: string;
  date: string | null;
  description: string;
  amountCents: number | null;
  direction: 'credit' | 'debit' | 'zero';
  reference?: string | null;
}

export interface ActivityClueProvenance {
  clue: string;
  matchingOperations: number;
  totalOperations: number;
  dates: string[];
  directions: Array<'credit' | 'debit' | 'zero'>;
}

export interface PendingIdentityEvidenceSummary {
  observedName: string;
  totalOperations: number;
  directionCounts: { credit: number; debit: number; zero: number };
  dateRange: string | null;
  amountsUniform: boolean;
  nameRoleCounts: { payer: number; payee: number; mentionedOnly: number; unclear: number };
  dominantNameRole: ObservedNameRole;
  clues: ActivityClueProvenance[];
  representativeExcerpts: string[];
}

export interface ProvisionalIdentitySuggestion {
  source: 'ai' | 'deterministic_only';
  confirmsIdentity: false;
  whatItAppearsToBe: string;
  why: string;
  nameRole: ObservedNameRole;
  sufficientEvidence: boolean;
  analyzedOperationsCount: number;
  clues: Array<{ clue: string; matchingOperations: number; totalOperations: number }>;
}

const ACTIVITY_CLUE_PATTERNS: Array<{ label: { es: string; en: string }; regex: RegExp }> = [
  { label: { es: 'financiación vehicular / préstamo', en: 'vehicle financing / loan' }, regex: /\b(auto\s*finan\w*|car\s*loan|vehicle\s*finan\w*|pr[eé]stamo|loan|mortgage|hipoteca|financing|financiaci[oó]n)\b/i },
  { label: { es: 'alquiler / arrendamiento', en: 'rent / lease' }, regex: /\b(rent(?:al)?|lease|alquiler|renta|arrendamiento)\b/i },
  { label: { es: 'nómina / sueldo', en: 'payroll / salary' }, regex: /\b(payroll|salary|wages|n[oó]mina|sueldo|salario|aguinaldo)\b/i },
  { label: { es: 'impuestos', en: 'taxes' }, regex: /\b(tax(?:es)?|irs|impuesto|iva|afip|arca|hacienda)\b/i },
  { label: { es: 'seguros', en: 'insurance' }, regex: /\b(insurance|insur|seguro|p[oó]liza)\b/i },
  { label: { es: 'servicios básicos / telecomunicaciones', en: 'utilities / telecom' }, regex: /\b(electric(?:ity)?|water|internet|telecom|utility|utilities|energ[ií]a|luz|agua|telefon[ií]a)\b/i },
  { label: { es: 'factura / cobro comercial', en: 'invoice / billing' }, regex: /\b(invoice|inv[#\s-]|factura|billing)\b/i },
  { label: { es: 'software / suscripción / nube', en: 'software / subscription / cloud' }, regex: /\b(subscription|suscripci[oó]n|software|cloud|hosting|saas)\b/i },
  { label: { es: 'reembolso / devolución', en: 'refund / reimbursement' }, regex: /\b(refund|reimburse\w*|reembolso|reintegro|devoluci[oó]n)\b/i },
  { label: { es: 'depósito de garantía', en: 'security deposit' }, regex: /\b(security\s*deposit|dep[oó]sito\s*de\s*garant[ií]a|garant[ií]a)\b/i },
  { label: { es: 'comisión / cargo financiero', en: 'fee / bank charge' }, regex: /\b(fee|commission|comisi[oó]n|cargo\s*bancario|interest|inter[eé]s)\b/i },
  { label: { es: 'mantenimiento / reparación', en: 'maintenance / repair' }, regex: /\b(maintenance|repair|mantenimiento|reparaci[oó]n|limpieza|cleaning)\b/i },
  { label: { es: 'envío / flete / logística', en: 'shipping / freight / logistics' }, regex: /\b(shipping|freight|delivery|flete|env[ií]o|log[ií]stica)\b/i },
  { label: { es: 'honorarios profesionales', en: 'professional services' }, regex: /\b(legal|attorney|abogado|accounting|contab\w*|consult\w*|honorarios)\b/i },
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function classifyNameRoleInDescription(
  description: string,
  observedName: string,
  direction: 'credit' | 'debit' | 'zero',
): 'payer' | 'payee' | 'mentionedOnly' | 'unclear' {
  const cleanName = observedName.trim();
  if (!cleanName || !description.trim()) return 'unclear';
  const namePattern = escapeRegex(cleanName).replace(/\s+/g, '\\s+');
  const nameMatch = new RegExp(namePattern, 'i').exec(description);
  if (!nameMatch || nameMatch.index === undefined) return 'unclear';

  const before = description.slice(0, nameMatch.index);
  // Check if the observed name appears inside a memo/reference/for/on-behalf-of segment
  if (/(?:^|[\s;,-])(?:memo|ref(?:erence)?|re|for|por|concepto|nota|attn|c\/o|obo|on\s+behalf\s+of|en\s+nombre\s+de)\s*[:#-]?\s*[^;,-]{0,40}$/i.test(before)) {
    return 'mentionedOnly';
  }
  // Check explicit payer markers immediately preceding the name
  if (/(?:^|[\s;,-])(?:from|de|by|paid\s+by|sent\s+by|pagado\s+por|enviado\s+por|originator)\s*[:#-]?\s*$/i.test(before)) {
    return 'payer';
  }
  // Check explicit payee/recipient markers immediately preceding the name
  if (/(?:^|[\s;,-])(?:to|a|para|paid\s+to|sent\s+to|transfer\s+to|enviado\s+a|beneficiary|payee)\s*[:#-]?\s*$/i.test(before)) {
    return 'payee';
  }
  // If another explicit payer or payee is named earlier and this name sits after a separator, treat as unclear/mentioned
  if (/\b(?:from|de)\s+[a-z0-9]/i.test(before) && direction === 'credit') {
    return 'mentionedOnly';
  }
  if (/\b(?:to|para)\s+[a-z0-9]/i.test(before) && direction === 'debit') {
    return 'mentionedOnly';
  }
  return 'unclear';
}

export function summarizeCandidateOperationsForIdentity(
  observedName: string,
  operations: PendingIdentityOperationInput[],
  locale: 'es' | 'en',
): PendingIdentityEvidenceSummary {
  const directionCounts = { credit: 0, debit: 0, zero: 0 };
  const nameRoleCounts = { payer: 0, payee: 0, mentionedOnly: 0, unclear: 0 };
  const clueMap = new Map<
    string,
    { matchingOperations: number; dates: Set<string>; directions: Set<'credit' | 'debit' | 'zero'> }
  >();
  const validDates: string[] = [];
  const absAmounts: number[] = [];
  const clueExcerpts: string[] = [];
  const generalExcerpts: string[] = [];
  const seenExcerpts = new Set<string>();

  for (const op of operations) {
    directionCounts[op.direction] += 1;
    if (op.date) {
      const isoDay = op.date.slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(isoDay)) validDates.push(isoDay);
    }
    if (typeof op.amountCents === 'number' && Number.isSafeInteger(op.amountCents)) {
      absAmounts.push(Math.abs(op.amountCents));
    }

    const role = classifyNameRoleInDescription(op.description, observedName, op.direction);
    nameRoleCounts[role] += 1;

    let opHasClue = false;
    for (const pattern of ACTIVITY_CLUE_PATTERNS) {
      if (pattern.regex.test(op.description)) {
        opHasClue = true;
        const label = pattern.label[locale];
        const entry = clueMap.get(label) ?? {
          matchingOperations: 0,
          dates: new Set<string>(),
          directions: new Set<'credit' | 'debit' | 'zero'>(),
        };
        entry.matchingOperations += 1;
        if (op.date && entry.dates.size < 2) entry.dates.add(op.date.slice(0, 10));
        entry.directions.add(op.direction);
        clueMap.set(label, entry);
      }
    }

    const compactExcerpt = op.description.trim().slice(0, 140);
    if (compactExcerpt && !seenExcerpts.has(compactExcerpt)) {
      seenExcerpts.add(compactExcerpt);
      if (opHasClue && clueExcerpts.length < 2) {
        clueExcerpts.push(compactExcerpt);
      } else if (generalExcerpts.length < 3) {
        generalExcerpts.push(compactExcerpt);
      }
    }
  }

  validDates.sort();
  const dateRange =
    validDates.length > 0 ? `${validDates[0]}..${validDates[validDates.length - 1]}` : null;
  const amountsUniform = absAmounts.length >= 2 && new Set(absAmounts).size === 1;

  const nonZeroRoles = (['payer', 'payee', 'mentionedOnly'] as const).filter(
    (k) => nameRoleCounts[k] > 0,
  );
  let dominantNameRole: ObservedNameRole = 'unknown';
  if (nonZeroRoles.length > 1) {
    dominantNameRole = 'mixed';
  } else if (nonZeroRoles.length === 1) {
    dominantNameRole = nonZeroRoles[0] === 'mentionedOnly' ? 'mentioned_only' : nonZeroRoles[0]!;
  }

  const clues: ActivityClueProvenance[] = [...clueMap.entries()]
    .sort((a, b) => b[1].matchingOperations - a[1].matchingOperations)
    .slice(0, 5)
    .map(([clue, info]) => ({
      clue,
      matchingOperations: info.matchingOperations,
      totalOperations: operations.length,
      dates: [...info.dates].sort(),
      directions: [...info.directions],
    }));

  const representativeExcerpts = [...clueExcerpts, ...generalExcerpts].slice(0, 3);

  return {
    observedName: observedName.trim(),
    totalOperations: operations.length,
    directionCounts,
    dateRange,
    amountsUniform,
    nameRoleCounts,
    dominantNameRole,
    clues,
    representativeExcerpts,
  };
}

export function buildDeterministicProvisionalIdentity(
  summary: PendingIdentityEvidenceSummary,
  locale: 'es' | 'en',
): ProvisionalIdentitySuggestion {
  const es = locale === 'es';
  const total = summary.totalOperations;
  const cluesSlim = summary.clues.map((c) => ({
    clue: c.clue,
    matchingOperations: c.matchingOperations,
    totalOperations: c.totalOperations,
  }));

  if (summary.dominantNameRole === 'mentioned_only') {
    return {
      source: 'deterministic_only',
      confirmsIdentity: false,
      whatItAppearsToBe: es
        ? 'El nombre solo figura mencionado en la descripción; no parece ser el pagador ni el destinatario.'
        : 'The name only appears mentioned in the description; it does not appear to be the payer or recipient.',
      why: es
        ? `En ${summary.nameRoleCounts.mentionedOnly} de ${total} operaciones aparece en un segmento de referencia o memo.`
        : `In ${summary.nameRoleCounts.mentionedOnly} of ${total} operations it appears inside a reference or memo segment.`,
      nameRole: 'mentioned_only',
      sufficientEvidence: false,
      analyzedOperationsCount: total,
      clues: cluesSlim,
    };
  }

  if (summary.clues.length > 0) {
    const top = summary.clues[0]!;
    const allMatch = top.matchingOperations === total;
    const roleHint =
      summary.dominantNameRole === 'payer'
        ? es
          ? 'como pagador'
          : 'as payer'
        : summary.dominantNameRole === 'payee'
          ? es
            ? 'como destinatario'
            : 'as recipient'
          : '';
    return {
      source: 'deterministic_only',
      confirmsIdentity: false,
      whatItAppearsToBe: es
        ? `Parece estar vinculado a ${top.clue}${roleHint ? ` (${roleHint})` : ''}.`
        : `Appears to be related to ${top.clue}${roleHint ? ` (${roleHint})` : ''}.`,
      why: es
        ? allMatch
          ? `Pista observada en ${top.matchingOperations} de ${total} operaciones analizadas.`
          : `Pista observada en ${top.matchingOperations} de ${total} operaciones; no se atribuye automáticamente al resto.`
        : allMatch
          ? `Clue observed in ${top.matchingOperations} of ${total} analyzed operations.`
          : `Clue observed in ${top.matchingOperations} of ${total} operations; not automatically attributed to the rest.`,
      nameRole: summary.dominantNameRole,
      sufficientEvidence: allMatch,
      analyzedOperationsCount: total,
      clues: cluesSlim,
    };
  }

  return {
    source: 'deterministic_only',
    confirmsIdentity: false,
    whatItAppearsToBe: es
      ? 'La evidencia disponible no alcanza para identificar quién es ni a qué actividad corresponde.'
      : 'Available evidence is insufficient to determine who this is or what activity it represents.',
    why: es
      ? `Se revisaron ${total} operaciones (${summary.directionCounts.credit} entradas, ${summary.directionCounts.debit} salidas) sin pistas concluyentes en las descripciones.`
      : `Reviewed ${total} operations (${summary.directionCounts.credit} inflows, ${summary.directionCounts.debit} outflows) with no conclusive clues in the descriptions.`,
    nameRole: summary.dominantNameRole,
    sufficientEvidence: false,
    analyzedOperationsCount: total,
    clues: cluesSlim,
  };
}
