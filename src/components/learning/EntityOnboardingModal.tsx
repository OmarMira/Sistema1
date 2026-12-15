'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import {
  Loader2,
  CheckCircle2,
  AlertCircle,
  AlertTriangle,
  RefreshCw,
  Settings,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useLanguageStore } from '@/store/language-store';
import { useAuthStore } from '@/store/auth-store';
import { toast } from 'sonner';
import { logger } from '@/lib/logger';
import { readSuggestionConfidence } from '@/lib/suggestion-confidence';
import { SuggestionConfidence } from './SuggestionConfidence';
import { EntityIdentityReview } from './EntityIdentityReview';
import { ConversationalRuleBuilder, type ReviewedRuleContext } from './ConversationalRuleBuilder';
// Same lowercase-union → persisted-enum translation the reviewed rule candidate uses.
import { persistedObservedNameRole } from './reviewed-rule-candidate';
import { EntityMovementGroups } from './EntityMovementGroups';
import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';
import {
  buildFallbackGroupInterpretations,
  type ConfirmedGroupMeaningInput,
  type GroupInterpretation,
  type ProvisionalIdentitySuggestion,
} from '@/lib/services/movement-group-interpretation';
import type {
  MovementGroupPatternProposalResult,
  UnmatchedGroupReason,
} from '@/lib/services/movement-group-patterns';
import { ConfirmedRelationshipNotice } from './ConfirmedRelationshipNotice';
import type { ConfirmedRelationshipFact } from '@/lib/services/confirmed-relationship';
import { ROLE_LABELS } from '@/lib/constants/entity-roles';
import type { EntityRole } from '@/lib/constants/entity-roles';
import { TRANSACTION_INTENT_VALUES, transactionIntentSchema } from '@/lib/constants/transaction-intent';
import { classifyDirection } from '@/lib/services/direction-filter';
import { EntityAccountGuidance } from './EntityAccountGuidance';
import type { AccountGuidance, GuidanceAccount } from '@/lib/services/entity-account-guidance';

// Keep technical failures separate from a successful but uncertain suggestion.
// Scoped bilingual copy avoids changing the shared locale files.
const AI_FAILURE_COPY = {
  es: {
    notConfigured: 'Configurá la IA del sistema para obtener sugerencias.',
    unavailable: 'La IA no pudo responder en este momento. Podés revisar su configuración o asignar la relación manualmente.',
    configure: 'Configurar IA',
    review: 'Revisar configuración de IA',
  },
  en: {
    notConfigured: 'Configure the system AI to get suggestions.',
    unavailable: 'AI could not respond right now. Review its settings or assign the relationship manually.',
    configure: 'Configure AI',
    review: 'Review AI settings',
  },
};
type AIFailure = 'not-configured' | 'unavailable';

interface SuggestRoleDiagnostics {
  model?: unknown;
  finishReason?: unknown;
  reasoningExhausted?: unknown;
}

function formatAiFailureMessage(
  errBody: { code?: unknown; diagnostics?: SuggestRoleDiagnostics },
  failure: AIFailure,
  language: string,
  fallbackCopy: { notConfigured: string; unavailable: string },
): string {
  if (failure === 'not-configured') return fallbackCopy.notConfigured;
  const rawModel = typeof errBody.diagnostics?.model === 'string' ? errBody.diagnostics.model.trim() : '';
  const safeModel = /^[a-z0-9_.:/-]{1,128}$/i.test(rawModel) ? rawModel : '';
  const modelSuffix = safeModel ? ` (${safeModel})` : '';
  const reasoningExhausted = errBody.diagnostics?.reasoningExhausted === true;
  const es = language === 'es';

  if (errBody.code === 'AI_OUTPUT_LIMIT_REACHED') {
    if (reasoningExhausted) {
      return es
        ? `El modelo${modelSuffix} consumió su límite de salida en razonamiento sin devolver una sugerencia utilizable. Puede elegir otro modelo en Configuración de IA, reintentar o asignar la relación manualmente.`
        : `The model${modelSuffix} used its output limit on internal reasoning without returning a usable suggestion. You can choose another model in AI settings, retry, or assign the relationship manually.`;
    }
    return es
      ? `La IA${modelSuffix} alcanzó su límite de salida antes de generar una sugerencia. Puede elegir otro modelo en Configuración de IA, reintentar o asignar la relación manualmente.`
      : `The AI${modelSuffix} reached its output limit before returning a suggestion. You can choose another model in AI settings, retry, or assign the relationship manually.`;
  }

  if (errBody.code === 'AI_PROVIDER_REQUEST_REJECTED') {
    return es
      ? `OpenRouter no pudo completar la solicitud con el modelo configurado${modelSuffix}. Puede revisar la configuración de IA o asignar la relación manualmente.`
      : `OpenRouter could not fulfill the request with the configured model${modelSuffix}. You can review AI settings or assign the relationship manually.`;
  }

  return fallbackCopy.unavailable;
}

const CUSTOM_ROLE = '__CUSTOM__';
const ACTOR_ROLES = ['INQUILINO', 'PROVEEDOR', 'SOCIO', 'CLIENTE', 'EMPLEADO', 'TARJETA_CREDITO', 'PRESTAMO', 'OTRO'] as const;

/* ─── Types ─────────────────────────────────────────────────────────── */

interface BehaviorMeaningCriterion {
  field: string;
  operator: string;
  value?: string | number;
  min?: number;
  max?: number;
}

interface BehaviorMeaningEntry {
  itemId: string;
  behaviorId: string;
  intent: string;
  direction: 'debit' | 'credit';
  scope: { level: 'company' | 'bank_account'; bankAccountId: string | null };
  criteria: BehaviorMeaningCriterion[];
  glAccountId: string;
  evidence: { transactionIds: string[]; observedDescriptions: string[]; movementGroupId?: string | null };
  confidence?: string;
}

type GroupBehaviorMeaningResolution =
  | { status: 'FOUND_CONFIRMED'; meaning: BehaviorMeaningEntry }
  | { status: 'FOUND_TENTATIVE'; meaning: BehaviorMeaningEntry }
  | { status: 'MULTIPLE_CANDIDATES'; candidates: BehaviorMeaningEntry[] }
  | { status: 'CONFLICT'; conflictingItemIds: string[]; reason: string }
  | { status: 'NOT_FOUND' };

interface EntityCandidate {
  id: string;
  canonicalName: string;
  occurrences: number;
  directionProfile: { creditPct: number; debitPct: number };
  sampleDescriptions: string[];
  totalAmount?: number;
  existingRelationship?: { role: string; source: string };
  resolvedEntityId?: string;
  identityStatus?: 'KNOWN';
  movementGroups?: EntityMovementGroup[];
  identityMeaning?: {
    identity: { status: string; entityId: string | null; source: string | null };
    meaning: { status: string; glAccountId: string | null; direction: string | null; confidence: string | null; itemId: string | null };
  };
  behaviorMeaning?: GroupBehaviorMeaningResolution;
  behaviorMeaningByGroupId?: Record<string, GroupBehaviorMeaningResolution>;
  movementPatterns?: MovementGroupPatternProposalResult;
}

const RULE_STATES = ['created-inactive', 'unchanged-active', 'unchanged-inactive', 'requires-decision'] as const;
type ReportedRuleState = (typeof RULE_STATES)[number];

function isReportedRuleState(value: unknown): value is ReportedRuleState {
  return typeof value === 'string' && (RULE_STATES as readonly string[]).includes(value);
}

interface SaveOutcome {
  role: string;
  ruleCreated: boolean;
  requiresReview: boolean;
  ruleState?: ReportedRuleState;
  warning?: string;
  intent?: string;
  glAccountCode?: string;
}

interface CardResolutionStatus {
  complete: boolean;
  partial: boolean;
  reason: string | null;
}

function evaluateCandidateResolution(
  candidate: EntityCandidate,
  saveOutcome: SaveOutcome | undefined,
  glAccounts: Array<GuidanceAccount & { isActive: boolean }>,
  es: boolean,
): CardResolutionStatus {
  const identityReady = candidate.identityStatus === 'KNOWN' && Boolean(candidate.resolvedEntityId);
  const activeAccountIds = new Set(
    glAccounts.filter((a) => a.isActive !== false && Boolean(a.id)).map((a) => a.id),
  );
  const activeAccountCodes = new Set(
    glAccounts.filter((a) => a.isActive !== false && Boolean(a.code)).map((a) => a.code),
  );
  const groups = candidate.movementGroups ?? [];

  if (groups.length > 0) {
    const byGroup = candidate.behaviorMeaningByGroupId ?? {};
    let confirmedCount = 0;
    let missingAccountCount = 0;
    let conflictCount = 0;
    for (const g of groups) {
      const res = byGroup[g.id];
      if (res?.status === 'CONFLICT') {
        conflictCount += 1;
        continue;
      }
      if (res?.status === 'FOUND_CONFIRMED') {
        const hasMeaning = Boolean(res.meaning.intent?.trim());
        const hasValidAccount =
          Boolean(res.meaning.glAccountId?.trim()) && activeAccountIds.has(res.meaning.glAccountId);
        if (hasMeaning && hasValidAccount) {
          confirmedCount += 1;
        } else if (hasMeaning && !hasValidAccount) {
          missingAccountCount += 1;
        }
      }
    }
    const pendingCount = groups.length - confirmedCount;
    if (identityReady && !saveOutcome?.requiresReview && pendingCount === 0 && conflictCount === 0) {
      return { complete: true, partial: false, reason: null };
    }
    const hasProgress = confirmedCount > 0 || Boolean(saveOutcome);
    if (!hasProgress) {
      return { complete: false, partial: false, reason: null };
    }
    const reason = saveOutcome?.requiresReview
      ? es
        ? 'El servidor marcó esta entidad para revisión antes de cerrarla.'
        : 'Server marked this entity for review before closing.'
      : conflictCount > 0
        ? es
          ? `Quedan ${conflictCount} grupos en conflicto por resolver.`
          : `${conflictCount} conflicting groups still need resolution.`
        : missingAccountCount > 0
          ? es
            ? 'Falta confirmar una cuenta contable válida para todos los grupos.'
            : 'A valid GL account still needs confirmation for all groups.'
          : es
            ? `Quedan ${pendingCount} de ${groups.length} grupos sin significado y cuenta confirmados.`
            : `${pendingCount} of ${groups.length} groups still lack confirmed meaning and account.`;
    return { complete: false, partial: true, reason };
  }

  if (!saveOutcome) {
    return { complete: false, partial: false, reason: null };
  }
  const hasMeaning = Boolean(saveOutcome.intent?.trim());
  const savedAccountCode = saveOutcome.glAccountCode?.trim();
  const hasValidAccount = Boolean(savedAccountCode && activeAccountCodes.has(savedAccountCode));
  if (identityReady && !saveOutcome.requiresReview && hasMeaning && hasValidAccount) {
    return { complete: true, partial: false, reason: null };
  }
  const reason = saveOutcome.requiresReview
    ? es
      ? 'El servidor devolvió revisión pendiente; la tarjeta permanece en el mazo.'
      : 'Server returned requires review; card remains in the deck.'
    : !hasValidAccount
      ? es
        ? 'Falta confirmar una cuenta contable válida para completar la revisión.'
        : 'A valid GL account is still required to complete review.'
      : es
        ? 'Falta confirmar el significado contable para completar la revisión.'
        : 'Accounting meaning is still required to complete review.';
  return { complete: false, partial: true, reason };
}

type EntityState = 'pending' | 'ai-loading' | 'suggestion' | 'manual' | 'saving' | 'saved' | 'error';

interface PatternInterpretation {
  patternId: string;
  groupIds: string[];
  source: 'ai' | 'deterministic_only';
  confirmsMeaning: false;
  whatItRepresents: string;
  evidence: string;
  uncertainty: string;
  confirmationQuestion: string | null;
}

interface SuggestionData {
  suggestedRole: string;
  confidence: number | null;
  explanation: string;
  isNewRole?: boolean;
  roleSource?: 'BASE_ROLE' | 'COMPANY_ROLE' | 'NEW_ROLE_CANDIDATE';
  accountGuidance?: AccountGuidance;
  confirmedRelationship?: ConfirmedRelationshipFact;
  relationshipConflict?: boolean;
  groupInterpretations?: GroupInterpretation[];
  patternInterpretations?: PatternInterpretation[];
}

interface CandidateOperation {
  transactionId: string;
  date: string | null;
  description: string;
  amountCents: number | null;
  direction: 'credit' | 'debit' | 'zero';
  bankAccountId: string | null;
  reference: string | null;
  currency: string | null;
}

function formatOperationDate(rawDate: string | null | undefined, es: boolean): string {
  if (!rawDate || !Number.isFinite(Date.parse(rawDate))) {
    return es ? 'Fecha no disponible' : 'Date unavailable';
  }
  return new Date(rawDate).toLocaleDateString(es ? 'es-ES' : 'en-US', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function formatOperationAmount(
  amountCents: number | null,
  currency: string | null,
  es: boolean,
): string {
  if (amountCents === null) return '—';
  const sign = amountCents < 0 ? '-' : amountCents > 0 ? '+' : '';
  const prefix = currency ? `${currency} ` : '';
  return `${sign}${prefix}${formatPatternCents(amountCents, es)}`;
}

function sortOperationsByDate(ops: CandidateOperation[]): CandidateOperation[] {
  return [...ops].sort((a, b) => {
    const timeA = a.date && Number.isFinite(Date.parse(a.date)) ? Date.parse(a.date) : null;
    const timeB = b.date && Number.isFinite(Date.parse(b.date)) ? Date.parse(b.date) : null;
    if (timeA !== null && timeB !== null) {
      return timeA !== timeB ? timeA - timeB : a.transactionId.localeCompare(b.transactionId);
    }
    if (timeA !== null) return -1;
    if (timeB !== null) return 1;
    return a.transactionId.localeCompare(b.transactionId);
  });
}

interface EntityOnboardingModalProps {
  isOpen: boolean;
  onClose: () => void;
  companyId: string;
  onComplete?: () => void;
}

function formatPatternCents(cents: number, es: boolean): string {
  return (Math.abs(cents) / 100).toLocaleString(es ? 'es-ES' : 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

function formatUnmatchedReasonLabel(reason: UnmatchedGroupReason, es: boolean): string {
  switch (reason) {
    case 'atypical_amount':
      return es ? 'importe atípico' : 'atypical amount';
    case 'isolated_group':
      return es ? 'movimiento separado' : 'isolated movement';
    case 'ambiguous_description':
      return es ? 'descripción ambigua' : 'ambiguous description';
    case 'insufficient_evidence':
      return es ? 'evidencia insuficiente' : 'insufficient evidence';
    case 'missing_boundary_metadata':
      return es ? 'datos de frontera incompletos' : 'missing boundary metadata';
    case 'unsupported_direction':
      return es ? 'dirección no agrupable' : 'unsupported direction';
  }
}

function formatPatternCadenceLabel(
  cadence: MovementGroupPatternProposalResult['patterns'][number]['evidence']['cadence'],
  es: boolean,
): string | null {
  switch (cadence) {
    case 'monthly':
      return es ? 'mensual' : 'monthly';
    case 'biweekly':
      return es ? 'quincenal' : 'biweekly';
    case 'weekly':
      return es ? 'semanal' : 'weekly';
    default:
      return null;
  }
}

function renderMovementPatternsSummary(
  proposal: MovementGroupPatternProposalResult,
  language: string,
  provisionalExplanation?: string,
  patternInterpretations?: PatternInterpretation[],
) {
  if (!proposal.patterns.length) return null;
  const es = language === 'es';
  const interpByPatternId = new Map(
    (patternInterpretations ?? []).map((item) => [item.patternId, item]),
  );
  const unmatchedCounts = new Map<UnmatchedGroupReason, number>();
  for (const item of proposal.unmatchedGroups) {
    unmatchedCounts.set(item.reason, (unmatchedCounts.get(item.reason) ?? 0) + 1);
  }
  const unmatchedBreakdown = [...unmatchedCounts.entries()]
    .map(([reason, count]) => `${count} ${formatUnmatchedReasonLabel(reason, es)}`)
    .join(', ');

  return (
    <div
      className="space-y-2 rounded-md border bg-muted/20 p-3 text-xs"
      data-testid="movement-patterns-summary"
    >
      <div className="flex flex-wrap items-center justify-between gap-1">
        <p className="font-semibold text-foreground">
          {es ? 'Resumen de patrones sugeridos' : 'Suggested patterns summary'}
        </p>
        <span className="text-[11px] text-muted-foreground">
          {es
            ? 'Sugerencia de lectura; no confirma significado.'
            : 'Read-only suggestion; does not confirm meaning.'}
        </span>
      </div>
      <div className="space-y-1.5">
        {proposal.patterns.map((pattern, idx) => {
          const {
            sharedBoundary,
            totalOccurrences,
            cadence,
            amountRangeCents,
            strippedReferenceTokens,
          } = pattern.evidence;
          const dirText =
            sharedBoundary.direction === 'debit'
              ? es
                ? 'salientes'
                : 'outgoing'
              : es
                ? 'entrantes'
                : 'incoming';
          const cadenceText = formatPatternCadenceLabel(cadence, es);
          const amountText = amountRangeCents
            ? amountRangeCents.uniform
              ? `${sharedBoundary.currency} ${formatPatternCents(amountRangeCents.min, es)}`
              : `${sharedBoundary.currency} ${formatPatternCents(amountRangeCents.min, es)}–${formatPatternCents(amountRangeCents.max, es)}`
            : sharedBoundary.currency;

          const patternInterp = interpByPatternId.get(pattern.patternId);
          const hasPatternInterp = Boolean(
            patternInterp &&
              patternInterp.whatItRepresents.trim() &&
              patternInterp.evidence.trim(),
          );

          const whatText = hasPatternInterp
            ? patternInterp!.whatItRepresents.trim()
            : provisionalExplanation?.trim() ||
              (sharedBoundary.direction === 'credit'
                ? es
                  ? `Posibles cobros o entradas repetidas (${amountText}${cadenceText ? `, ${cadenceText}` : ''}); requiere confirmación humana.`
                  : `Possible recurring incoming receipts (${amountText}${cadenceText ? `, ${cadenceText}` : ''}); requires human confirmation.`
                : es
                  ? `Posibles pagos o salidas repetidas (${amountText}${cadenceText ? `, ${cadenceText}` : ''}); requiere confirmación humana.`
                  : `Possible recurring outgoing payments (${amountText}${cadenceText ? `, ${cadenceText}` : ''}); requires human confirmation.`);

          const whyText = hasPatternInterp
            ? patternInterp!.evidence.trim()
            : `${[
                es
                  ? `${totalOccurrences} ${totalOccurrences === 1 ? 'movimiento' : 'movimientos'} ${dirText} en ${amountText}`
                  : `${totalOccurrences} ${dirText} ${totalOccurrences === 1 ? 'movement' : 'movements'} for ${amountText}`,
                cadenceText
                  ? es
                    ? `con cadencia ${cadenceText}`
                    : `with ${cadenceText} cadence`
                  : null,
                strippedReferenceTokens.length > 0
                  ? es
                    ? `que comparten el mismo patrón estructural y difieren solo en ${strippedReferenceTokens.length} referencias bancarias`
                    : `sharing the same structural pattern and differing only in ${strippedReferenceTokens.length} bank references`
                  : es
                    ? `que comparten el mismo patrón estructural (${pattern.groupIds.length} grupos)`
                    : `sharing the same structural pattern (${pattern.groupIds.length} groups)`,
              ]
                .filter(Boolean)
                .join(', ')}.`;

          return (
            <div
              key={pattern.patternId}
              data-testid="movement-pattern-item"
              data-pattern-id={pattern.patternId}
              className="rounded border bg-background px-2.5 py-2 space-y-1"
            >
              <p className="font-medium text-foreground">
                {es ? `Patrón ${idx + 1}` : `Pattern ${idx + 1}`}
                {' · '}
                {totalOccurrences}{' '}
                {es
                  ? totalOccurrences === 1
                    ? 'movimiento'
                    : 'movimientos'
                  : totalOccurrences === 1
                    ? 'movement'
                    : 'movements'}
              </p>
              <p>
                <span className="font-medium">
                  {es ? 'Qué parece representar: ' : 'What it appears to represent: '}
                </span>
                {whatText}
              </p>
              <p className="text-muted-foreground">
                <span className="font-medium text-foreground">
                  {es ? 'Por qué: ' : 'Why: '}
                </span>
                {whyText}
              </p>
              {hasPatternInterp && patternInterp!.uncertainty.trim() && (
                <p className="text-muted-foreground">
                  <span className="font-medium text-foreground">
                    {es ? 'Qué no se puede asegurar: ' : 'What cannot be confirmed: '}
                  </span>
                  {patternInterp!.uncertainty.trim()}
                </p>
              )}
              {hasPatternInterp && patternInterp!.confirmationQuestion?.trim() && (
                <p className="text-warning">
                  <span className="font-medium">
                    {es ? 'Qué confirmar: ' : 'Needs confirmation: '}
                  </span>
                  {patternInterp!.confirmationQuestion.trim()}
                </p>
              )}
            </div>
          );
        })}
      </div>
      {proposal.unmatchedGroups.length > 0 && (
        <p className="text-muted-foreground" data-testid="movement-patterns-unmatched">
          <span className="font-medium text-foreground">
            {es
              ? `Movimientos separados (${proposal.unmatchedGroups.length}): `
              : `Separated movements (${proposal.unmatchedGroups.length}): `}
          </span>
          {unmatchedBreakdown}
        </p>
      )}
    </div>
  );
}

/* ─── Helpers ───────────────────────────────────────────────────────── */

function extractConfirmedGroupMeanings(
  candidate: EntityCandidate,
  glAccounts: Array<{ id: string; code: string; name: string }>,
): Record<string, ConfirmedGroupMeaningInput> {
  const result: Record<string, ConfirmedGroupMeaningInput> = {};
  const byGroup = candidate.behaviorMeaningByGroupId ?? {};
  for (const [groupId, resolution] of Object.entries(byGroup)) {
    if (resolution.status !== 'FOUND_CONFIRMED') continue;
    const acc = glAccounts.find((a) => a.id === resolution.meaning.glAccountId);
    result[groupId] = {
      intent: resolution.meaning.intent,
      glAccountId: resolution.meaning.glAccountId,
      glAccountLabel: acc ? `${acc.code} — ${acc.name}` : null,
      direction: resolution.meaning.direction,
    };
  }
  return result;
}

function renderGroupInterpretationsSection(
  candidate: EntityCandidate,
  interpretations: GroupInterpretation[],
  language: string,
) {
  if (!interpretations.length) return null;
  const es = language === 'es';
  const groupById = new Map((candidate.movementGroups ?? []).map((g) => [g.id, g]));
  const isFallback = interpretations.some((item) => item.aiUnavailable);

  return (
    <div
      className="space-y-2 rounded-md border bg-muted/20 p-3 text-xs"
      data-testid="group-interpretations"
    >
      <p className="font-semibold text-foreground">
        {isFallback
          ? es
            ? 'Observaciones deterministas por grupo (IA no disponible)'
            : 'Deterministic observations by group (AI unavailable)'
          : es
            ? 'Interpretación por grupo de movimientos'
            : 'Interpretation by movement group'}
      </p>
      {interpretations.map((item) => {
        const group = groupById.get(item.groupId);
        const sourceLabel =
          item.source === 'confirmed_knowledge'
            ? es
              ? 'Conocimiento confirmado'
              : 'Confirmed knowledge'
            : item.source === 'ai'
              ? es
                ? 'Interpretación provisional IA'
                : 'Provisional AI interpretation'
              : es
                ? 'Observación determinista'
                : 'Deterministic observation';
        return (
          <div
            key={item.groupId}
            data-testid="group-interpretation-item"
            data-group-id={item.groupId}
            data-source={item.source}
            className="space-y-1 rounded border bg-background p-2.5"
          >
            <div className="flex flex-wrap items-center justify-between gap-1">
              <span className="font-medium text-foreground">
                {group ? `${group.description} (${group.occurrences})` : item.groupId}
              </span>
              <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                {sourceLabel}
              </span>
            </div>
            <p>
              <span className="font-medium">{es ? 'Qué parece representar: ' : 'What it appears to represent: '}</span>
              {item.whatItRepresents}
            </p>
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">{es ? 'Por qué (evidencia): ' : 'Why (evidence): '}</span>
              {item.evidence}
            </p>
            <p className="text-muted-foreground">
              <span className="font-medium text-foreground">{es ? 'Qué no se puede asegurar: ' : 'What cannot be confirmed: '}</span>
              {item.uncertainty}
            </p>
            {item.confirmationQuestion && (
              <p className="text-warning">
                <span className="font-medium">{es ? 'Qué confirmar: ' : 'Needs confirmation: '}</span>
                {item.confirmationQuestion}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}

function isMixedDirection(profile: { creditPct: number; debitPct: number }): boolean {
  return profile.creditPct >= 0.15 && profile.debitPct >= 0.15;
}

function formatBehaviorAccountLabel(
  glAccountId: string,
  glAccounts: Array<{ id: string; code: string; name: string }>,
): string {
  const match = glAccounts.find((acc) => acc.id === glAccountId);
  return match ? `${match.code} — ${match.name}` : glAccountId;
}

function formatBehaviorCriterionLabel(criterion: BehaviorMeaningCriterion): string {
  if (criterion.field === 'amount_range') {
    return `${criterion.field} ${criterion.operator} ${criterion.min ?? ''}..${criterion.max ?? ''}`;
  }
  return `${criterion.field} ${criterion.operator} "${criterion.value ?? ''}"`;
}

function formatBehaviorEvidenceLabel(evidence: BehaviorMeaningEntry['evidence']): string {
  if (evidence.observedDescriptions.length > 0) {
    return evidence.observedDescriptions.join(' · ');
  }
  return evidence.transactionIds.join(', ');
}

function renderSingleBehaviorDetails(
  meaning: BehaviorMeaningEntry,
  glAccounts: Array<{ id: string; code: string; name: string }>,
  t: (key: string, params?: Record<string, string | number>) => string,
) {
  const intentLabel = TRANSACTION_INTENT_VALUES.includes(meaning.intent as (typeof TRANSACTION_INTENT_VALUES)[number])
    ? t(`transactionIntent.${meaning.intent}`)
    : meaning.intent;
  const scopeLabel = meaning.scope.level === 'bank_account'
    ? t('learning.behaviorMemoryScopeBankAccount')
    : t('learning.behaviorMemoryScopeCompany');
  const criteriaText = meaning.criteria.map(formatBehaviorCriterionLabel).join('; ');
  const evidenceText = formatBehaviorEvidenceLabel(meaning.evidence);

  return (
    <div className="space-y-0.5 text-xs">
      <p><span className="font-medium">{t('learning.behaviorMemoryAccount')}:</span> {formatBehaviorAccountLabel(meaning.glAccountId, glAccounts)}</p>
      <p><span className="font-medium">{t('learning.behaviorMemoryIntent')}:</span> {intentLabel}</p>
      <p><span className="font-medium">{t('learning.behaviorMemoryScope')}:</span> {scopeLabel}</p>
      {criteriaText && <p><span className="font-medium">{t('learning.behaviorMemoryCriteria')}:</span> {criteriaText}</p>}
      {evidenceText && <p><span className="font-medium">{t('learning.behaviorMemoryEvidence')}:</span> {evidenceText}</p>}
    </div>
  );
}

function hasVisibleBehaviorMemory(candidate: EntityCandidate): boolean {
  const groups = candidate.movementGroups;
  const byGroupId = candidate.behaviorMeaningByGroupId;
  if (!groups || groups.length === 0 || !byGroupId) return false;
  return groups.some((group) => {
    const res = byGroupId[group.id];
    return Boolean(res && res.status !== 'NOT_FOUND');
  });
}

function renderCandidateBehaviorMemory(
  candidate: EntityCandidate,
  glAccounts: Array<{ id: string; code: string; name: string }>,
  t: (key: string, params?: Record<string, string | number>) => string,
) {
  if (!hasVisibleBehaviorMemory(candidate)) return null;
  const groups = candidate.movementGroups ?? [];
  const byGroupId = candidate.behaviorMeaningByGroupId ?? {};

  return (
    <div className="space-y-2" data-testid="candidate-behavior-memory">
      {groups.map((group) => {
        const res = byGroupId[group.id];
        if (!res || res.status === 'NOT_FOUND') {
          return (
            <div
              key={group.id}
              data-testid="group-behavior-pending"
              data-group-id={group.id}
              className="rounded-md border border-dashed p-2.5 text-xs text-muted-foreground"
            >
              <span className="font-medium text-foreground">{group.description}</span> — {t('learning.behaviorMemoryPendingLabel')}
            </div>
          );
        }

        if (res.status === 'CONFLICT') {
          return (
            <div
              key={group.id}
              data-testid="group-behavior-meaning"
              data-group-id={group.id}
              data-status="CONFLICT"
              className="rounded-md border border-warning/40 bg-warning/15 p-2.5 text-xs space-y-1"
            >
              <p className="font-semibold text-warning">{t('learning.behaviorMemoryConflictTitle')}</p>
              <p className="font-medium">{group.description}</p>
              <p className="text-muted-foreground">{t('learning.behaviorMemoryConflictHint')}</p>
            </div>
          );
        }

        if (res.status === 'MULTIPLE_CANDIDATES') {
          return (
            <div
              key={group.id}
              data-testid="group-behavior-meaning"
              data-group-id={group.id}
              data-status="MULTIPLE_CANDIDATES"
              className="rounded-md border border-primary/40 bg-primary/15 p-2.5 text-xs space-y-1.5"
            >
              <p className="font-semibold text-primary-text">{t('learning.behaviorMemoryMultipleTitle')}</p>
              <p className="font-medium">{group.description}</p>
              <p className="text-muted-foreground">{t('learning.behaviorMemoryMultipleHint')}</p>
              <div className="space-y-1.5 pl-2 border-l">
                {res.candidates.map((option) => (
                  <div key={option.itemId} className="pt-0.5">
                    {renderSingleBehaviorDetails(option, glAccounts, t)}
                  </div>
                ))}
              </div>
            </div>
          );
        }

        const isConfirmed = res.status === 'FOUND_CONFIRMED';
        return (
          <div
            key={group.id}
            data-testid="group-behavior-meaning"
            data-group-id={group.id}
            data-status={res.status}
            className={
              isConfirmed
                ? 'rounded-md border border-success/40 bg-success/15 p-2.5 text-xs space-y-1'
                : 'rounded-md border border-border bg-muted/40 p-2.5 text-xs space-y-1'
            }
          >
            <p className={isConfirmed ? 'font-semibold text-success-text' : 'font-semibold text-foreground'}>
              {t(isConfirmed ? 'learning.behaviorMemoryConfirmedTitle' : 'learning.behaviorMemoryTentativeTitle')}
            </p>
            <p className="font-medium">{group.description}</p>
            <p className="text-muted-foreground">
              {t(isConfirmed ? 'learning.behaviorMemoryConfirmedHint' : 'learning.behaviorMemoryTentativeHint')}
            </p>
            {renderSingleBehaviorDetails(res.meaning, glAccounts, t)}
          </div>
        );
      })}
    </div>
  );
}

/* ── Automation section shared between manual and suggestion states ── */
function renderAutomationSection(
  name: string,
  t: (key: string, params?: Record<string, string | number>) => string,
  createRuleFlags: Record<string, boolean>,
  setCreateRuleFlags: React.Dispatch<React.SetStateAction<Record<string, boolean>>>,
  intentValues: Record<string, string>,
  setIntentValues: React.Dispatch<React.SetStateAction<Record<string, string>>>,
  glAccountCodes: Record<string, string>,
  selectAccount: (name: string, code: string) => void,
  glAccounts: Array<{ id: string; code: string; name: string }>,
  glAccountsLoading: boolean,
  glAccountsError: string | null,
  hideAccountSelector = false,
  rentReceipt = false,
  language = 'en',
) {
  const isOn = createRuleFlags[name] ?? false;

  return (
    <div className="border-t pt-3 mt-3 space-y-3">
      {/* ── Toggle ── */}
      <label className="flex items-center gap-2 cursor-pointer text-sm">
        <input
          type="checkbox"
          checked={isOn}
          onChange={(e) =>
            setCreateRuleFlags((prev) => ({ ...prev, [name]: e.target.checked }))
          }
          className="h-4 w-4 rounded border-input text-primary focus:ring-primary"
          data-testid="create-rule-toggle"
        />
        <span className="select-none">
          {language === 'es'
            ? 'Guardar borrador de regla inactiva (aún no se aplica sola)'
            : 'Save inactive rule draft (not active yet)'}
        </span>
      </label>

      <p className="text-xs text-muted-foreground">{t(isOn ? 'learning.ruleConsequence' : 'learning.relationshipConsequence')}</p>
      {/* ── When ON: intent + GL account ── */}
      {isOn && (
        <div className="space-y-3 pl-1">
          {/* Intent selector */}
          <div>
            <label className="text-xs text-muted-foreground mb-1 block">
              {t('learning.intentSelectorPlaceholder')}
            </label>
            <Select
              value={intentValues[name] ?? ''}
              onValueChange={(v) => setIntentValues((prev) => ({ ...prev, [name]: v }))}
            >
              <SelectTrigger className="h-8 text-sm" data-testid="intent-select">
                <SelectValue placeholder={t('learning.intentSelectorPlaceholder')} />
              </SelectTrigger>
              <SelectContent>
                {TRANSACTION_INTENT_VALUES.map((intent) => (
                  <SelectItem key={intent} value={intent}>
                    {t(rentReceipt && intent === 'RENT_PAYMENT' ? 'learning.rentReceipt' : `transactionIntent.${intent}`)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Manual assignment keeps its existing account selector. */}
          {!hideAccountSelector && <div>
            <label className="text-xs text-muted-foreground mb-1 block">
              {t('learning.glAccount')}
            </label>
            {glAccountsLoading ? (
              <span className="text-xs text-muted-foreground">{t('learning.loadingAccounts')}</span>
            ) : glAccountsError ? (
              <span className="text-xs text-red-500">{glAccountsError}</span>
            ) : glAccounts.length === 0 ? (
              <span className="text-xs text-muted-foreground">{t('learning.noAccounts')}</span>
            ) : (
              <Select
                value={glAccountCodes[name] ?? ''}
                onValueChange={(v) => selectAccount(name, v)}
              >
                <SelectTrigger className="h-8 text-sm" data-testid="gl-account-select">
                  <SelectValue placeholder={t('learning.accountPlaceholder')} />
                </SelectTrigger>
                <SelectContent>
                  {glAccounts.map((acc) => (
                    <SelectItem key={acc.id} value={acc.code}>
                      {acc.code} — {acc.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </div>}

          {/* Rule preview */}
          {intentValues[name] && glAccountCodes[name] && (
            <div className="p-2 border rounded text-xs text-muted-foreground bg-muted/30">
              {t(rentReceipt && intentValues[name] === 'RENT_PAYMENT' ? 'learning.rentReceipt' : `transactionIntent.${intentValues[name]}`)} → {(() => { const account = glAccounts.find(account => account.code === glAccountCodes[name]); return account ? `${account.name} (${account.code})` : glAccountCodes[name]; })()}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ─── Component ─────────────────────────────────────────────────────── */

export function EntityOnboardingModal(props: EntityOnboardingModalProps) {
  return props.isOpen ? <CompanyOnboarding key={props.companyId} {...props} /> : null;
}

function CompanyOnboarding({
  isOpen,
  onClose,
  companyId,
  onComplete,
}: EntityOnboardingModalProps) {
  const t = useLanguageStore((s) => s.t);
  const language = useLanguageStore((s) => s.language);

  const [candidates, setCandidates] = useState<EntityCandidate[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Per-candidate stable ID → state machine (names can change after alias confirmation).
  const [entityStates, setEntityStates] = useState<Record<string, EntityState>>({});
  // Per-entity suggestion data
  const [suggestions, setSuggestions] = useState<Record<string, SuggestionData>>({});
  // Group whose reviewed movements produced the current suggestion ('' = whole entity).
  // A suggestion derived from one group must never reach a sibling group of the same entity.
  const [suggestionGroup, setSuggestionGroup] = useState<Record<string, string>>({});
  // Per-entity manual role selection
  const [manualRoles, setManualRoles] = useState<Record<string, string>>({});
  // Per-entity OTRO description
  const [descriptions, setDescriptions] = useState<Record<string, string>>({});
  // Per-entity custom role name (for CUSTOM_ROLE selection)
  const [customRoleNames, setCustomRoleNames] = useState<Record<string, string>>({});
  // Per-entity error message
  const [entityErrors, setEntityErrors] = useState<Record<string, string>>({});
  const [aiFailures, setAiFailures] = useState<Record<string, AIFailure | undefined>>({});
  const aiFailureCopy = AI_FAILURE_COPY[language === 'es' ? 'es' : 'en'];
  // Per-entity create-rule toggle
  const [createRuleFlags, setCreateRuleFlags] = useState<Record<string, boolean>>({});
  // Deck navigation state: start at last card, flip front/back per entity, retire only on confirmed full resolution
  const [deckIndex, setDeckIndex] = useState<number | null>(null);
  const [cardFace, setCardFace] = useState<Record<string, 'front' | 'back'>>({});
  const [retiredIds, setRetiredIds] = useState<Record<string, true>>({});
  const [lastRetiredStatus, setLastRetiredStatus] = useState<string | null>(null);
  // On-demand read-only full operations list per candidate (loaded only when opening "Ver operaciones")
  const [candidateOperations, setCandidateOperations] = useState<Record<string, CandidateOperation[]>>({});
  const [operationsLoading, setOperationsLoading] = useState<Record<string, boolean>>({});
  const [operationsErrors, setOperationsErrors] = useState<Record<string, string>>({});
  // Read-only provisional identity/activity hypothesis before identity confirmation
  const [provisionalIdentities, setProvisionalIdentities] = useState<Record<string, ProvisionalIdentitySuggestion>>({});
  const [provisionalLoading, setProvisionalLoading] = useState<Record<string, boolean>>({});
  const [provisionalErrors, setProvisionalErrors] = useState<Record<string, string>>({});
  // Per-entity local unlock from concept clarification step to account/save step (no writes)
  const [accountStepUnlocked, setAccountStepUnlocked] = useState<Record<string, boolean>>({});
  const [accountSuggesting, setAccountSuggesting] = useState<Record<string, boolean>>({});
  const [accountSuggestionErrors, setAccountSuggestionErrors] = useState<Record<string, string>>({});
  const [clarificationEvaluated, setClarificationEvaluated] = useState<Record<string, boolean>>({});
  const [clarificationHistory, setClarificationHistory] = useState<Record<string, string[]>>({});
  // Per-entity selected intent
  const [reviewGroup, setReviewGroup] = useState<Record<string, string>>({});
  const [prepared, setPrepared] = useState<{companyId: string; candidateId: string; context: ReviewedRuleContext} | null>(null);
  // Successful save per (candidate, reviewed group). The "Preparar regla" offer is keyed with the
  // same decisionKey as Fase 1's group decisions, so another group never inherits it.
  const [savedGroupDecisions, setSavedGroupDecisions] = useState<Record<string, true>>({});
  const [confirmedConcept, setConfirmedConcept] = useState<Record<string, string>>({});
  const [groupAccounts, setGroupAccounts] = useState<Record<string, string>>({});
  const [groupIntents, setGroupIntents] = useState<Record<string, string>>({});
  const [evidenceVersions, setEvidenceVersions] = useState<Record<string, number>>({});
  const candidateKey = (name: string) => JSON.stringify([companyId, name]);
  const decisionKey = (name: string, id: string) => JSON.stringify([companyId, name, id]);
  const [manualIntents, setIntentValues] = useState<Record<string, string>>({});
  // Per-entity selected GL account code
  const [manualCodes, setManualCodes] = useState<Record<string, string>>({});
  const [ruleDirections, setRuleDirections] = useState<Record<string, string>>({});

  function setGlAccountCodes(name: string, code: string) {
    setManualCodes(prev => ({ ...prev, [name]: code }));
    const inspected = reviewGroup[candidateKey(name)];
    if (inspected) setGroupAccounts(prev => ({ ...prev, [decisionKey(name, inspected)]: code }));
  }

  function knownDirection(profile?: EntityCandidate['directionProfile']): string {
    if (profile?.debitPct === 1 && profile.creditPct === 0) return 'debit';
    if (profile?.creditPct === 1 && profile.debitPct === 0) return 'credit';
    return '';
  }
  function ruleDirection(name: string): string {
    return ruleDirections[name] ?? knownDirection(candidates.find(candidate => candidate.id === name)?.directionProfile);
  }
  // Shared GL accounts list
  const [glAccounts, setGlAccounts] = useState<(GuidanceAccount & { isActive: boolean })[]>([]);
  const [accountCreationFlags, setAccountCreationFlags] = useState<Record<string, boolean>>({});
  const [glAccountsLoading, setGlAccountsLoading] = useState(false);
  const [glAccountsError, setGlAccountsError] = useState<string | null>(null);

  const abortControllers = useRef<Record<string, AbortController>>({});
  const [saveOutcomes, setSaveOutcomes] = useState<Record<string, SaveOutcome>>({});
  const savingNames = useRef(new Set<string>());
  const [freeRuleMode, setFreeRuleMode] = useState(false);
  const [rememberingKeys, setRememberingKeys] = useState<Record<string, boolean>>({});
  const [rememberedKeys, setRememberedKeys] = useState<Record<string, boolean>>({});
  // Per-entity verbose evidence disclosure: closed by default so the card shows only the suggestion.
  const [reviewDetailsOpen, setReviewDetailsOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!isOpen) setFreeRuleMode(false);
  }, [isOpen, companyId]);

  /* ── Fetch candidates ──────────────────────────────────────────────── */
  useEffect(() => {
    if (!companyId || !isOpen) return;

    let current = true;
    async function fetchData() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/learning/smart-classify?companyId=${companyId}`, { method: 'GET', headers: { 'x-locale': language } });
        if (res.ok) {
          const data = await res.json();
          if (current) {
            const loaded: EntityCandidate[] = data.data ?? [];
            setCandidates(loaded);
            setDeckIndex(loaded.length > 0 ? loaded.length - 1 : null);
          }
        } else {
          if (current) setError(t('learning.fetchError'));
        }
      } catch (err) {
        logger.error('Error loading entity onboarding data', { error: String(err) });
        if (current) setError(t('learning.loadError'));
      } finally {
        if (current) setLoading(false);
      }
    }

    async function fetchGlAccounts() {
      setGlAccountsLoading(true);
      setGlAccountsError(null);
      try {
        const res = await fetch(`/api/accounts?companyId=${companyId}`, { method: 'GET', headers: { 'x-locale': language } });
        if (res.ok) {
          const data = await res.json();
          if (current) setGlAccounts((data.accounts ?? []).filter((a: any) => a.isActive !== false && (a.companyId === undefined || a.companyId === companyId)));
        } else {
          if (current) setGlAccountsError(t('learning.accountsError'));
        }
      } catch {
        if (current) setGlAccountsError(t('learning.accountsError'));
      } finally {
        if (current) setGlAccountsLoading(false);
      }
    }

    fetchData();
    fetchGlAccounts();

    return () => {
      current = false;
      for (const controller of Object.values(abortControllers.current)) {
        controller.abort();
      }
      abortControllers.current = {};
      setEntityStates({});
      setSuggestions({});
      setSuggestionGroup({});
      setManualRoles({});
      setCustomRoleNames({});
      setDescriptions({});
      setEntityErrors({});
      setAiFailures({});
      setCreateRuleFlags({});
      setDeckIndex(null);
      setCardFace({});
      setRetiredIds({});
      setLastRetiredStatus(null);
      setCandidateOperations({});
      setOperationsLoading({});
      setOperationsErrors({});
      setProvisionalIdentities({});
      setProvisionalLoading({});
      setProvisionalErrors({});
      setAccountStepUnlocked({});
      setPrepared(null);
      setSavedGroupDecisions({});
      setReviewGroup({});
      setConfirmedConcept({});
      setGroupAccounts({});
      setGroupIntents({});
      setEvidenceVersions({});
      setIntentValues({});
      setManualCodes({});
      setRuleDirections({});
      setReviewDetailsOpen({});
      setGlAccounts([]);
      setAccountCreationFlags({});
      setSaveOutcomes({});
    };
  }, [companyId, isOpen, language, t]);

  // Deck contains only entities not yet retired after confirmed full resolution.
  // Server-side resolved entities (all groups confirmed with a valid account) never
  // come back as pending cards, no matter how many times the modal re-opens.
  const activeAccountIdsForDeck = new Set(
    glAccounts.filter((a) => a.isActive !== false && Boolean(a.id)).map((a) => a.id),
  );
  const serverResolvedIds = new Set(
    candidates
      .filter((candidate) => {
        const groups = candidate.movementGroups ?? [];
        if (!candidate.resolvedEntityId || groups.length === 0) return false;
        const byGroup = candidate.behaviorMeaningByGroupId ?? {};
        return groups.every((group) => {
          const res = byGroup[group.id];
          if (res?.status !== 'FOUND_CONFIRMED') return false;
          return Boolean(res.meaning.intent?.trim())
            && Boolean(res.meaning.glAccountId?.trim())
            && activeAccountIdsForDeck.has(res.meaning.glAccountId);
        });
      })
      .map((candidate) => candidate.id),
  );
  const remainingCandidates = candidates.filter((c) => !retiredIds[c.id] && !serverResolvedIds.has(c.id));
  const totalDeck = remainingCandidates.length;
  const resolvedDeckIndex =
    totalDeck === 0
      ? -1
      : deckIndex === null
        ? totalDeck - 1
        : Math.min(Math.max(deckIndex, 0), totalDeck - 1);
  const activeCandidate = resolvedDeckIndex >= 0 ? remainingCandidates[resolvedDeckIndex] : undefined;

  function outcomeMessage(outcome: SaveOutcome) {
    return t(outcome.requiresReview ? 'learning.relationshipNeedsReview'
      : outcome.ruleState === 'unchanged-inactive' ? 'learning.ruleSavedInactive'
        : outcome.ruleCreated ? 'learning.ruleSavedPending' : 'learning.relationshipSavedPending');
  }

  function handleSavedAction(name: string, createRule: boolean) {
    handleEnterManual(name, saveOutcomes[name]?.role);
    setCreateRuleFlags((prev) => ({ ...prev, [name]: createRule }));
  }

  // Derive the default from both read responses. Their arrival order must not
  // matter, and a user edit (including clearing the field) takes precedence.
  const glAccountCodes = { ...manualCodes };
  const intentValues = { ...manualIntents };
  function eligibleGuidance(candidate: EntityCandidate) {
    const guidance = suggestions[candidate.id]?.accountGuidance;
    if (!guidance?.account || guidance.needsClarification !== false || !guidance.intent || !TRANSACTION_INTENT_VALUES.includes(guidance.intent)) return;
    const matches = glAccounts.filter(a => a.code === guidance.account!.code);
    const account = matches[0];
    const direction = classifyDirection(candidate.directionProfile);
    if (matches.length !== 1 || !account.isActive || account.id !== guidance.account.id || direction === 'ambas'
      || (ruleDirections[candidate.id] && ruleDirections[candidate.id] !== direction)) return;
    if (guidance.intent === 'RENT_PAYMENT' && account.accountType !== (direction === 'credit' ? 'revenue' : 'expense')) return;
    return account;
  }
  for (const candidate of candidates) {
    const account = eligibleGuidance(candidate);
    if (account) {
      glAccountCodes[candidate.id] ??= account.code;
      const suggestedIntent = suggestions[candidate.id]?.accountGuidance?.intent;
      const isCreditCardLoanMismatch =
        suggestions[candidate.id]?.suggestedRole === 'TARJETA_CREDITO' &&
        suggestedIntent === 'LOAN_PAYMENT';
      if (suggestedIntent && !isCreditCardLoanMismatch) {
        intentValues[candidate.id] ??= suggestedIntent;
      }
    }
  }

  function saveLabel(name: string) {
    if (createRuleFlags[name]) return language === 'es' ? 'Guardar clasificación y borrador de regla (inactiva)' : 'Save classification and rule draft (inactive)';
    return language === 'es' ? 'Guardar clasificación' : 'Save classification';
  }

  // A suggestion computed from one group's reviewed movements belongs to that group only.
  function suggestionBelongsToActiveGroup(entityName: string, activeGroupId: string | undefined): boolean {
    const producedFor = suggestionGroup[entityName] ?? '';
    return !producedFor || producedFor === activeGroupId;
  }

  function accountGuidanceSection(candidate: EntityCandidate) {
    const name = candidate.id;
    const guidance = suggestionBelongsToActiveGroup(name, activeReviewGroup?.id) ? suggestions[name]?.accountGuidance : undefined;
    const hideConflictingLoanIntent =
      suggestions[name]?.suggestedRole === 'TARJETA_CREDITO' &&
      guidance?.intent === 'LOAN_PAYMENT';
    if (glAccountsLoading) return <p className="text-sm text-muted-foreground">{t('learning.loadingAccounts')}</p>;
    if (glAccountsError) return <p role="alert" className="text-sm text-destructive">{glAccountsError}</p>;
    return <EntityAccountGuidance
      key={`${companyId}:${name}:${ruleDirections[name] ?? ''}`}
      companyId={companyId}
      guidance={guidance?.account && !eligibleGuidance(candidate) ? { ...guidance, account: null, intent: null } : guidance} accounts={glAccounts} selectedCode={glAccountCodes[name] ?? ''}
      locale={language} rentReceipt={candidate.directionProfile.creditPct >= 0.85} t={t}
      clarification={descriptions[name] ?? ''}
      suggestedSubaccountName={candidate.canonicalName}
      hideIntentLabel={hideConflictingLoanIntent}
      onClarify={(value) => setDescriptions((prev) => ({ ...prev, [name]: value }))}
      onSelect={(code) => {
        setGlAccountCodes(name, code);
        if (guidance?.intent && !hideConflictingLoanIntent && eligibleGuidance(candidate)) {
          setIntentValues((prev) => ({ ...prev, [name]: guidance.intent! }));
        }
      }}
      onCreated={(account) => setGlAccounts((prev) => [...prev, { ...account, isActive: true }])}
      onBusyChange={(busy) => setAccountCreationFlags((prev) => ({ ...prev, [name]: busy }))}
    />;
  }

  /* ── State helpers ─────────────────────────────────────────────────── */
  function setState(name: string, state: EntityState) {
    setEntityStates((prev) => ({ ...prev, [name]: state }));
  }

  function getState(name: string): EntityState {
    return entityStates[name] ?? 'pending';
  }

  const invalidateSuggestion = useCallback((id: string) => {
    const previous = abortControllers.current[id];
    delete abortControllers.current[id];
    previous?.abort();
  }, []);

  /* ── AI suggest (State 1 → State 2 → State 3) ─────────────────────── */
  const handleAskAI = useCallback(async (candidate: EntityCandidate) => {
    const name = candidate.id;
    invalidateSuggestion(name);
    // Whole-entity suggestion supersedes any group-scoped one.
    setSuggestionGroup((prev) => ({ ...prev, [name]: '' }));

    setAccountStepUnlocked((prev) => ({ ...prev, [name]: false }));
    setAccountSuggestionErrors((prev) => ({ ...prev, [name]: '' }));
    setClarificationEvaluated((prev) => ({ ...prev, [name]: false }));
    setState(name, 'ai-loading');
    setEntityErrors((prev) => ({ ...prev, [name]: '' }));
    setAiFailures((prev) => ({ ...prev, [name]: undefined }));

    const controller = new AbortController();
    abortControllers.current[name] = controller;
    const isCurrent = () => abortControllers.current[name] === controller && !controller.signal.aborted;

    const confirmedGroupMeanings = extractConfirmedGroupMeanings(candidate, glAccounts);
    const movementPatternGroups =
      candidate.movementPatterns?.patterns
        .filter((p) => Array.isArray(p.groupIds) && p.groupIds.length >= 2)
        .map((p) => ({ patternId: p.patternId, groupIds: p.groupIds })) ?? [];
    const userClarification = (descriptions[name] ?? '').trim();
    const priorClarifications = clarificationHistory[name] ?? [];
    const combinedClarificationParts = userClarification
      ? [...priorClarifications.filter((p) => p.toLowerCase() !== userClarification.toLowerCase()), userClarification]
      : priorClarifications;
    const effectiveClarification = combinedClarificationParts.join(' — ');
    const hasDistinctClarification =
      effectiveClarification.length > 0 && effectiveClarification.toLowerCase() !== candidate.canonicalName.trim().toLowerCase();
    const body: Record<string, unknown> = {
      entityName: candidate.canonicalName,
      entityId: candidate.resolvedEntityId,
      description: descriptions[name] || candidate.canonicalName,
      companyId,
      directionProfile: candidate.directionProfile,
      sampleDescriptions: candidate.sampleDescriptions,
      occurrences: candidate.occurrences,
      manualRequest: true,
      ...(hasDistinctClarification ? { movementClarification: effectiveClarification } : {}),
      ...(candidate.movementGroups?.length ? { movementGroups: candidate.movementGroups } : {}),
      ...(movementPatternGroups.length > 0 ? { movementPatternGroups } : {}),
      ...(Object.keys(confirmedGroupMeanings).length > 0 ? { confirmedGroupMeanings } : {}),
    };
    if (suggestions[name]) {
      body.previousSuggestion = {
        role: suggestions[name].suggestedRole,
        explanation: suggestions[name].explanation,
      };
    }
    if (candidate.totalAmount) {
      body.totalAmount = { min: candidate.totalAmount, max: candidate.totalAmount };
    }

    try {
      const resp = await fetch('/api/learning/suggest-role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-locale': language },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        if (!isCurrent()) return;
        const failure: AIFailure = errBody.code === 'AI_NOT_CONFIGURED' ? 'not-configured' : 'unavailable';
        setAiFailures((prev) => ({ ...prev, [name]: failure }));
        setEntityErrors((prev) => ({
          ...prev,
          [name]: formatAiFailureMessage(errBody, failure, language, aiFailureCopy),
        }));
        setState(name, 'error');
        return;
      }

      const data = await resp.json();
      if (!isCurrent()) return;
      const returnedNeedsClarification = data.accountGuidance?.needsClarification === true;
      setCreateRuleFlags((prev) => ({ ...prev, [name]: false }));
      if (returnedNeedsClarification) {
        setManualCodes((prev) => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
        setIntentValues((prev) => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
        setAccountStepUnlocked((prev) => ({ ...prev, [name]: false }));
        if (hasDistinctClarification) {
          setClarificationEvaluated((prev) => ({ ...prev, [name]: true }));
        }
      }
      setSuggestions((prev) => ({
        ...prev,
        [name]: {
          suggestedRole: data.suggestedRole,
          confidence: data.confidenceAvailable === false ? null : readSuggestionConfidence(data.confidence).score,
          explanation: returnedNeedsClarification && hasDistinctClarification
            ? (data.accountGuidance?.reason?.trim() || '')
            : data.explanation,
          isNewRole: data.isNewRole ?? false,
          roleSource: data.roleSource ?? 'BASE_ROLE',
          accountGuidance: data.accountGuidance,
          confirmedRelationship: data.confirmedRelationship,
          relationshipConflict: data.relationshipConflict,
          groupInterpretations: Array.isArray(data.groupInterpretations) ? data.groupInterpretations : undefined,
          patternInterpretations: returnedNeedsClarification && hasDistinctClarification
            ? undefined
            : Array.isArray(data.patternInterpretations) ? data.patternInterpretations : undefined,
        },
      }));
      setState(name, 'suggestion');
    } catch (err) {
      if (!isCurrent()) return;
      logger.error('AI suggest error', { name, error: String(err) });
      setAiFailures((prev) => ({ ...prev, [name]: 'unavailable' }));
      setEntityErrors((prev) => ({ ...prev, [name]: aiFailureCopy.unavailable }));
      setState(name, 'error');
    } finally {
      if (abortControllers.current[name] === controller) delete abortControllers.current[name];
    }
  }, [companyId, descriptions, clarificationHistory, glAccounts, invalidateSuggestion, suggestions, language, aiFailureCopy]);

  /* ── Suggest account from user clarification + reviewed movements (read-only, never changes entity identity) ── */
  const handleSuggestAccount = useCallback(async (candidate: EntityCandidate, activeGroup?: EntityMovementGroup) => {
    const name = candidate.id;
    const rawClarification = (descriptions[name] ?? '').trim();
    if (!rawClarification) return;

    const prior = clarificationHistory[name] ?? [];
    const nextHistory = prior.some((p) => p.toLowerCase() === rawClarification.toLowerCase())
      ? prior
      : [...prior, rawClarification].slice(-4);
    const clarification = nextHistory.join(' — ');
    setClarificationHistory((prev) => ({ ...prev, [name]: nextHistory }));

    invalidateSuggestion(name);
    setAccountSuggesting((prev) => ({ ...prev, [name]: true }));
    setAccountSuggestionErrors((prev) => ({ ...prev, [name]: '' }));

    const controller = new AbortController();
    abortControllers.current[name] = controller;
    const isCurrent = () => abortControllers.current[name] === controller && !controller.signal.aborted;

    const reviewedGroups = activeGroup ? [activeGroup] : (candidate.movementGroups ?? []);
    const activeSamples = activeGroup
      ? [...new Set([
          activeGroup.description,
          ...activeGroup.members.map((m) => m.description).filter((d): d is string => Boolean(d?.trim())),
        ].filter(Boolean))]
      : [];
    const reviewedSamples = activeSamples.length > 0 ? activeSamples : candidate.sampleDescriptions;
    const reviewedDirectionProfile =
      activeGroup?.direction === 'debit'
        ? { debitPct: 1, creditPct: 0 }
        : activeGroup?.direction === 'credit'
          ? { debitPct: 0, creditPct: 1 }
          : candidate.directionProfile;

    const prevSuggestion = suggestions[name];
    const body: Record<string, unknown> = {
      entityName: candidate.canonicalName,
      entityId: candidate.resolvedEntityId,
      description: candidate.canonicalName,
      movementClarification: clarification,
      accountSuggestionOnly: true,
      manualRequest: true,
      companyId,
      directionProfile: reviewedDirectionProfile,
      sampleDescriptions: reviewedSamples,
      occurrences: activeGroup ? activeGroup.occurrences : candidate.occurrences,
      ...(reviewedGroups.length > 0 ? { movementGroups: reviewedGroups } : {}),
    };
    if (prevSuggestion) {
      body.previousSuggestion = {
        role: prevSuggestion.suggestedRole,
        explanation: prevSuggestion.explanation,
      };
    }

    try {
      const resp = await fetch('/api/learning/suggest-role', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-locale': language },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!resp.ok) {
        const errBody = await resp.json().catch(() => ({}));
        if (!isCurrent()) return;
        const failure: AIFailure = errBody.code === 'AI_NOT_CONFIGURED' ? 'not-configured' : 'unavailable';
        setAccountSuggestionErrors((prev) => ({
          ...prev,
          [name]: formatAiFailureMessage(errBody, failure, language, aiFailureCopy),
        }));
        return;
      }

      const data = await resp.json();
      if (!isCurrent()) return;
      const nextGuidance = data.accountGuidance as AccountGuidance | undefined;
      const resolvedAccount =
        nextGuidance && nextGuidance.needsClarification === false && nextGuidance.account
          ? nextGuidance.account
          : null;

      setClarificationEvaluated((prev) => ({ ...prev, [name]: true }));
      // The reviewed movements of this group produced this guidance.
      setSuggestionGroup((prev) => ({ ...prev, [name]: activeGroup ? activeGroup.id : '' }));
      setSuggestions((prev) => {
        const existing = prev[name];
        return {
          ...prev,
          [name]: {
            suggestedRole: existing?.suggestedRole ?? data.suggestedRole,
            confidence: existing?.confidence ?? (data.confidenceAvailable === false ? null : readSuggestionConfidence(data.confidence).score),
            explanation: nextGuidance?.needsClarification
              ? (nextGuidance.reason?.trim() || '')
              : (nextGuidance?.reason?.trim() || data.explanation || existing?.explanation || ''),
            isNewRole: existing?.isNewRole ?? (data.isNewRole ?? false),
            roleSource: existing?.roleSource ?? (data.roleSource ?? 'BASE_ROLE'),
            accountGuidance: nextGuidance,
            confirmedRelationship: existing?.confirmedRelationship ?? data.confirmedRelationship,
            relationshipConflict: existing?.relationshipConflict ?? data.relationshipConflict,
            groupInterpretations: Array.isArray(data.groupInterpretations) ? data.groupInterpretations : existing?.groupInterpretations,
            patternInterpretations: undefined,
          },
        };
      });

      if (resolvedAccount) {
        setManualCodes((prev) => ({ ...prev, [name]: resolvedAccount.code }));
        if (activeGroup) {
          setGroupAccounts((prev) => ({ ...prev, [decisionKey(name, activeGroup.id)]: resolvedAccount.code }));
        }
        if (nextGuidance?.intent && TRANSACTION_INTENT_VALUES.includes(nextGuidance.intent)) {
          setIntentValues((prev) => ({ ...prev, [name]: nextGuidance.intent! }));
        }
        setAccountStepUnlocked((prev) => ({ ...prev, [name]: true }));
      } else {
        setManualCodes((prev) => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
        setIntentValues((prev) => {
          const next = { ...prev };
          delete next[name];
          return next;
        });
        // The user explicitly asked for a suggestion and none could be proposed:
        // unlock the account step with nothing preselected instead of leaving
        // them stuck on the concept step (no preselection = fail-closed kept).
        // When the AI still has a concrete question to ask, the conversation
        // continues on the concept step instead — EXCEPT the direction-conflict
        // case, whose "question" is really a pick-the-account instruction.
        const stillHasQuestion = Boolean(nextGuidance?.question?.trim()) && !nextGuidance?.requiresManualAccountPick;
        setAccountStepUnlocked((prev) => ({ ...prev, [name]: !stillHasQuestion }));
      }
    } catch (err) {
      if (!isCurrent()) return;
      logger.error('Account suggestion error', { name, error: String(err) });
      setAccountSuggestionErrors((prev) => ({ ...prev, [name]: aiFailureCopy.unavailable }));
    } finally {
      if (abortControllers.current[name] === controller) {
        delete abortControllers.current[name];
        // Only the current request owns the loading state: an invalidated request
        // (group switch, deck navigation) must not touch the card it no longer feeds.
        setAccountSuggesting((prev) => ({ ...prev, [name]: false }));
      }
    }
  }, [companyId, descriptions, clarificationHistory, invalidateSuggestion, suggestions, language, aiFailureCopy]);

  /* ── Assign immediately (State 3 → saved) ──────────────────────────── */
  async function handleAssign(
    name: string,
    role: string,
    userDescription?: string,
    extra?: { createRule?: boolean; intent?: string; glAccountCode?: string },
  ) {
    const candidate = candidates.find(item => item.id === name);
    if (!candidate?.resolvedEntityId || candidate.identityStatus !== 'KNOWN') return;
    if (savingNames.current.has(name) || getState(name) === 'saved') return;
    const direction = ruleDirection(name);
    if (extra?.createRule && direction !== 'debit' && direction !== 'credit') return;
    invalidateSuggestion(name);
    savingNames.current.add(name);
    const previousState = getState(name);
    setState(name, 'saving');
    setEntityErrors((prev) => ({ ...prev, [name]: '' }));

    try {
      // The name role established for this candidate travels with the confirmation,
      // translated to the persisted enum; an absent or unrecognised role is omitted.
      // Only a definite role states a confirmed meaning: MIXED and UNKNOWN describe the
      // description's ambiguity, so sending them would fragment rules for no benefit.
      // Rules stored before the column existed keep a null role, so a confirmation that
      // sends no role still matches them.
      const candidateNameRole = persistedObservedNameRole(provisionalIdentities[name]?.nameRole);
      const observedNameRole = candidateNameRole === 'PAYER' || candidateNameRole === 'PAYEE'
        || candidateNameRole === 'MENTIONED_ONLY'
        ? candidateNameRole
        : null;
      const body: Record<string, unknown> = {
        companyId,
        pattern: candidate.canonicalName,
        userInput: candidate.canonicalName,
        entityId: candidate.resolvedEntityId,
        role,
        createRule: extra?.createRule ?? false,
        ...(observedNameRole ? { observedNameRole } : {}),
        ...(extra?.createRule ? { transactionDirection: direction } : {}),
        ...((userDescription || descriptions[name]?.trim()) ? { userDescription: userDescription || descriptions[name]?.trim() } : {}),
        ...(extra?.intent ? { intent: extra.intent } : {}),
        ...(extra?.glAccountCode ? { glAccountCode: extra.glAccountCode } : {}),
      };

      const res = await fetch('/api/learning/classify-entity', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-locale': language },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        const result = await res.json();
        const requiresReview = result.requiresReview === true || Boolean(result.warning)
          || (extra?.createRule === true && result.ruleCreated !== true
            && (result.ruleState === undefined || result.ruleState === 'created-inactive'));
        const outcome: SaveOutcome = {
          role,
          ruleCreated: result.ruleCreated === true && !requiresReview,
          requiresReview,
          ...(isReportedRuleState(result.ruleState) ? { ruleState: result.ruleState } : {}),
          ...(typeof result.warning === 'string' ? { warning: result.warning } : {}),
          ...(extra?.intent ? { intent: extra.intent } : {}),
          ...(extra?.glAccountCode ? { glAccountCode: extra.glAccountCode } : {}),
        };
        setSaveOutcomes((prev) => ({ ...prev, [name]: outcome }));
        setState(name, 'saved');
        // A successful save belongs to the reviewed group on screen, never to the whole entity.
        const savedGroupId = reviewGroup[candidateKey(name)] ?? activeReviewGroup?.id;
        const savedIntent = extra?.intent;
        if (savedGroupId) {
          setSavedGroupDecisions((prev) => ({ ...prev, [decisionKey(name, savedGroupId)]: true }));
          if (savedIntent) {
            const groupIntentKey = decisionKey(name, savedGroupId);
            setGroupIntents((prev) => ({ ...prev, [groupIntentKey]: savedIntent }));
          }
        }
        const resolution = evaluateCandidateResolution(candidate, outcome, glAccounts, language === 'es');
        if (resolution.complete) {
          setRetiredIds((prev) => ({ ...prev, [name]: true }));
          setLastRetiredStatus(outcomeMessage(outcome));
        }
        if (requiresReview) toast.warning(outcomeMessage(outcome));
        else toast.success(outcomeMessage(outcome));
        if (onComplete) onComplete();
      } else {
        setEntityErrors((prev) => ({ ...prev, [name]: t(res.status === 409 ? 'learning.conflictError' : 'learning.loadError') }));
        setState(name, previousState);
      }
    } catch (err) {
      logger.error('Assign error', { name, error: String(err) });
      setEntityErrors((prev) => ({ ...prev, [name]: t('learning.loadError') }));
      setState(name, previousState);
    } finally {
      savingNames.current.delete(name);
    }
  }

  /* ── Discard suggestion (State 3 → State 1) ────────────────────────── */
  function handleDiscard(name: string) {
    invalidateSuggestion(name);
    // Hide the proposal, but retain it as context for this entity's next request.
    setState(name, 'pending');
    setAccountStepUnlocked((prev) => ({ ...prev, [name]: false }));
    setClarificationHistory((prev) => {
      const next = { ...prev };
      delete next[name];
      return next;
    });
  }

  /* ── Enter manual mode (State 1 or 3 → State 6) ───────────────────── */
  function handleEnterManual(name: string, prefillRole?: string) {
    invalidateSuggestion(name);
    const role = prefillRole || manualRoles[name] || candidates.find((c) => c.id === name)?.existingRelationship?.role;
    if (role) {
      const isBaseRole = ACTOR_ROLES.some((baseRole) => baseRole === role);
      setManualRoles((prev) => ({ ...prev, [name]: isBaseRole ? role : CUSTOM_ROLE }));
      if (!isBaseRole) setCustomRoleNames((prev) => ({ ...prev, [name]: role }));
    }
    setState(name, 'manual');
  }

  /* ── Manual assign: AI re-suggestion (State 6 → State 2 → State 3) ── */
  async function handleManualAssign(name: string) {
    const role = manualRoles[name];
    if (!role) return;
    if (role === 'OTRO') {
      const desc = descriptions[name]?.trim();
      if (!desc || desc.length < 5) return;
      const candidate = candidates.find((c) => c.id === name);
      if (candidate) {
        await handleAskAI(candidate);
      }
      return;
    }
    if (role === CUSTOM_ROLE) {
      const customName = customRoleNames[name]?.trim().toUpperCase();
      if (!customName || customName.length < 2) return;
      await handleAssign(name, customName, undefined, {
        createRule: createRuleFlags[name],
        intent: intentValues[name],
        glAccountCode: glAccountCodes[name],
      });
      return;
    }
    await handleAssign(name, role, undefined, {
      createRule: createRuleFlags[name],
      intent: intentValues[name],
      glAccountCode: glAccountCodes[name],
    });
  }

  /* ── Assign OTRO directly without AI (State 6 → saved) ────────────── */
  function handleAssignOtro(name: string) {
    const desc = descriptions[name]?.trim();
    if (!desc || desc.length < 5) return;
    handleAssign(name, 'OTRO', desc);
  }

  /* ── Remember meaning explicitly (POST /api/company-knowledge/confirm-meaning) ─ */
  async function handleRememberMeaning(
    candidate: EntityCandidate,
    group: EntityMovementGroup,
    intent: string,
    glAccount: GuidanceAccount & { isActive: boolean },
    key: string,
  ) {
    if (!candidate.resolvedEntityId || candidate.identityStatus !== 'KNOWN') return;
    if (!group.complete || (group.direction !== 'debit' && group.direction !== 'credit')) return;
    if (!group.bankAccountId || !group.description.trim()) return;
    const transactionIds = group.members
      .map((member) => member.transactionId)
      .filter((id): id is string => Boolean(id));
    const observedDescriptions = Array.from(
      new Set(group.members.map((member) => member.description).filter(Boolean)),
    );
    if (transactionIds.length === 0 && observedDescriptions.length === 0) return;

    setRememberingKeys((prev) => ({ ...prev, [key]: true }));
    try {
      const res = await fetch('/api/company-knowledge/confirm-meaning', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-company-id': companyId,
          'x-locale': language,
        },
        body: JSON.stringify({
          entityId: candidate.resolvedEntityId,
          direction: group.direction,
          intent,
          scope: { level: 'bank_account', bankAccountId: group.bankAccountId },
          criteria: [{ field: 'description', operator: 'equals', value: group.description.trim() }],
          glAccountId: glAccount.id,
          evidence: {
            transactionIds,
            observedDescriptions,
            movementGroupId: group.id,
          },
        }),
      });
      if (res.ok) {
        const data = (await res.json()) as { itemId?: string; behaviorId?: string };
        const rememberedEntry: BehaviorMeaningEntry = {
          itemId: data.itemId ?? key,
          behaviorId: data.behaviorId ?? group.id,
          intent,
          direction: group.direction,
          scope: { level: 'bank_account', bankAccountId: group.bankAccountId },
          criteria: [{ field: 'description', operator: 'equals', value: group.description.trim() }],
          glAccountId: glAccount.id,
          evidence: {
            transactionIds,
            observedDescriptions,
            movementGroupId: group.id,
          },
          confidence: 'certain',
        };
        const updatedCandidate: EntityCandidate = {
          ...candidate,
          behaviorMeaningByGroupId: {
            ...(candidate.behaviorMeaningByGroupId ?? {}),
            [group.id]: { status: 'FOUND_CONFIRMED', meaning: rememberedEntry },
          },
        };
        setCandidates((prev) =>
          prev.map((item) => (item.id === candidate.id ? updatedCandidate : item)),
        );
        setRememberedKeys((prev) => ({ ...prev, [key]: true }));
        setSavedGroupDecisions((prev) => ({ ...prev, [key]: true }));
        // The group's chosen intent belongs to that group: keep it on the same per-group
        // record the reviewed rule reads, so switching groups never loses it.
        setGroupIntents((prev) => ({ ...prev, [key]: intent }));
        // Keep reviewing the group whose decision was just saved: moving to a sibling group is
        // the user's choice, and the saved account never leaks into that sibling's card.
        setReviewGroup((prev) => ({ ...prev, [candidateKey(candidate.id)]: group.id }));
        const resolution = evaluateCandidateResolution(
          updatedCandidate,
          saveOutcomes[candidate.id],
          glAccounts,
          language === 'es',
        );
        if (resolution.complete) {
          setRetiredIds((prev) => ({ ...prev, [candidate.id]: true }));
          setLastRetiredStatus(t('learning.meaningRememberedSuccess'));
        }
        toast.success(t('learning.meaningRememberedSuccess'));
      } else {
        const errBody = (await res.json().catch(() => null)) as { error?: string } | null;
        toast.error(errBody?.error ?? t('learning.meaningRememberFailed'));
      }
    } catch (err) {
      logger.error('Remember meaning error', { candidateId: candidate.id, error: String(err) });
      toast.error(t('learning.meaningRememberFailed'));
    } finally {
      setRememberingKeys((prev) => ({ ...prev, [key]: false }));
    }
  }

  const handleAnalyzePendingIdentity = useCallback(
    async (target: EntityCandidate) => {
      const targetId = target.id;
      if (provisionalLoading[targetId]) return;
      setProvisionalLoading((prev) => ({ ...prev, [targetId]: true }));
      setProvisionalErrors((prev) => ({ ...prev, [targetId]: '' }));
      try {
        const resp = await fetch('/api/learning/suggest-role', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-locale': language },
          body: JSON.stringify({
            candidateId: targetId,
            pendingIdentityAnalysis: true,
            entityName: target.canonicalName,
            description: descriptions[targetId]?.trim() || target.canonicalName,
            companyId,
            directionProfile: target.directionProfile,
            sampleDescriptions: target.sampleDescriptions,
            occurrences: target.occurrences,
            manualRequest: true,
          }),
        });
        if (!resp.ok) {
          const errBody = await resp.json().catch(() => ({}));
          const failure: AIFailure = errBody.code === 'AI_NOT_CONFIGURED' ? 'not-configured' : 'unavailable';
          setProvisionalErrors((prev) => ({
            ...prev,
            [targetId]: formatAiFailureMessage(errBody, failure, language, aiFailureCopy),
          }));
          return;
        }
        const data = (await resp.json()) as { provisionalIdentity?: ProvisionalIdentitySuggestion };
        if (data.provisionalIdentity?.whatItAppearsToBe && data.provisionalIdentity?.why) {
          setProvisionalIdentities((prev) => ({ ...prev, [targetId]: data.provisionalIdentity! }));
        }
      } catch {
        setProvisionalErrors((prev) => ({ ...prev, [targetId]: aiFailureCopy.unavailable }));
      } finally {
        setProvisionalLoading((prev) => ({ ...prev, [targetId]: false }));
      }
    },
    [aiFailureCopy, companyId, descriptions, language, provisionalLoading],
  );

  const handleOpenOperations = useCallback(
    async (target: EntityCandidate) => {
      const targetId = target.id;
      setCardFace((prev) => ({ ...prev, [targetId]: 'back' }));
      const hasCompleteGroups =
        Array.isArray(target.movementGroups) &&
        target.movementGroups.length > 0 &&
        target.movementGroups.reduce(
          (sum, g) => sum + (g.members?.length || g.occurrences || 0),
          0,
        ) >= target.occurrences;
      if (hasCompleteGroups || candidateOperations[targetId] || operationsLoading[targetId]) {
        return;
      }

      setOperationsLoading((prev) => ({ ...prev, [targetId]: true }));
      setOperationsErrors((prev) => ({ ...prev, [targetId]: '' }));
      try {
        const res = await fetch(
          `/api/learning/smart-classify?companyId=${encodeURIComponent(companyId)}&candidateId=${encodeURIComponent(targetId)}`,
          { method: 'GET', headers: { 'x-locale': language } },
        );
        if (!res.ok) {
          setOperationsErrors((prev) => ({
            ...prev,
            [targetId]:
              language === 'es'
                ? 'No se pudo cargar el listado completo de operaciones.'
                : 'Could not load the full operations list.',
          }));
          return;
        }
        const data = (await res.json()) as { operations?: unknown };
        if (Array.isArray(data.operations)) {
          const validOps = data.operations.filter(
            (item): item is CandidateOperation =>
              Boolean(item && typeof item === 'object' && typeof (item as CandidateOperation).transactionId === 'string'),
          );
          setCandidateOperations((prev) => ({ ...prev, [targetId]: validOps }));
        }
      } catch {
        setOperationsErrors((prev) => ({
          ...prev,
          [targetId]:
            language === 'es'
              ? 'No se pudo cargar el listado completo de operaciones.'
              : 'Could not load the full operations list.',
        }));
      } finally {
        setOperationsLoading((prev) => ({ ...prev, [targetId]: false }));
      }
    },
    [candidateOperations, companyId, language, operationsLoading],
  );

  /* ── Loading spinner state ─────────────────────────────────────────── */
  if (!isOpen) return null;

  const es = language === 'es';
  const candidate = activeCandidate;
  const name = candidate?.id ?? '';
  const identityReady = Boolean(candidate && candidate.identityStatus === 'KNOWN' && candidate.resolvedEntityId);
  const state = name ? getState(name) : 'pending';
  const suggestion = name ? suggestions[name] : undefined;
  const manualRole = name ? (manualRoles[name] ?? '') : '';
  const desc = name ? (descriptions[name] ?? '') : '';
  const customName = name ? (customRoleNames[name] ?? '') : '';
  const entityError = name ? entityErrors[name] : undefined;
  const isOtro = manualRole === 'OTRO';
  const isCustom = manualRole === CUSTOM_ROLE;
  const hasSuggestedPatterns = Boolean(candidate?.movementPatterns?.patterns.length);
  const hasOperations = Boolean(candidate?.movementGroups?.length || candidate?.sampleDescriptions?.length);
  const face = name ? (cardFace[name] ?? 'front') : 'front';
  const resolutionStatus = candidate
    ? evaluateCandidateResolution(candidate, saveOutcomes[name], glAccounts, es)
    : { complete: false, partial: false, reason: null };
  const behindCount = Math.max(0, totalDeck - 1);
  const visibleEdges = Math.min(behindCount, 4);

  const primaryPatternInterp = hasSuggestedPatterns
    ? suggestion?.patternInterpretations?.find(
        (item) => Boolean(item.whatItRepresents.trim() && item.evidence.trim()),
      )
    : undefined;
  const primaryPatternQuestion = primaryPatternInterp?.confirmationQuestion?.trim() || null;
  const frontUnmatchedCount = candidate?.movementPatterns?.unmatchedGroups.length ?? 0;
  const frontClarificationExplanation =
    primaryPatternInterp?.whatItRepresents.trim() ||
    suggestion?.explanation?.trim() ||
    '';
  const frontClarificationQuestion =
    (name && clarificationEvaluated[name] ? suggestion?.accountGuidance?.question : null) ||
    primaryPatternQuestion ||
    suggestion?.accountGuidance?.question ||
    t('learning.accountGuidance.clarification');
  const requiresConceptClarification = Boolean(
    candidate &&
      state === 'suggestion' &&
      suggestion &&
      !eligibleGuidance(candidate) &&
      (suggestion.accountGuidance?.needsClarification === true ||
        Boolean(primaryPatternQuestion)),
  );
  const inConceptStep = Boolean(requiresConceptClarification && name && !accountStepUnlocked[name]);
  const explicitGroup = candidate?.movementGroups?.find(item => item.id === reviewGroup[candidateKey(name)]);
  const activeReviewGroup =
    explicitGroup ??
    (candidate?.movementGroups && candidate.movementGroups.length > 0
      ? (candidate.movementGroups.find(
          (item) => candidate.behaviorMeaningByGroupId?.[item.id]?.status !== 'FOUND_CONFIRMED',
        ) ?? candidate.movementGroups[0])
      : undefined);
  // A group-scoped suggestion must not preselect a sibling group: only what this group
  // stored for itself survives the switch.
  if (!suggestionBelongsToActiveGroup(name, activeReviewGroup?.id)) {
    if (!manualCodes[name]) delete glAccountCodes[name];
    if (!manualIntents[name]) delete intentValues[name];
  }
  // A suggestion asked for one group's movements belongs to that group: leaving it must
  // drop that request and its loading state. A whole-entity suggestion is not affected.
  function abandonGroupScopedSuggestion(entityName: string) {
    if (!entityName || !accountSuggesting[entityName]) return;
    invalidateSuggestion(entityName);
    setAccountSuggesting((prev) => ({ ...prev, [entityName]: false }));
  }
  // Each reviewed group keeps its own decision: leaving a group stores what it had and
  // entering another one restores (or clears) only that group's own decision.
  function selectReviewGroup(targetGroupId: string) {
    const currentGroupId = reviewGroup[candidateKey(name)] ?? activeReviewGroup?.id;
    abandonGroupScopedSuggestion(name);
    if (currentGroupId && currentGroupId !== targetGroupId) {
      const currentKey = decisionKey(name, currentGroupId);
      const targetKey = decisionKey(name, targetGroupId);
      const currentCode = manualCodes[name];
      const currentIntent = manualIntents[name];
      const targetCode = groupAccounts[targetKey];
      const targetIntent = groupIntents[targetKey];
      setGroupAccounts((prev) => {
        const next = { ...prev };
        if (currentCode) next[currentKey] = currentCode;
        else delete next[currentKey];
        return next;
      });
      setGroupIntents((prev) => {
        const next = { ...prev };
        if (currentIntent) next[currentKey] = currentIntent;
        else delete next[currentKey];
        return next;
      });
      setManualCodes((prev) => {
        const next = { ...prev };
        if (targetCode) next[name] = targetCode;
        else delete next[name];
        return next;
      });
      setIntentValues((prev) => {
        const next = { ...prev };
        if (targetIntent) next[name] = targetIntent;
        else delete next[name];
        return next;
      });
    }
    setReviewGroup((prev) => ({ ...prev, [candidateKey(name)]: targetGroupId }));
  }
  const group = explicitGroup;
  const key = group ? decisionKey(name, group.id) : '';
  const activeGroupKey = activeReviewGroup ? decisionKey(name, activeReviewGroup.id) : '';
  // The active group's own confirmed concept (the explicit group whenever one is selected).
  const concept =
    activeReviewGroup && confirmedConcept[activeGroupKey] === intentValues[name]
      ? confirmedConcept[activeGroupKey]
      : undefined;
  const activeGroupSaved = Boolean(activeGroupKey && savedGroupDecisions[activeGroupKey]);
  const useGroupScopedSave = Boolean(
    candidate &&
      !createRuleFlags[name] &&
      activeReviewGroup?.complete &&
      (activeReviewGroup.direction === 'debit' || activeReviewGroup.direction === 'credit') &&
      activeReviewGroup.bankAccountId &&
      activeReviewGroup.description.trim() &&
      activeReviewGroup.members.some((m) => Boolean(m.transactionId) || Boolean(m.description)),
  );
  const matchedGroupAccount = useGroupScopedSave
    ? glAccounts.find((a) => a.code === glAccountCodes[name])
    : undefined;
  const groupSaveDisabled =
    accountCreationFlags[name] ||
    Boolean(activeGroupKey && rememberingKeys[activeGroupKey]) ||
    (useGroupScopedSave
      ? !intentValues[name] || !matchedGroupAccount
      : (createRuleFlags[name] ?? false) &&
        (!intentValues[name] || !glAccountCodes[name] || !ruleDirection(name)));
  const isPreparedCard = Boolean(
    candidate &&
      identityReady &&
      activeReviewGroup &&
      prepared?.companyId === companyId &&
      prepared.candidateId === name &&
      prepared.context.entityId === candidate.resolvedEntityId &&
      prepared.context.group.id === activeReviewGroup.id,
  );
  const directionLabel = (() => {
    if (!candidate) return '';
    const profile = classifyDirection(candidate.directionProfile);
    if (profile === 'credit') return es ? 'Principalmente entradas' : 'Mostly inflows';
    if (profile === 'debit') return es ? 'Principalmente salidas' : 'Mostly outflows';
    if (!candidate.directionProfile.creditPct && !candidate.directionProfile.debitPct) return es ? 'Sin dirección' : 'Direction unknown';
    return es ? 'Entradas y salidas' : 'Inflows and outflows';
  })();

  const supportingGroupIds = new Set(
    candidate?.movementPatterns?.patterns.flatMap((p) => p.groupIds) ?? [],
  );
  const supportingGroups = hasSuggestedPatterns
    ? (candidate?.movementGroups ?? []).filter((g) => supportingGroupIds.has(g.id))
    : (candidate?.movementGroups ?? []);
  const excludedGroups = hasSuggestedPatterns
    ? (candidate?.movementGroups ?? []).filter((g) => !supportingGroupIds.has(g.id))
    : [];
  const announcedOperationsCount = candidate?.occurrences ?? 0;
  const loadedOperations = name && candidateOperations[name] ? sortOperationsByDate(candidateOperations[name]) : null;
  const isLoadingOperations = Boolean(name && operationsLoading[name]);
  const operationsError = name ? operationsErrors[name] : '';
  const groupOperationsCount = (candidate?.movementGroups ?? []).reduce(
    (sum, item) => sum + (item.members?.length || item.occurrences || 0),
    0,
  );
  const shownOperationsCount = loadedOperations
    ? loadedOperations.length
    : groupOperationsCount > 0
      ? groupOperationsCount
      : (candidate?.sampleDescriptions?.length ?? 0);
  const isPartialOperationsList =
    !isLoadingOperations &&
    announcedOperationsCount > 0 &&
    shownOperationsCount < announcedOperationsCount;
  const backHeaderTitle =
    hasSuggestedPatterns && identityReady && state === 'suggestion'
      ? es
        ? 'Operaciones de respaldo y movimientos separados'
        : 'Supporting operations and separated movements'
      : es
        ? 'Operaciones de la entidad'
        : 'Entity operations';

  // Verbose evidence (provisional interpretation, confirmed memory, per-group interpretations)
  // collapses behind one closed disclosure per card; the default view keeps only the suggestion.
  const frontPatternsSummary =
    candidate && hasSuggestedPatterns && candidate.movementPatterns && !inConceptStep
      ? candidate.movementPatterns
      : null;
  const frontGroupInterpretations =
    candidate && !hasSuggestedPatterns && !inConceptStep
      ? state === 'suggestion' && suggestion?.groupInterpretations?.length
        ? suggestion.groupInterpretations
        : state === 'error' && candidate.movementGroups?.length
          ? buildFallbackGroupInterpretations(
              candidate.movementGroups,
              extractConfirmedGroupMeanings(candidate, glAccounts),
              es ? 'es' : 'en',
            )
          : null
      : null;
  const frontBehaviorMemoryVisible = Boolean(identityReady && candidate && hasVisibleBehaviorMemory(candidate));
  const hasReviewDetails = Boolean(
    frontPatternsSummary || frontBehaviorMemoryVisible || frontGroupInterpretations?.length,
  );
  const reviewDetailsVisible = Boolean(name && reviewDetailsOpen[name]);

  const renderSelectableGroup = (item: EntityMovementGroup) => (
    <div
      key={decisionKey(name, item.id)}
      onClickCapture={event => {
        if (!(event.target instanceof Element) || !event.target.closest('button') || group?.id === item.id) return;
        if (group) setEvidenceVersions(prev => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }));
        selectReviewGroup(item.id);
      }}
    >
      <EntityMovementGroups
        key={evidenceVersions[decisionKey(name, item.id)] ?? 0}
        groups={[item]}
        locale={language}
        compact
      />
    </div>
  );

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="w-[95vw] sm:max-w-3xl lg:max-w-4xl max-h-[90vh] overflow-hidden flex flex-col border-border bg-background">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <DialogTitle className="flex items-center gap-2">
              {t('learning.reviewMovementsTitle')}
              {!freeRuleMode && remainingCandidates.length > 0 && (
                <span data-testid="pending-count" className="text-xs font-normal text-muted-foreground bg-muted px-2 py-0.5 rounded-full">
                  {remainingCandidates.length}
                </span>
              )}
            </DialogTitle>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid={freeRuleMode ? 'back-to-review-movements-btn' : 'open-free-rule-builder-btn'}
              onClick={() => setFreeRuleMode((prev) => !prev)}
            >
              {t(freeRuleMode ? 'learning.backToReviewMovements' : 'learning.freeRuleModeAction')}
            </Button>
          </div>
          <DialogDescription>{t('learning.reviewMovementsDesc')}</DialogDescription>
        </DialogHeader>

        {freeRuleMode ? (
          <div className="flex-1 overflow-y-auto pr-1" data-testid="free-rule-builder-panel">
            <ConversationalRuleBuilder
              companyId={companyId}
              onComplete={() => setFreeRuleMode(false)}
            />
          </div>
        ) : (
        <>
        {error && (
          <div className="flex items-center gap-2 p-3 text-sm bg-red-50 dark:bg-red-950 text-red-700 dark:text-red-300 rounded-md">
            <AlertCircle className="h-4 w-4 shrink-0" />
            {error}
          </div>
        )}

        {loading ? (
          <div className="flex justify-center py-12">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        ) : !candidate ? (
          <div className="py-12 text-center text-muted-foreground space-y-2" data-testid="deck-empty-state">
            {lastRetiredStatus && (
              <p role="status" className="text-sm text-success-text">
                {lastRetiredStatus}
              </p>
            )}
            <CheckCircle2 className="h-8 w-8 mx-auto text-success-text" />
            <p className="text-base font-medium text-foreground">
              {language === 'es' ? 'No quedan entidades pendientes' : 'No pending entities remaining'}
            </p>
            <p className="text-xs">{t('learning.allClassified')}</p>
            <p className="text-xs">{t('learning.noPendingEntities')}</p>
          </div>
        ) : (
            <div className="flex-1 flex flex-col min-h-0 space-y-3">
              {lastRetiredStatus && (
                <p role="status" className="text-xs px-3 py-1.5 rounded-md border border-success/40 bg-success/15 text-success-text">
                  {lastRetiredStatus}
                </p>
              )}

              {/* ── Deck Navigation: Anterior · Tarjeta X de N · Siguiente ── */}
              <div
                className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 shrink-0"
                data-testid="deck-navigation"
              >
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  data-testid="deck-prev-btn"
                  disabled={resolvedDeckIndex <= 0}
                  onClick={() => {
                    setLastRetiredStatus(null);
                    abandonGroupScopedSuggestion(name);
                    setDeckIndex(Math.max(0, resolvedDeckIndex - 1));
                  }}
                >
                  {es ? 'Anterior' : 'Previous'}
                </Button>
                <span className="text-xs font-medium text-foreground" data-testid="deck-counter">
                  {es
                    ? `Tarjeta ${resolvedDeckIndex + 1} de ${totalDeck}`
                    : `Card ${resolvedDeckIndex + 1} of ${totalDeck}`}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  data-testid="deck-next-btn"
                  disabled={resolvedDeckIndex >= totalDeck - 1}
                  onClick={() => {
                    setLastRetiredStatus(null);
                    abandonGroupScopedSuggestion(name);
                    setDeckIndex(Math.min(totalDeck - 1, resolvedDeckIndex + 1));
                  }}
                >
                  {es ? 'Siguiente' : 'Next'}
                </Button>
              </div>

              {/* ── Active Card + Decorative Stack Edges ── */}
              <div className="flex-1 min-h-0 flex items-stretch overflow-y-auto pr-1">
                <div className="flex-1 min-w-0" key={candidate.id} data-entity-id={name}>
                  {isPreparedCard && group && prepared && (
                    <div className="space-y-3">
                      <ConversationalRuleBuilder companyId={companyId} reviewed={{ ...prepared.context, entityName: candidate.canonicalName, group: (() => {
                        const ids = new Set(group.members?.map(member => member?.transactionId));
                        const conflicting = candidate.movementGroups?.some(other => other !== group && (other.id === group.id || other.members?.some(member => ids.has(member?.transactionId))));
                        return conflicting ? { ...group, complete: false } : group;
                      })() }} />
                      <Button type="button" variant="outline" data-testid="back-from-prepared-rule-btn" onClick={() => setPrepared(null)}>{es ? 'Volver a clasificación' : 'Back to classification'}</Button>
                    </div>
                  )}

                  {face === 'back' && !isPreparedCard ? (
                    /* ════════════════════════════════════════════════════════
                       BACK FACE: Entity operations (supporting vs. excluded)
                       ════════════════════════════════════════════════════════ */
                    <div
                      data-testid="card-back-face"
                      className="flex flex-col border border-border rounded-lg p-4 space-y-3 bg-card shadow-md"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-3 shrink-0">
                        <div className="min-w-0 space-y-1">
                          <h4 className="font-bold text-base text-foreground break-words">
                            {candidate.canonicalName}
                          </h4>
                          <p className="text-xs font-medium text-foreground/80">
                            {backHeaderTitle}
                          </p>
                          <p
                            data-testid="back-operations-count"
                            className={
                              isPartialOperationsList
                                ? 'text-xs font-medium text-warning'
                                : 'text-xs text-foreground/75'
                            }
                          >
                            {isLoadingOperations
                              ? es
                                ? `Cargando operaciones (0 de ${announcedOperationsCount})…`
                                : `Loading operations (0 of ${announcedOperationsCount})…`
                              : isPartialOperationsList
                                ? es
                                  ? `Mostrando ${shownOperationsCount} de ${announcedOperationsCount} (muestra recibida; el resto no viene en esta carga)`
                                  : `Showing ${shownOperationsCount} of ${announcedOperationsCount} (received sample; remaining operations are not included in this payload)`
                                : es
                                  ? `Mostrando ${shownOperationsCount} de ${announcedOperationsCount}`
                                  : `Showing ${shownOperationsCount} of ${announcedOperationsCount}`}
                          </p>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="h-8 text-xs shrink-0 border-border"
                          data-testid="flip-to-front-btn"
                          onClick={() => setCardFace((prev) => ({ ...prev, [name]: 'front' }))}
                        >
                          {es ? 'Volver' : 'Back'}
                        </Button>
                      </div>

                      <div className="max-h-[54vh] overflow-y-auto space-y-3 break-words pr-2" data-testid="full-analysis-content">
                        {hasSuggestedPatterns && identityReady ? (
                          <>
                            <div className="space-y-2" data-testid="back-supporting-operations">
                              <p className="text-xs font-semibold text-foreground">
                                {es
                                  ? `Operaciones que respaldan esta sugerencia (${supportingGroups.length})`
                                  : `Operations supporting this suggestion (${supportingGroups.length})`}
                              </p>
                              {supportingGroups.map(renderSelectableGroup)}
                            </div>
                            {excludedGroups.length > 0 && (
                              <div
                                className="space-y-2 border-t border-border pt-3"
                                data-testid="back-excluded-operations"
                              >
                                <p className="text-xs font-semibold text-foreground/80">
                                  {es
                                    ? `Operaciones fuera de esta sugerencia — no incluidas como evidencia (${excludedGroups.length})`
                                    : `Operations outside this suggestion — not counted as evidence (${excludedGroups.length})`}
                                </p>
                                {excludedGroups.map(renderSelectableGroup)}
                              </div>
                            )}
                          </>
                        ) : (
                          <div className="space-y-2" data-testid="back-entity-operations">
                            <p className="text-xs font-semibold text-foreground">
                              {es ? 'Operaciones de la entidad' : 'Entity operations'}
                            </p>
                            {isLoadingOperations && (
                              <div className="flex items-center gap-2 py-3 text-xs text-foreground/75" data-testid="back-operations-loading">
                                <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                                <span>{es ? 'Cargando operaciones…' : 'Loading operations…'}</span>
                              </div>
                            )}
                            {operationsError && (
                              <p role="alert" className="text-xs text-warning">
                                {operationsError}
                              </p>
                            )}
                            {loadedOperations && loadedOperations.length > 0 ? (
                              <div className="space-y-1.5" data-testid="back-operations-list">
                                {loadedOperations.map((op) => {
                                  const dirLabel =
                                    op.direction === 'credit'
                                      ? es
                                        ? 'Entrada'
                                        : 'Inflow'
                                      : op.direction === 'debit'
                                        ? es
                                          ? 'Salida'
                                          : 'Outflow'
                                        : es
                                          ? 'Cero'
                                          : 'Zero';
                                  return (
                                    <div
                                      key={op.transactionId}
                                      data-testid="back-operation-row"
                                      data-transaction-id={op.transactionId}
                                      className="rounded-md border border-border/80 bg-muted/30 px-3 py-2 text-xs space-y-1"
                                    >
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="font-medium text-foreground" data-testid="back-operation-date">
                                          {formatOperationDate(op.date, es)}
                                        </span>
                                        <span className="font-medium text-foreground">
                                          {dirLabel} · {formatOperationAmount(op.amountCents, op.currency, es)}
                                        </span>
                                      </div>
                                      <p className="text-sm text-foreground break-words">{op.description}</p>
                                      {(op.bankAccountId || op.reference) && (
                                        <p className="text-[11px] text-foreground/70">
                                          {[
                                            op.bankAccountId ? `${es ? 'Cuenta' : 'Account'}: ${op.bankAccountId}` : null,
                                            op.reference ? `${es ? 'Ref' : 'Ref'}: ${op.reference}` : null,
                                          ]
                                            .filter(Boolean)
                                            .join(' · ')}
                                        </p>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <>
                                {supportingGroups.map(renderSelectableGroup)}
                                {candidate.sampleDescriptions && candidate.sampleDescriptions.length > 0 && (
                                  <div className="space-y-1.5">
                                    {candidate.sampleDescriptions.map((text, i) => (
                                      <p
                                        key={i}
                                        data-testid="back-sample-operation"
                                        className="rounded-md border border-border/80 bg-muted/30 px-3 py-2 text-sm text-foreground"
                                      >
                                        {text}
                                      </p>
                                    ))}
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        )}

                        {hasSuggestedPatterns && state === 'suggestion' && suggestion && (
                          <div className="rounded border border-border bg-muted/30 p-2.5 text-xs space-y-1">
                            <p className="font-medium text-foreground">
                              {ROLE_LABELS[suggestion.suggestedRole as EntityRole] || suggestion.suggestedRole}
                            </p>
                            <SuggestionConfidence score={suggestion.confidence} />
                          </div>
                        )}

                        {hasSuggestedPatterns && state === 'suggestion' && suggestion?.groupInterpretations && suggestion.groupInterpretations.length > 0 &&
                          renderGroupInterpretationsSection(candidate, suggestion.groupInterpretations, language)}
                        {hasSuggestedPatterns && state === 'error' && candidate.movementGroups && candidate.movementGroups.length > 0 &&
                          renderGroupInterpretationsSection(
                            candidate,
                            buildFallbackGroupInterpretations(
                              candidate.movementGroups,
                              extractConfirmedGroupMeanings(candidate, glAccounts),
                              language === 'es' ? 'es' : 'en',
                            ),
                            language,
                          )}
                      </div>
                    </div>
                  ) : (
                    /* ════════════════════════════════════════════════════════
                       FRONT FACE: One decision at a time
                       ════════════════════════════════════════════════════════ */
                    <div
                      data-testid="card-front-face"
                      className={isPreparedCard ? 'hidden' : 'border border-border rounded-lg p-4 space-y-3 bg-card shadow-md'}
                      aria-hidden={isPreparedCard || undefined}
                    >
                      {/* ── Header: entity, count/direction below name, partial badge, flip to back ── */}
                      <div className="flex flex-wrap items-start justify-between gap-2 border-b border-border/70 pb-2.5">
                        <div className="min-w-0 space-y-0.5">
                          <h4 className="font-bold text-base text-foreground break-words">
                            {candidate.canonicalName}
                          </h4>
                          <p className="text-xs text-foreground/75">
                            {t('learning.transactions').replace('{count}', String(candidate.occurrences))}
                            {' · '}
                            {directionLabel}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          {resolutionStatus.partial && (
                            <span
                              data-testid="partial-review-badge"
                              className="rounded-full border border-warning/40 bg-warning/15 px-2.5 py-0.5 text-[11px] font-medium text-warning"
                            >
                              {es ? 'Revisión parcial' : 'Partial review'}
                            </span>
                          )}
                          {hasOperations && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs border-border"
                              data-testid="flip-to-back-btn"
                              onClick={() => void handleOpenOperations(candidate)}
                            >
                              {es ? 'Ver operaciones' : 'View operations'}
                            </Button>
                          )}
                        </div>
                      </div>

                      {resolutionStatus.partial && resolutionStatus.reason && (
                        <p
                          data-testid="partial-review-reason"
                          className="text-xs rounded-md border border-warning/40 bg-warning/15 px-2.5 py-1.5 text-warning"
                        >
                          {resolutionStatus.reason}
                        </p>
                      )}

                      {hasReviewDetails && (
                        <div className="space-y-2">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs border-border"
                            data-testid="review-details-toggle"
                            aria-expanded={reviewDetailsVisible}
                            onClick={() =>
                              setReviewDetailsOpen((prev) => ({ ...prev, [name]: !prev[name] }))
                            }
                          >
                            {t('learning.reviewDetails')}
                          </Button>
                          {reviewDetailsVisible && (
                            <div className="space-y-2" data-testid="review-details-content">
                              {frontPatternsSummary &&
                                renderMovementPatternsSummary(
                                  frontPatternsSummary,
                                  language,
                                  state === 'suggestion' ? suggestion?.explanation : undefined,
                                  state === 'suggestion' ? suggestion?.patternInterpretations : undefined,
                                )}
                              {identityReady && renderCandidateBehaviorMemory(candidate, glAccounts, t)}
                              {frontGroupInterpretations &&
                                renderGroupInterpretationsSection(candidate, frontGroupInterpretations, language)}
                            </div>
                          )}
                        </div>
                      )}

                      {!identityReady && (
                        <div className="space-y-3">
                          <div
                            className="rounded-md border border-border bg-muted/25 p-3 space-y-2.5"
                            data-testid="provisional-identity-panel"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs font-medium text-foreground/80">
                                {es
                                  ? 'Sugerencia provisional · no confirma identidad'
                                  : 'Provisional suggestion · does not confirm identity'}
                              </span>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="h-7 text-xs border-border"
                                data-testid="analyze-pending-entity-btn"
                                disabled={Boolean(provisionalLoading[name])}
                                onClick={() => void handleAnalyzePendingIdentity(candidate)}
                              >
                                {provisionalLoading[name] ? (
                                  <>
                                    <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                                    {es ? 'Analizando…' : 'Analyzing…'}
                                  </>
                                ) : provisionalIdentities[name] ? (
                                  es ? 'Volver a analizar' : 'Analyze again'
                                ) : (
                                  es ? 'Analizar operaciones' : 'Analyze operations'
                                )}
                              </Button>
                            </div>
                            {provisionalErrors[name] && (
                              <p role="alert" className="text-xs text-warning">
                                {provisionalErrors[name]}
                              </p>
                            )}
                            {provisionalIdentities[name] && (
                              <div className="space-y-2" data-testid="provisional-identity-suggestion">
                                <p className="text-sm text-foreground">
                                  <span className="font-medium">{provisionalIdentities[name].whatItAppearsToBe}</span>{' '}
                                  <span className="text-foreground/80">{provisionalIdentities[name].why}</span>
                                </p>
                                <Input
                                  aria-label={
                                    es
                                      ? 'Confirmá o corregí con tus palabras'
                                      : 'Confirm or correct in your own words'
                                  }
                                  placeholder={
                                    es
                                      ? 'Confirmá o corregí con tus palabras (en español o inglés)'
                                      : 'Confirm or correct in your own words (English or Spanish)'
                                  }
                                  value={desc}
                                  onChange={(event) =>
                                    setDescriptions((prev) => ({ ...prev, [name]: event.target.value }))
                                  }
                                  data-testid="provisional-identity-input"
                                />
                              </div>
                            )}
                          </div>
                          <EntityIdentityReview key={`${companyId}:${candidate.id}`} companyId={companyId}
                            observedName={candidate.canonicalName} locale={language} onConfirmed={(identity) => {
                              setCandidates(previous => previous.map(item => item.id === candidate.id
                                ? { ...item, canonicalName: identity.canonicalName, resolvedEntityId: identity.id, identityStatus: 'KNOWN' } : item));
                            }} />
                        </div>
                      )}
                      {identityReady && <>
                      {activeReviewGroup && (state === 'suggestion' || state === 'manual') && !inConceptStep && (
                        <div
                          className="rounded-md border border-border/80 bg-muted/25 px-3 py-2 text-xs space-y-1.5"
                          data-testid="front-active-group-bar"
                        >
                          <p className="font-medium text-foreground">
                            {es ? 'Movimientos que estás revisando:' : 'Movements you are reviewing:'}{' '}
                            <span>{activeReviewGroup.description}</span>{' '}
                            <span className="text-foreground/75">
                              ({activeReviewGroup.occurrences}{' '}
                              {es
                                ? activeReviewGroup.occurrences === 1
                                  ? 'movimiento'
                                  : 'movimientos'
                                : activeReviewGroup.occurrences === 1
                                  ? 'movement'
                                  : 'movements'})
                            </span>
                          </p>
                          {candidate.movementGroups && candidate.movementGroups.length > 1 && (
                            <div className="flex flex-wrap gap-1.5" data-testid="front-group-selector">
                              {candidate.movementGroups.map((g) => {
                                const gConfirmed =
                                  candidate.behaviorMeaningByGroupId?.[g.id]?.status === 'FOUND_CONFIRMED';
                                const isCurrent = g.id === activeReviewGroup.id;
                                return (
                                  <Button
                                    key={g.id}
                                    type="button"
                                    size="sm"
                                    variant={isCurrent ? 'default' : 'outline'}
                                    className="h-6 text-[11px] px-2"
                                    data-testid="front-group-tab"
                                    data-group-id={g.id}
                                    onClick={() => selectReviewGroup(g.id)}
                                  >
                                    {g.description} {gConfirmed ? '✓' : ''}
                                  </Button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}
                      {(state === 'manual' || state === 'suggestion') && Boolean(group) && !inConceptStep && <section className="space-y-2">
                    <p>{es ? 'Grupo para preparar' : 'Group to prepare'}: {group?.description || (es ? 'Pendiente' : 'Pending')}</p>
                    <p>{es ? 'Cuenta para preparar' : 'Account to prepare'}: {groupAccounts[key] || (es ? 'Pendiente' : 'Pending')}</p>
                    {group && <p>{group.members.map(member => member.transactionId || '—').join(', ')}</p>}
                    {group && intentValues[name] && <label><input type="checkbox" checked={!!concept} onChange={event => { const value = event.target.checked ? intentValues[name] : ''; setConfirmedConcept(prev => ({ ...prev, [key]: value })); }} /> {es ? 'Confirmar concepto para este grupo' : 'Confirm meaning for this group'}: {t(`transactionIntent.${intentValues[name]}`)}</label>}
                    <div className="flex flex-wrap gap-2">
                      {(() => {
                        const matchedAccounts = glAccounts.filter(
                          (account) => account.code === groupAccounts[key],
                        );
                        const hasEvidence = Boolean(
                          group?.members.some(
                            (m) => Boolean(m.transactionId) || Boolean(m.description),
                          ),
                        );
                        const canRememberMeaning = Boolean(
                          identityReady &&
                            group?.complete &&
                            (group.direction === 'debit' || group.direction === 'credit') &&
                            group.bankAccountId &&
                            group.description.trim() &&
                            concept &&
                            matchedAccounts.length === 1 &&
                            hasEvidence &&
                            !accountCreationFlags[name],
                        );
                        return (
                          <Button
                            type="button"
                            variant="outline"
                            data-testid={`remember-meaning-btn-${name}`}
                            disabled={!canRememberMeaning || Boolean(rememberingKeys[key])}
                            onClick={() => {
                              if (!group || !concept || matchedAccounts.length !== 1) return;
                              void handleRememberMeaning(
                                candidate,
                                group,
                                concept,
                                matchedAccounts[0]!,
                                key,
                              );
                            }}
                          >
                            {rememberingKeys[key]
                              ? t('learning.rememberingMeaning')
                              : t('learning.rememberMeaningAction')}
                          </Button>
                        );
                      })()}
                    </div>
                    {!rememberedKeys[key] && !(
                      identityReady &&
                      group?.complete &&
                      (group.direction === 'debit' || group.direction === 'credit') &&
                      group.bankAccountId &&
                      group.description.trim() &&
                      concept &&
                      glAccounts.filter((a) => a.code === groupAccounts[key]).length === 1
                    ) && (
                      <p className="text-xs text-muted-foreground" data-testid={`remember-meaning-hint-${name}`}>
                        {t('learning.meaningMissingRequirements')}
                      </p>
                    )}
                  </section>}
                  {candidate.existingRelationship && !saveOutcomes[name] && (
                    <p className="text-xs text-muted-foreground">
                      {t('learning.recordedRelationship', { role: candidate.existingRelationship.role })}
                    </p>
                  )}


                  {(state === 'manual' || state === 'suggestion') && createRuleFlags[name] && !knownDirection(candidate.directionProfile) && (
                    <div className="space-y-1">
                      <Label htmlFor={`rule-direction-${candidate.id}`}>{t('learning.ruleDirectionLabel')}</Label>
                      <Select disabled={accountCreationFlags[name]} value={ruleDirection(name)} onValueChange={(value) => {
                        setRuleDirections((prev) => ({ ...prev, [name]: value }));
                        const previous = ruleDirections[name] || classifyDirection(candidate.directionProfile);
                        if (previous !== 'ambas' && value !== previous) {
                          setGlAccountCodes(name, '');
                          setIntentValues(prev => ({ ...prev, [name]: '' }));
                        }
                      }}>
                        <SelectTrigger id={`rule-direction-${candidate.id}`} data-testid="rule-direction-select">
                          <SelectValue placeholder={t('learning.ruleDirectionLabel')} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="debit">{t('learning.ruleDirectionDebit')}</SelectItem>
                          <SelectItem value="credit">{t('learning.ruleDirectionCredit')}</SelectItem>
                        </SelectContent>
                      </Select>
                      <p className="text-xs text-muted-foreground">{t('learning.ruleDirectionScope')}</p>
                    </div>
                  )}

                  {/* ── Entity error ────────────────────────────────────── */}
                  {entityError && (
                    <div role="alert" className="flex items-start gap-2 p-2.5 text-sm text-warning bg-warning/15 border border-warning/40 rounded-md">
                      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                      <span className="flex-1 text-xs">{entityError}</span>
                      {state === 'error' && aiFailures[name] && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 text-xs shrink-0"
                          onClick={() => {
                            onClose();
                            useAuthStore.getState().setSettingsActiveTab('ai-config');
                            useAuthStore.getState().setCurrentView('settings');
                          }}
                        >
                          <Settings className="h-3 w-3 mr-1" />
                          {aiFailures[name] === 'not-configured' ? aiFailureCopy.configure : aiFailureCopy.review}
                        </Button>
                      )}
                    </div>
                  )}



                  {suggestion?.confirmedRelationship && <ConfirmedRelationshipNotice
                    fact={suggestion.confirmedRelationship}
                    conflict={suggestion.relationshipConflict === true}
                    locale={language}
                    onUse={(state === 'suggestion' || state === 'manual') && !accountCreationFlags[name]
                      ? () => handleAssign(name, suggestion.confirmedRelationship!.role!, undefined, { createRule: false })
                      : undefined}
                  />}

                  {/* ════════════════════════════════════════════════════════
                      STATE 1: PENDING — Two buttons, nothing else
                     ════════════════════════════════════════════════════════ */}
                  {state === 'pending' && (
                    <div className="flex items-center justify-center gap-2 pt-1">
                      <Button
                        size="sm"
                        className="h-8 text-xs"
                        data-testid="pre-classify-btn"
                        onClick={() => handleAskAI(candidate)}
                      >
                        🤖 {t(suggestion ? 'learning.newSuggestion' : 'learning.preClassify')}
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        data-testid="manual-select-btn"
                        onClick={() => handleEnterManual(name)}
                      >
                        {t('learning.manualSelection')}
                      </Button>
                    </div>
                  )}

                  {/* ════════════════════════════════════════════════════════
                      STATE 2: AI LOADING
                     ════════════════════════════════════════════════════════ */}
                  {state === 'ai-loading' && (
                    <div className="flex items-center gap-2 p-3 text-sm border rounded-md bg-muted/30">
                      <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                      <span className="text-muted-foreground">
                        {t('learning.suggestionBanner.pending')}
                      </span>
                    </div>
                  )}

                  {/* ════════════════════════════════════════════════════════
                      STATE 3: SUGGESTION READY
                     ════════════════════════════════════════════════════════ */}
                  {state === 'suggestion' && suggestion && (
                    <div className="space-y-2">
                      {!hasSuggestedPatterns && !inConceptStep && (
                        <>
                          <p className="text-sm font-semibold">{language === 'es' ? 'Sugerencia provisional' : 'Provisional suggestion'}</p>
                          {suggestion.explanation && <p className="text-sm text-muted-foreground">{suggestion.explanation}</p>}
                        </>
                      )}
                      {inConceptStep ? (
                        <div
                          className="p-3.5 border border-border rounded-md bg-muted/30 space-y-3"
                          data-testid="concept-clarification-step"
                        >
                          {(frontClarificationExplanation || (hasSuggestedPatterns && frontUnmatchedCount > 0)) && (
                            <div className="space-y-1">
                              {frontClarificationExplanation && (
                                <p className="text-sm text-foreground" data-testid="concept-front-explanation">
                                  {frontClarificationExplanation}
                                </p>
                              )}
                              {hasSuggestedPatterns && frontUnmatchedCount > 0 && (
                                <p className="text-xs text-foreground/80" data-testid="concept-front-unmatched">
                                  {es
                                    ? frontUnmatchedCount === 1
                                      ? 'Hay 1 movimiento que no forma parte de este patrón.'
                                      : `Hay otros ${frontUnmatchedCount} movimientos que no forman parte de este patrón.`
                                    : frontUnmatchedCount === 1
                                      ? 'There is 1 movement that is not part of this pattern.'
                                      : `There are ${frontUnmatchedCount} other movements that are not part of this pattern.`}
                                </p>
                              )}
                            </div>
                          )}
                          <div className="space-y-1.5">
                            <p className="text-sm font-medium text-foreground" data-testid="concept-front-question">
                              {frontClarificationQuestion}
                            </p>
                            <Input
                              aria-label={t('learning.accountGuidance.clarification')}
                              placeholder={es ? 'Escribí tu respuesta' : t('learning.accountGuidance.clarificationPlaceholder')}
                              value={desc}
                              onChange={(event) =>
                                setDescriptions((prev) => ({ ...prev, [name]: event.target.value }))
                              }
                              data-testid="guidance-clarification"
                            />
                          </div>
                          <div className="flex flex-wrap items-center gap-2">
                            <Button
                              type="button"
                              size="sm"
                              className="h-8 text-sm"
                              data-testid="continue-without-saving-btn"
                              disabled={!desc.trim() || Boolean(accountSuggesting[name])}
                              onClick={() => handleSuggestAccount(candidate, activeReviewGroup)}
                            >
                              {accountSuggesting[name]
                                ? (es ? 'Analizando...' : 'Analyzing...')
                                : (es ? 'Sugerir cuenta' : 'Suggest account')}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-8 text-sm"
                              data-testid="dont-know-btn"
                              onClick={() => handleDiscard(name)}
                            >
                              {es ? 'No sé' : "I don't know"}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="h-8 text-sm"
                              data-testid="leave-pending-btn"
                              onClick={() => handleDiscard(name)}
                            >
                              {es ? 'Dejar pendiente' : 'Leave pending'}
                            </Button>
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="h-8 text-xs text-muted-foreground"
                              onClick={() => handleAskAI(candidate)}
                            >
                              <RefreshCw className="h-3 w-3 mr-1" />
                              {t('learning.newSuggestion')}
                            </Button>
                          </div>
                          {accountSuggestionErrors[name] && (
                            <p role="alert" className="text-xs text-destructive" data-testid="suggest-account-error">
                              {accountSuggestionErrors[name]}
                            </p>
                          )}
                        </div>
                      ) : suggestion.isNewRole ? (
                        /* ── NEW ROLE SUGGESTION ── */
                        <div className="p-3 border border-primary/40 rounded-md bg-primary/15">
                          {!hasSuggestedPatterns && (
                            <>
                              <div className="flex items-center gap-2 mb-2">
                                <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-primary/15 text-primary-text">
                                  {t('learning.suggestionBanner.newRoleTitle')}
                                </span>
                              </div>
                              <p className="text-sm text-muted-foreground mb-1">
                                {t('learning.suggestionBanner.newRoleDesc', {
                                  role: suggestion.suggestedRole,
                                })}
                              </p>
                              <span className="text-lg font-semibold text-foreground">
                                {suggestion.suggestedRole}
                              </span>
                              <SuggestionConfidence score={suggestion.confidence} className="ml-2" />
                            </>
                          )}

                          <div className="space-y-1.5 mb-2">
                            <Input
                              aria-label={es ? 'Confirmar o corregir con tus palabras' : 'Confirm or correct in your own words'}
                              placeholder={es ? 'Confirmá o corregí qué representan estos movimientos (opcional)' : 'Confirm or correct what these movements represent (optional)'}
                              value={desc}
                              onChange={(event) => setDescriptions((prev) => ({ ...prev, [name]: event.target.value }))}
                              data-testid="classification-note-input"
                              className="h-8 text-sm"
                            />
                          </div>

                          {accountGuidanceSection(candidate)}
                          {renderAutomationSection(name, t, createRuleFlags, setCreateRuleFlags, intentValues, setIntentValues, glAccountCodes, setGlAccountCodes, glAccounts, glAccountsLoading, glAccountsError, true, candidate.directionProfile.creditPct >= 0.85, language)}

                          <div className="flex flex-wrap gap-2 mt-3">
                            <Button
                              size="sm"
                              className="h-8 text-sm"
                              disabled={
                                accountCreationFlags[name] || (createRuleFlags[name] ?? false) &&
                                (!intentValues[name] || !glAccountCodes[name] || !ruleDirection(name))
                              }
                              onClick={() => handleAssign(name, suggestion.suggestedRole, undefined, {
                                createRule: createRuleFlags[name],
                                intent: intentValues[name],
                                glAccountCode: glAccountCodes[name],
                              })}
                            >
                              {saveLabel(name)}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 text-sm"
                              onClick={() => handleEnterManual(name, suggestion.suggestedRole)}
                            >
                              ✏️ {t('learning.suggestionBanner.edit')}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-8 text-xs text-muted-foreground"
                              onClick={() => handleDiscard(name)}
                            >
                              ❌ {t('learning.suggestionBanner.newRoleCancel')}
                            </Button>
                          </div>
                        </div>
                      ) : (
                        /* ── EXISTING ROLE SUGGESTION ── */
                        <div className="p-3 border rounded-md bg-muted/30">
                          {!hasSuggestedPatterns && (
                            <div className="flex flex-col gap-1 mb-3">
                              <span className="text-xs font-medium text-muted-foreground">
                                {t('learning.suggestionBanner.title', {
                                  role: ROLE_LABELS[suggestion.suggestedRole as EntityRole] || suggestion.suggestedRole,
                                })}
                              </span>
                              <span className="text-lg font-semibold text-foreground">
                                {ROLE_LABELS[suggestion.suggestedRole as EntityRole] || suggestion.suggestedRole}
                              </span>
                              <SuggestionConfidence score={suggestion.confidence} />
                            </div>
                          )}

                          <div className="space-y-1.5 mb-2">
                            <Input
                              aria-label={es ? 'Confirmar o corregir con tus palabras' : 'Confirm or correct in your own words'}
                              placeholder={es ? 'Confirmá o corregí qué representan estos movimientos (opcional)' : 'Confirm or correct what these movements represent (optional)'}
                              value={desc}
                              onChange={(event) => setDescriptions((prev) => ({ ...prev, [name]: event.target.value }))}
                              data-testid="classification-note-input"
                              className="h-8 text-sm"
                            />
                          </div>

                          {accountGuidanceSection(candidate)}
                          {renderAutomationSection(name, t, createRuleFlags, setCreateRuleFlags, intentValues, setIntentValues, glAccountCodes, setGlAccountCodes, glAccounts, glAccountsLoading, glAccountsError, true, candidate.directionProfile.creditPct >= 0.85, language)}

                          {useGroupScopedSave && (
                            <div className="mb-2">
                              <label className="text-xs text-muted-foreground mb-1 block">
                                {es ? 'Concepto para estos movimientos' : 'Concept for these movements'}
                              </label>
                              <Select
                                value={intentValues[name] ?? ''}
                                onValueChange={(v) => setIntentValues((prev) => ({ ...prev, [name]: v }))}
                              >
                                <SelectTrigger className="h-8 text-sm" data-testid="group-intent-select">
                                  <SelectValue placeholder={t('learning.intentSelectorPlaceholder')} />
                                </SelectTrigger>
                                <SelectContent>
                                  {TRANSACTION_INTENT_VALUES.map((intent) => (
                                    <SelectItem key={intent} value={intent}>
                                      {t(candidate.directionProfile.creditPct >= 0.85 && intent === 'RENT_PAYMENT' ? 'learning.rentReceipt' : `transactionIntent.${intent}`)}
                                    </SelectItem>
                                  ))}
                                </SelectContent>
                              </Select>
                            </div>
                          )}

                          <div className="flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              className="h-8 text-sm"
                              data-testid="accept-suggestion-btn"
                              disabled={groupSaveDisabled}
                              onClick={() => {
                                if (useGroupScopedSave && activeReviewGroup && matchedGroupAccount && intentValues[name]) {
                                  void handleRememberMeaning(
                                    candidate,
                                    activeReviewGroup,
                                    intentValues[name],
                                    matchedGroupAccount,
                                    activeGroupKey,
                                  );
                                  return;
                                }
                                void handleAssign(name, suggestion.suggestedRole, undefined, {
                                  createRule: createRuleFlags[name],
                                  intent: intentValues[name],
                                  glAccountCode: glAccountCodes[name],
                                });
                              }}
                            >
                              {activeGroupKey && rememberingKeys[activeGroupKey]
                                ? t('learning.rememberingMeaning')
                                : saveLabel(name)}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 text-sm"
                              data-testid="discard-suggestion-btn"
                              onClick={() => handleDiscard(name)}
                            >
                              ❌ {t('learning.suggestionBanner.discard')}
                            </Button>
                            <Button
                              size="sm"
                              variant="ghost"
                              className="h-8 text-xs text-muted-foreground"
                              data-testid="edit-role-btn"
                              onClick={() => handleEnterManual(name, suggestion.suggestedRole)}
                            >
                              ✏️ {t('learning.suggestionBanner.edit')}
                            </Button>
                          </div>
                        </div>
                      )}
                      {!inConceptStep && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8 text-xs"
                          onClick={() => handleAskAI(candidate)}
                        >
                          <RefreshCw className="h-3 w-3 mr-1" />
                          {t('learning.newSuggestion')}
                        </Button>
                      )}
                    </div>
                  )}

                  {/* ════════════════════════════════════════════════════════
                      STATE 5: ERROR — retry
                     ════════════════════════════════════════════════════════ */}
                  {state === 'error' && (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={() => handleAskAI(candidate)}
                      >
                        <RefreshCw className="h-3 w-3 mr-1" />
                        {t('learning.suggestionBanner.retry')}
                      </Button>
                      <Button size="sm" variant="outline" className="h-7 text-xs"
                        data-testid="manual-select-btn" onClick={() => handleEnterManual(name)}>
                        {t('learning.manualSelection')}
                      </Button>
                      </div>
                    </div>
                  )}

                  {/* ════════════════════════════════════════════════════════
                      STATE 6: MANUAL FORM — dropdown + conditional inputs
                     ════════════════════════════════════════════════════════ */}
                  {state === 'manual' && (
                    <div className="space-y-3 border-t pt-3">
                      <div className="w-full">
                        <label className="text-xs text-muted-foreground mb-1 block">
                          {isOtro ? t('learning.describeRelationship') : isCustom ? t('learning.customRoleLabel') : t('learning.selectRole')}
                        </label>
                        <Select
                          value={manualRole}
                          onValueChange={(v) => {
                            invalidateSuggestion(name);
                            setManualRoles((prev) => ({ ...prev, [name]: v }));
                            if (v !== 'OTRO') {
                              setDescriptions((prev) => ({ ...prev, [name]: '' }));
                            }
                            if (v !== CUSTOM_ROLE) {
                              setCustomRoleNames((prev) => ({ ...prev, [name]: '' }));
                            }
                          }}
                        >
                          <SelectTrigger className="h-8 text-sm" data-testid="role-select">
                            <SelectValue placeholder={t('learning.rolePlaceholder')} />
                          </SelectTrigger>
                          <SelectContent>
                            {ACTOR_ROLES.map((r) => (
                              <SelectItem key={r} value={r}>
                                {ROLE_LABELS[r] || r}
                              </SelectItem>
                            ))}
                            <SelectItem value={CUSTOM_ROLE}>
                              {t('learning.customRoleOption')}
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>

                      {/* OTRO textarea — only when "Otro" selected */}
                      {isOtro && (
                        <div className="w-full space-y-2">
                          <Textarea
                            placeholder={t('learning.otroDescription')}
                            value={desc}
                            onChange={(e) => setDescriptions((prev) => ({ ...prev, [name]: e.target.value }))}
                            className="min-h-[60px] text-sm"
                          />
                          <div className="flex items-center justify-center gap-2 pt-1">
                            <Button
                              size="sm"
                              className="h-8 text-xs"
                              disabled={!desc.trim() || desc.trim().length < 5}
                              onClick={() => handleManualAssign(name)}
                            >
                              ✅ {t('learning.accept')}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-8 text-xs"
                              onClick={() => handleAskAI(candidate)}
                            >
                              🤖 {t(suggestion ? 'learning.newSuggestion' : 'learning.preClassify')}
                            </Button>
                          </div>
                        </div>
                      )}

                      {/* Custom role name input — only when "Personalizado" selected */}
                      {isCustom && (
                        <div className="w-full space-y-2">
                          <Input
                            placeholder={t('learning.customRolePlaceholder')}
                            value={customName}
                            onChange={(e) => setCustomRoleNames((prev) => ({ ...prev, [name]: e.target.value }))}
                            className="h-8 text-sm"
                          />
                          {renderAutomationSection(name, t, createRuleFlags, setCreateRuleFlags, intentValues, setIntentValues, glAccountCodes, setGlAccountCodes, glAccounts, glAccountsLoading, glAccountsError, false, false, language)}
                          <div className="flex items-center justify-center gap-2 pt-1">
                            <Button
                              size="sm"
                              className="h-8 text-xs"
                              disabled={!customName.trim() || customName.trim().length < 2 || accountCreationFlags[name]
                                || (createRuleFlags[name] === true && (!intentValues[name] || !glAccountCodes[name] || !ruleDirection(name)))}
                              onClick={() => handleManualAssign(name)}
                            >
                              ✅ {t('learning.suggestionBanner.accept')}
                            </Button>
                          </div>
                        </div>
                      )}

                      {/* Assign button for base roles (excludes OTRO and Custom) */}
                      {manualRole && !isOtro && !isCustom && (
                        <div className="space-y-3">
                          {renderAutomationSection(name, t, createRuleFlags, setCreateRuleFlags, intentValues, setIntentValues, glAccountCodes, setGlAccountCodes, glAccounts, glAccountsLoading, glAccountsError, false, false, language)}

                          <Button
                            size="sm"
                            className="h-8 text-sm"
                            disabled={
                              accountCreationFlags[name] || (createRuleFlags[name] ?? false) &&
                              (!intentValues[name] || !glAccountCodes[name] || !ruleDirection(name))
                            }
                            onClick={() => handleManualAssign(name)}
                          >
                            ✅ {(createRuleFlags[name] ?? false)
                              ? t('learning.saveEntityAndRule')
                              : t('learning.saveEntity')}
                          </Button>
                        </div>
                      )}

                      {/* Back to pending */}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 text-xs text-muted-foreground"
                        onClick={() => setState(name, saveOutcomes[name] ? 'saved' : 'pending')}
                      >
                        {t('common.cancel')}
                      </Button>
                    </div>
                  )}

                  {/* ════════════════════════════════════════════════════════
                      STATE: SAVING
                     ════════════════════════════════════════════════════════ */}
                  {state === 'saving' && (
                    <div className="flex items-center gap-2 p-3 text-sm border rounded-md bg-muted/30">
                      <Loader2 className="h-4 w-4 animate-spin shrink-0" />
                      <span className="text-muted-foreground">{t('learning.saving')}</span>
                    </div>
                  )}

                  {/* ════════════════════════════════════════════════════════
                      STATE: SAVED
                     ════════════════════════════════════════════════════════ */}
                  {state === 'saved' && saveOutcomes[name] && (
                    <div className="space-y-2 border rounded-md p-3 text-sm">
                      <p role="status">{outcomeMessage(saveOutcomes[name])}</p>
                      <p>{saveOutcomes[name].role}</p>
                      {saveOutcomes[name].warning && <p role="alert">{saveOutcomes[name].warning}</p>}
                      <p className="text-xs text-muted-foreground">{t('learning.applicationPending')}</p>
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" variant="outline" onClick={() => handleSavedAction(name, false)}>
                          {t('learning.editRelationship')}
                        </Button>
                        <Button size="sm" variant="outline" onClick={() => handleSavedAction(name, true)}>
                          {t('learning.createRuleAction')}
                        </Button>
                      </div>
                    </div>
                  )}

                  {/* Fase 2: preparing a rule is an optional step offered only for the reviewed
                      group whose decision was saved, never for a sibling group. */}
                  {activeGroupSaved && activeReviewGroup && (
                    <div className="flex flex-wrap gap-2" data-testid="prepare-rule-offer">
                      <Button
                        type="button"
                        variant="outline"
                        disabled={!activeReviewGroup.complete || Boolean(accountCreationFlags[name])}
                        onClick={() => {
                          if (!activeReviewGroup.complete || !candidate.resolvedEntityId) return;
                          const matches = glAccounts.filter(
                            (account) => account.code === groupAccounts[activeGroupKey],
                          );
                          // The reviewed group's already-chosen intent travels into the rule;
                          // an unusable value is omitted rather than sent as garbage.
                          const groupIntent = transactionIntentSchema.safeParse(groupIntents[activeGroupKey]);
                          // Same for the name role already established for this candidate.
                          const observedNameRole = provisionalIdentities[name]?.nameRole;
                          setPrepared({
                            companyId,
                            candidateId: name,
                            context: {
                              entityId: candidate.resolvedEntityId,
                              entityName: candidate.canonicalName,
                              group: activeReviewGroup,
                              meaning: concept,
                              account: matches.length === 1 ? matches[0] : undefined,
                              ...(groupIntent.success ? { intent: groupIntent.data } : {}),
                              ...(observedNameRole ? { observedNameRole } : {}),
                            },
                          });
                        }}
                      >
                        {es ? 'Preparar regla' : 'Prepare rule'}
                      </Button>
                    </div>
                  )}
                      </>}
                    </div>
                  )}
                </div>

                {/* Decorative stacked card edges on the side (never full cards) */}
                {visibleEdges > 0 && !isPreparedCard && (
                  <div
                    data-testid="deck-stack-edges"
                    aria-hidden="true"
                    className="flex items-stretch shrink-0 pl-1 py-2 select-none pointer-events-none"
                  >
                    {Array.from({ length: visibleEdges }).map((_, idx) => (
                      <div
                        key={idx}
                        data-testid="deck-stack-edge"
                        className="w-1.5 -ml-0.5 first:ml-0 rounded-r-md border-y border-r border-border/70 bg-muted/40"
                        style={{ marginTop: `${idx * 4}px`, marginBottom: `${idx * 4}px` }}
                      />
                    ))}
                  </div>
                )}
              </div>
            </div>
        )}
        </>
        )}

        <DialogFooter className="pt-4 border-t">
          <Button variant="outline" onClick={onClose}>
            {t('learning.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
