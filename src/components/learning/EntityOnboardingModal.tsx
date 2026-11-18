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
import { EntityIdentityReview } from './EntityIdentityReview';
import { EntityMovementGroups } from './EntityMovementGroups';
import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';
import { ConfirmedRelationshipNotice } from './ConfirmedRelationshipNotice';
import type { ConfirmedRelationshipFact } from '@/lib/services/confirmed-relationship';
import { ROLE_LABELS } from '@/lib/constants/entity-roles';
import type { EntityRole } from '@/lib/constants/entity-roles';
import { TRANSACTION_INTENT_VALUES } from '@/lib/constants/transaction-intent';
import { classifyDirection } from '@/lib/services/direction-filter';
import { EntityAccountGuidance } from './EntityAccountGuidance';
import type { AccountGuidance, GuidanceAccount } from '@/lib/services/entity-account-guidance';

const CUSTOM_ROLE = '__CUSTOM__';
const ACTOR_ROLES = ['INQUILINO', 'PROVEEDOR', 'SOCIO', 'CLIENTE', 'EMPLEADO', 'TARJETA_CREDITO', 'PRESTAMO', 'OTRO'] as const;

/* ─── Types ─────────────────────────────────────────────────────────── */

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
}

interface SaveOutcome {
  role: string;
  ruleCreated: boolean;
  requiresReview: boolean;
  warning?: string;
}

type EntityState = 'pending' | 'ai-loading' | 'suggestion' | 'manual' | 'saving' | 'saved' | 'error';

interface SuggestionData {
  suggestedRole: string;
  confidence: number;
  explanation: string;
  isNewRole?: boolean;
  roleSource?: 'BASE_ROLE' | 'COMPANY_ROLE' | 'NEW_ROLE_CANDIDATE';
  accountGuidance?: AccountGuidance;
  confirmedRelationship?: ConfirmedRelationshipFact;
  relationshipConflict?: boolean;
}

interface EntityOnboardingModalProps {
  isOpen: boolean;
  onClose: () => void;
  companyId: string;
  onComplete?: () => void;
}

/* ─── Helpers ───────────────────────────────────────────────────────── */

function isMixedDirection(profile: { creditPct: number; debitPct: number }): boolean {
  return profile.creditPct >= 0.15 && profile.debitPct >= 0.15;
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
  setGlAccountCodes: React.Dispatch<React.SetStateAction<Record<string, string>>>,
  glAccounts: Array<{ id: string; code: string; name: string }>,
  glAccountsLoading: boolean,
  glAccountsError: string | null,
  hideAccountSelector = false,
  rentReceipt = false,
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
          className="h-4 w-4 rounded border-gray-300 text-primary focus:ring-primary"
          data-testid="create-rule-toggle"
        />
        <span className="select-none">{t('learning.automationToggle')}</span>
      </label>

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
                onValueChange={(v) => setGlAccountCodes((prev) => ({ ...prev, [name]: v }))}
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
              {t(rentReceipt && intentValues[name] === 'RENT_PAYMENT' ? 'learning.rentReceipt' : 'transactionIntent.' + intentValues[name])} → {glAccountCodes[name]}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* ─── Component ─────────────────────────────────────────────────────── */

export function EntityOnboardingModal({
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
  // Per-entity manual role selection
  const [manualRoles, setManualRoles] = useState<Record<string, string>>({});
  // Per-entity OTRO description
  const [descriptions, setDescriptions] = useState<Record<string, string>>({});
  // Per-entity custom role name (for CUSTOM_ROLE selection)
  const [customRoleNames, setCustomRoleNames] = useState<Record<string, string>>({});
  // Per-entity error message
  const [entityErrors, setEntityErrors] = useState<Record<string, string>>({});
  // Per-entity create-rule toggle
  const [createRuleFlags, setCreateRuleFlags] = useState<Record<string, boolean>>({});
  // Per-entity selected intent
  const [intentValues, setIntentValues] = useState<Record<string, string>>({});
  // Per-entity selected GL account code
  const [glAccountCodes, setGlAccountCodes] = useState<Record<string, string>>({});
  const [ruleDirections, setRuleDirections] = useState<Record<string, string>>({});

  function ruleDirection(name: string): string {
    if (ruleDirections[name] !== undefined) return ruleDirections[name];
    const profile = candidates.find((candidate) => candidate.id === name)?.directionProfile;
    if (profile?.debitPct === 1 && profile.creditPct === 0) return 'debit';
    if (profile?.creditPct === 1 && profile.debitPct === 0) return 'credit';
    return '';
  }
  // Shared GL accounts list
  const [glAccounts, setGlAccounts] = useState<GuidanceAccount[]>([]);
  const [accountCreationFlags, setAccountCreationFlags] = useState<Record<string, boolean>>({});
  const [glAccountsLoading, setGlAccountsLoading] = useState(false);
  const [glAccountsError, setGlAccountsError] = useState<string | null>(null);

  const abortControllers = useRef<Record<string, AbortController>>({});
  const [saveOutcomes, setSaveOutcomes] = useState<Record<string, SaveOutcome>>({});
  const savingNames = useRef(new Set<string>());

  /* ── Fetch candidates ──────────────────────────────────────────────── */
  useEffect(() => {
    if (!companyId || !isOpen) return;

    async function fetchData() {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch(`/api/learning/smart-classify?companyId=${companyId}`, { method: 'GET', headers: { 'x-locale': language } });
        if (res.ok) {
          const data = await res.json();
          setCandidates(data.data ?? []);
        } else {
          setError(t('learning.fetchError'));
        }
      } catch (err) {
        logger.error('Error loading entity onboarding data', { error: String(err) });
        setError(t('learning.loadError'));
      } finally {
        setLoading(false);
      }
    }

    async function fetchGlAccounts() {
      setGlAccountsLoading(true);
      setGlAccountsError(null);
      try {
        const res = await fetch(`/api/accounts?companyId=${companyId}`, { method: 'GET', headers: { 'x-locale': language } });
        if (res.ok) {
          const data = await res.json();
          setGlAccounts((data.accounts ?? []).filter((a: any) => a.isActive !== false).map((a: any) => ({ id: a.id, code: a.code, name: a.name, accountType: a.accountType, normalBalance: a.normalBalance, parentId: a.parentId ?? null })));
        } else {
          setGlAccountsError(t('learning.accountsError'));
        }
      } catch {
        setGlAccountsError(t('learning.accountsError'));
      } finally {
        setGlAccountsLoading(false);
      }
    }

    fetchData();
    fetchGlAccounts();

    return () => {
      for (const controller of Object.values(abortControllers.current)) {
        controller.abort();
      }
      abortControllers.current = {};
      setEntityStates({});
      setSuggestions({});
      setManualRoles({});
      setCustomRoleNames({});
      setDescriptions({});
      setEntityErrors({});
      setCreateRuleFlags({});
      setIntentValues({});
      setGlAccountCodes({});
      setRuleDirections({});
      setGlAccounts([]);
      setAccountCreationFlags({});
      setSaveOutcomes({});
    };
  }, [companyId, isOpen, language, t]);

  // Saving a relationship or rule does not apply it to these movements.
  const remainingCandidates = candidates;

  function outcomeMessage(outcome: SaveOutcome) {
    return t(outcome.requiresReview ? 'learning.relationshipNeedsReview'
      : outcome.ruleCreated ? 'learning.ruleSavedPending' : 'learning.relationshipSavedPending');
  }

  function handleSavedAction(name: string, createRule: boolean) {
    handleEnterManual(name, saveOutcomes[name]?.role);
    setCreateRuleFlags((prev) => ({ ...prev, [name]: createRule }));
  }

  function accountGuidanceSection(candidate: EntityCandidate) {
    const name = candidate.id;
    const guidance = suggestions[name]?.accountGuidance;
    if (glAccountsLoading) return <p className="text-sm text-muted-foreground">{t('learning.loadingAccounts')}</p>;
    if (glAccountsError) return <p role="alert" className="text-sm text-destructive">{glAccountsError}</p>;
    return <EntityAccountGuidance
      guidance={guidance} accounts={glAccounts} selectedCode={glAccountCodes[name] ?? ''}
      locale={language} rentReceipt={candidate.directionProfile.creditPct >= 0.85} t={t}
      clarification={descriptions[name] ?? ''}
      onClarify={(value) => setDescriptions((prev) => ({ ...prev, [name]: value }))}
      onSelect={(code) => {
        setGlAccountCodes((prev) => ({ ...prev, [name]: code }));
        if (guidance?.intent) setIntentValues((prev) => ({ ...prev, [name]: guidance.intent! }));
      }}
      onCreated={(account) => setGlAccounts((prev) => [...prev, account])}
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

  /* ── AI suggest (State 1 → State 2 → State 3) ─────────────────────── */
  const handleAskAI = useCallback(async (candidate: EntityCandidate) => {
    const name = candidate.id;
    if (entityStates[name] === 'ai-loading') return;

    setState(name, 'ai-loading');
    setEntityErrors((prev) => ({ ...prev, [name]: '' }));

    const controller = new AbortController();
    abortControllers.current[name] = controller;

    const body: Record<string, unknown> = {
      entityName: candidate.canonicalName,
      entityId: candidate.resolvedEntityId,
      description: descriptions[name] || candidate.canonicalName,
      companyId,
      directionProfile: candidate.directionProfile,
      sampleDescriptions: candidate.sampleDescriptions,
      occurrences: candidate.occurrences,
      manualRequest: true,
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
        const code = errBody.code as string | undefined;
        let errorMsg = t('learning.suggestionBanner.error');
        if (code === 'AI_NOT_CONFIGURED') {
          errorMsg = t('learning.suggestionBanner.errorNotConfigured');
        } else if (code === 'AI_REQUEST_FAILED') {
          errorMsg = t('learning.suggestionBanner.errorRequestFailed');
        }
        setEntityErrors((prev) => ({ ...prev, [name]: errorMsg }));
        setState(name, 'error');
        return;
      }

      const data = await resp.json();
      setGlAccountCodes((prev) => ({ ...prev, [name]: '' }));
      setIntentValues((prev) => ({ ...prev, [name]: '' }));
      setCreateRuleFlags((prev) => ({ ...prev, [name]: false }));
      setSuggestions((prev) => ({
        ...prev,
        [name]: {
          suggestedRole: data.suggestedRole,
          confidence: data.confidence,
          explanation: data.explanation,
          isNewRole: data.isNewRole ?? false,
          roleSource: data.roleSource ?? 'BASE_ROLE',
          accountGuidance: data.accountGuidance,
          confirmedRelationship: data.confirmedRelationship,
          relationshipConflict: data.relationshipConflict,
        },
      }));
      setState(name, 'suggestion');
    } catch (err) {
      if (controller.signal.aborted) return;
      logger.error('AI suggest error', { name, error: String(err) });
      setEntityErrors((prev) => ({ ...prev, [name]: t('learning.suggestionBanner.error') }));
      setState(name, 'error');
    } finally {
      delete abortControllers.current[name];
    }
  }, [companyId, descriptions, entityStates, suggestions, language, t]);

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
    savingNames.current.add(name);
    const previousState = getState(name);
    setState(name, 'saving');
    setEntityErrors((prev) => ({ ...prev, [name]: '' }));

    try {
      const body: Record<string, unknown> = {
        companyId,
        pattern: candidate.canonicalName,
        userInput: candidate.canonicalName,
        entityId: candidate.resolvedEntityId,
        role,
        createRule: extra?.createRule ?? false,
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
          || (extra?.createRule === true && result.ruleCreated !== true);
        const outcome: SaveOutcome = {
          role,
          ruleCreated: result.ruleCreated === true && !requiresReview,
          requiresReview,
          ...(typeof result.warning === 'string' ? { warning: result.warning } : {}),
        };
        setSaveOutcomes((prev) => ({ ...prev, [name]: outcome }));
        setState(name, 'saved');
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
    // Hide the proposal, but retain it as context for this entity's next request.
    setState(name, 'pending');
  }

  /* ── Enter manual mode (State 1 or 3 → State 6) ───────────────────── */
  function handleEnterManual(name: string, prefillRole?: string) {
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

  /* ── Loading spinner state ─────────────────────────────────────────── */
  if (!isOpen) return null;

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-hidden flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            {t('learning.onboardingTitle')}
            {remainingCandidates.length > 0 && (
              <span data-testid="pending-count" className="text-xs font-normal text-muted-foreground bg-muted px-2 py-0.5 rounded-full">
                {remainingCandidates.length}
              </span>
            )}
          </DialogTitle>
          <DialogDescription>{t('learning.onboardingDesc')}</DialogDescription>
        </DialogHeader>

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
        ) : remainingCandidates.length === 0 ? (
          <div className="py-12 text-center text-muted-foreground">
            <CheckCircle2 className="h-8 w-8 mx-auto mb-2 text-green-500" />
            <p>{t('learning.allClassified')}</p>
            <p className="text-xs mt-1">{t('learning.noPendingEntities')}</p>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto space-y-3 pr-1">
            {remainingCandidates.map((candidate) => {
              const name = candidate.id;
              const identityReady = candidate.identityStatus === 'KNOWN' && Boolean(candidate.resolvedEntityId);
              const state = getState(name);
              const suggestion = suggestions[name];
              const manualRole = manualRoles[name] ?? '';
              const desc = descriptions[name] ?? '';
              const customName = customRoleNames[name] ?? '';
              const entityError = entityErrors[name];
              const isOtro = manualRole === 'OTRO';
              const isCustom = manualRole === CUSTOM_ROLE;

              const directionLabel = (() => {
                const profile = classifyDirection(candidate.directionProfile);
                if (profile === 'credit') return t('learning.directionCredit');
                if (profile === 'debit') return t('learning.directionDebit');
                return t('learning.directionMixed');
              })();

              return (
                <div
                  key={candidate.id}
                  className="border rounded-lg p-4 space-y-3 bg-card shadow-sm"
                >
                  {/* ── Header: always visible ──────────────────────────── */}
                  <div className="flex items-center justify-between">
                    <h4 className="font-bold text-base truncate text-primary">
                      {candidate.canonicalName}
                      <span className="text-muted-foreground font-normal text-xs ml-1.5">
                        {t('learning.transactions').replace('{count}', String(candidate.occurrences))}
                        {' · '}
                        {directionLabel}
                      </span>
                    </h4>
                  </div>

                  {!identityReady && <EntityIdentityReview key={`${companyId}:${candidate.id}`} companyId={companyId}
                    observedName={candidate.canonicalName} locale={language} onConfirmed={(identity) => {
                      setCandidates(previous => previous.map(item => item.id === candidate.id
                        ? { ...item, canonicalName: identity.canonicalName, resolvedEntityId: identity.id, identityStatus: 'KNOWN' } : item));
                    }} />}
                  {identityReady && <>
                  {candidate.existingRelationship && !saveOutcomes[name] && (
                    <p className="text-xs text-muted-foreground">
                      {t('learning.recordedRelationship', { role: candidate.existingRelationship.role })}
                    </p>
                  )}
                  <p className="text-xs text-muted-foreground">{t('learning.relationshipConsequence')}</p>
                  {createRuleFlags[name] && (
                    <p className="text-xs text-muted-foreground">{t('learning.ruleConsequence')}</p>
                  )}

                  {(state === 'manual' || state === 'suggestion') && createRuleFlags[name] && (
                    <div className="space-y-1">
                      <Label htmlFor={`rule-direction-${candidate.id}`}>{t('learning.ruleDirectionLabel')}</Label>
                      <Select value={ruleDirection(name)} onValueChange={(value) => setRuleDirections((prev) => ({ ...prev, [name]: value }))}>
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
                    <div className="flex items-start gap-2 p-2.5 text-sm text-amber-700 bg-amber-50 dark:bg-amber-950 border border-amber-200 dark:border-amber-800 rounded-md">
                      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                      <span className="flex-1 text-xs">{entityError}</span>
                      {(entityError.includes('no configurada') || entityError.includes('not configured')) && (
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
                          {t('settings.aiConfigTab')}
                        </Button>
                      )}
                    </div>
                  )}

                  {candidate.movementGroups && <EntityMovementGroups key={candidate.id} groups={candidate.movementGroups} locale={language} />}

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
                      {suggestion.isNewRole ? (
                        /* ── NEW ROLE SUGGESTION ── */
                        <div className="p-3 border border-blue-200 dark:border-blue-800 rounded-md bg-blue-50 dark:bg-blue-950">
                          <div className="flex items-center gap-2 mb-2">
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-semibold bg-blue-100 dark:bg-blue-900 text-blue-700 dark:text-blue-300">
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
                          <span className={suggestion.confidence >= 0.7 ? 'text-green-600 text-xs ml-2' : 'text-yellow-600 text-xs ml-2'}>
                            {suggestion.confidence >= 0.7
                              ? t('learning.suggestionBanner.confidence', { percent: Math.round(suggestion.confidence * 100) })
                              : t('learning.suggestionBanner.lowConfidence', { percent: Math.round(suggestion.confidence * 100) })}
                          </span>

                          {accountGuidanceSection(candidate)}
                          {renderAutomationSection(name, t, createRuleFlags, setCreateRuleFlags, intentValues, setIntentValues, glAccountCodes, setGlAccountCodes, glAccounts, glAccountsLoading, glAccountsError, true, candidate.directionProfile.creditPct >= 0.85)}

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
                              ✅ {t('learning.suggestionBanner.newRoleUse')}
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
                          <div className="flex flex-col gap-1 mb-3">
                            <span className="text-xs font-medium text-muted-foreground">
                              {t('learning.suggestionBanner.title', {
                                role: ROLE_LABELS[suggestion.suggestedRole as EntityRole] || suggestion.suggestedRole,
                              })}
                            </span>
                            <span className="text-lg font-semibold text-foreground">
                              {ROLE_LABELS[suggestion.suggestedRole as EntityRole] || suggestion.suggestedRole}
                            </span>
                            <span className={suggestion.confidence >= 0.7 ? 'text-green-600 text-xs' : 'text-yellow-600 text-xs'}>
                              {suggestion.confidence >= 0.7
                                ? t('learning.suggestionBanner.confidence', { percent: Math.round(suggestion.confidence * 100) })
                                : t('learning.suggestionBanner.lowConfidence', { percent: Math.round(suggestion.confidence * 100) })}
                            </span>
                          </div>

                          {accountGuidanceSection(candidate)}
                          {renderAutomationSection(name, t, createRuleFlags, setCreateRuleFlags, intentValues, setIntentValues, glAccountCodes, setGlAccountCodes, glAccounts, glAccountsLoading, glAccountsError, true, candidate.directionProfile.creditPct >= 0.85)}

                          <div className="flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              className="h-8 text-sm"
                              data-testid="accept-suggestion-btn"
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
                              ✅ {t('learning.suggestionBanner.accept')}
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
                      {suggestion.explanation && (
                        <p className="text-sm text-muted-foreground">{suggestion.explanation}</p>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 text-xs"
                        onClick={() => handleAskAI(candidate)}
                      >
                        <RefreshCw className="h-3 w-3 mr-1" />
                        {t('learning.newSuggestion')}
                      </Button>
                    </div>
                  )}

                  {/* ════════════════════════════════════════════════════════
                      STATE 5: ERROR — retry
                     ════════════════════════════════════════════════════════ */}
                  {state === 'error' && (
                    <div className="flex items-center gap-2 p-3 text-sm border rounded-md bg-muted/30">
                      <AlertTriangle className="h-4 w-4 shrink-0" />
                      <span className="flex-1 text-muted-foreground text-xs">
                        {t('learning.suggestionBanner.error')}
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs"
                        onClick={() => handleAskAI(candidate)}
                      >
                        <RefreshCw className="h-3 w-3 mr-1" />
                        {t('learning.suggestionBanner.retry')}
                      </Button>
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
                          {renderAutomationSection(name, t, createRuleFlags, setCreateRuleFlags, intentValues, setIntentValues, glAccountCodes, setGlAccountCodes, glAccounts, glAccountsLoading, glAccountsError)}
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
                          {renderAutomationSection(name, t, createRuleFlags, setCreateRuleFlags, intentValues, setIntentValues, glAccountCodes, setGlAccountCodes, glAccounts, glAccountsLoading, glAccountsError)}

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
                  </>}
                </div>
              );
            })}
          </div>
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
