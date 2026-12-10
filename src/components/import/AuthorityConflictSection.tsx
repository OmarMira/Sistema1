'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Loader2, ShieldAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';
import { useLanguageStore } from '@/store/language-store';
import { AccountSelector, type GlAccountOption } from '@/components/spa/journal/AccountSelector';
import { logger } from '@/lib/logger';

export interface AuthorityConflictItem {
  approvalId: string;
  status: string;
  requestedBy: string;
  requestedAt: string;
  conflictReason:
    | 'rule_vs_authorized_pattern'
    | 'rule_engine_ambiguous_vs_knowledge'
    | 'active_rule_missing_effective_gl_vs_knowledge'
    | 'rule_engine_unavailable_vs_knowledge';
  transaction: {
    id: string;
    importHash: string | null;
    statementId: string;
    bankAccountId: string;
    date: string;
    amount: number;
    description: string;
    reference: string | null;
    glAccountId: string | null;
    matchedRuleId: string | null;
    journalEntryId: string | null;
    isReconciled: boolean;
    isIgnored: boolean;
  };
  ruleCandidate: {
    engineMode: 'legacy' | 'precedence' | 'v2';
    status: 'matched' | 'no_match' | 'ambiguous' | 'invalid' | 'unavailable';
    matchedRuleId: string | null;
    glAccountId: string | null;
    candidateRuleIds: string[];
    reason: string;
    errorCode?: string;
  };
  knowledgeCandidate: {
    kind: 'legacy_certain' | 's10_authorized_pattern';
    entityId: string;
    memoryItemId: string | null;
    authorizedPatternId: string | null;
    glAccountId: string;
  };
  validity: {
    movementEligible: boolean;
    canApplyRule: boolean;
    canApplyPattern: boolean;
    staleReasons: string[];
  };
}

export type ConflictFetchState = 'loading' | 'loaded' | 'error';

export interface ConflictStateSnapshot {
  status: ConflictFetchState;
  transactionIds: string[];
}

interface AuthorityConflictSectionProps {
  companyId: string;
  accounts: GlAccountOption[];
  onConflictStateChange?: (state: ConflictStateSnapshot) => void;
  onConflictResolved?: () => void;
}

type PendingChoice =
  | { approvalId: string; decision: 'APPLY_RULE' }
  | { approvalId: string; decision: 'APPLY_PATTERN' }
  | { approvalId: string; decision: 'MANUAL_GL'; glAccountId: string | null };

function formatAccountLabel(accounts: GlAccountOption[], glAccountId: string | null): string {
  if (!glAccountId) return '-';
  const acct = accounts.find((a) => a.id === glAccountId);
  return acct ? `${acct.code} ${acct.name}` : glAccountId;
}

export function AuthorityConflictSection({
  companyId,
  accounts,
  onConflictStateChange,
  onConflictResolved,
}: AuthorityConflictSectionProps) {
  const t = useLanguageStore((s) => s.t);
  const onStateChangeRef = useRef(onConflictStateChange);
  const onResolvedRef = useRef(onConflictResolved);
  useEffect(() => {
    onStateChangeRef.current = onConflictStateChange;
    onResolvedRef.current = onConflictResolved;
  });

  const [fetchState, setFetchState] = useState<ConflictFetchState>('loading');
  const [conflicts, setConflicts] = useState<AuthorityConflictItem[]>([]);
  const [pendingChoice, setPendingChoice] = useState<PendingChoice | null>(null);
  const [submittingId, setSubmittingId] = useState<string | null>(null);

  const fetchConflicts = useCallback(async () => {
    setFetchState('loading');
    onStateChangeRef.current?.({ status: 'loading', transactionIds: [] });
    try {
      const res = await fetch(
        `/api/import/authority-conflicts?status=pending&companyId=${companyId}`,
      );
      if (!res.ok) {
        throw new Error(`status ${res.status}`);
      }
      const data = (await res.json()) as { conflicts?: AuthorityConflictItem[] };
      if (!Array.isArray(data?.conflicts)) {
        throw new Error('Malformed authority conflicts payload');
      }
      setConflicts(data.conflicts);
      setFetchState('loaded');
      onStateChangeRef.current?.({
        status: 'loaded',
        transactionIds: data.conflicts.map((c) => c.transaction.id),
      });
    } catch (error) {
      logger.error('Failed to load authority conflicts', { error: String(error) });
      setFetchState('error');
      onStateChangeRef.current?.({ status: 'error', transactionIds: [] });
    }
  }, [companyId]);

  useEffect(() => {
    void fetchConflicts();
  }, [fetchConflicts]);

  const reasonText = (reason: AuthorityConflictItem['conflictReason']) => {
    switch (reason) {
      case 'rule_vs_authorized_pattern':
        return t('banks.authorityConflicts.reasons.rule_vs_authorized_pattern');
      case 'rule_engine_ambiguous_vs_knowledge':
        return t('banks.authorityConflicts.reasons.rule_engine_ambiguous_vs_knowledge');
      case 'active_rule_missing_effective_gl_vs_knowledge':
        return t('banks.authorityConflicts.reasons.active_rule_missing_effective_gl_vs_knowledge');
      case 'rule_engine_unavailable_vs_knowledge':
        return t('banks.authorityConflicts.reasons.rule_engine_unavailable_vs_knowledge');
    }
  };

  const confirmResolution = async (item: AuthorityConflictItem) => {
    if (!pendingChoice || pendingChoice.approvalId !== item.approvalId || submittingId) return;
    if (pendingChoice.decision === 'MANUAL_GL' && !pendingChoice.glAccountId) return;

    const payload =
      pendingChoice.decision === 'MANUAL_GL'
        ? { decision: 'MANUAL_GL', glAccountId: pendingChoice.glAccountId }
        : { decision: pendingChoice.decision };

    setSubmittingId(item.approvalId);
    try {
      const res = await fetch(
        `/api/import/authority-conflicts/${item.approvalId}/resolve?companyId=${companyId}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );

      if (res.ok) {
        toast.success(t('banks.authorityConflicts.resolvedSuccess'));
        setPendingChoice(null);
        await fetchConflicts();
        onResolvedRef.current?.();
        return;
      }

      const errBody = (await res.json().catch(() => null)) as {
        error?: string;
        code?: string;
      } | null;

      if (res.status === 409 && errBody?.code === 'CONFLICT_STALE') {
        toast.error(t('banks.authorityConflicts.staleError'));
        setPendingChoice(null);
        await fetchConflicts();
        return;
      }

      if (res.status === 409) {
        toast.error(errBody?.error ?? t('banks.authorityConflicts.alreadyResolved'));
        setPendingChoice(null);
        await fetchConflicts();
        onResolvedRef.current?.();
        return;
      }

      if (res.status === 404) {
        toast.error(t('banks.authorityConflicts.notFound'));
        setPendingChoice(null);
        await fetchConflicts();
        onResolvedRef.current?.();
        return;
      }

      if (res.status === 401 || res.status === 403) {
        toast.error(errBody?.error ?? t('banks.authorityConflicts.accessError'));
        return;
      }

      toast.error(errBody?.error ?? t('banks.authorityConflicts.resolveFailed'));
    } catch (error) {
      logger.error('Failed to resolve authority conflict', { error: String(error) });
      toast.error(t('banks.authorityConflicts.resolveFailed'));
    } finally {
      setSubmittingId(null);
    }
  };

  if (fetchState === 'loading') {
    return (
      <div
        data-testid="authority-conflicts-loading"
        className="flex items-center gap-2 py-3 text-sm text-muted-foreground"
      >
        <Loader2 className="size-4 animate-spin" />
        {t('banks.authorityConflicts.loading')}
      </div>
    );
  }

  if (fetchState === 'error') {
    return (
      <div
        data-testid="authority-conflicts-error"
        className="space-y-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-center"
      >
        <p className="text-sm text-destructive">{t('banks.authorityConflicts.loadError')}</p>
        <Button
          data-testid="authority-conflicts-retry"
          variant="outline"
          size="sm"
          onClick={() => void fetchConflicts()}
        >
          {t('banks.importReview.retry')}
        </Button>
      </div>
    );
  }

  if (conflicts.length === 0) {
    return (
      <div data-testid="authority-conflicts-empty" className="py-2 text-center">
        <p className="text-xs text-muted-foreground">{t('banks.authorityConflicts.empty')}</p>
      </div>
    );
  }

  return (
    <section data-testid="authority-conflict-section" className="space-y-3">
      <div className="flex items-center gap-2 text-sm font-medium text-amber-700 dark:text-amber-400">
        <ShieldAlert className="size-4" />
        {t('banks.authorityConflicts.title')}
      </div>

      {conflicts.map((item) => {
        const isSelectedForItem = pendingChoice?.approvalId === item.approvalId;
        const selectedDecision = isSelectedForItem ? pendingChoice.decision : null;
        const submitting = submittingId !== null;
        const ruleAccountLabel = item.ruleCandidate.glAccountId
          ? formatAccountLabel(accounts, item.ruleCandidate.glAccountId)
          : t('banks.authorityConflicts.unavailableOption');
        const patternAccountLabel = formatAccountLabel(accounts, item.knowledgeCandidate.glAccountId);
        const canConfirm =
          isSelectedForItem &&
          !submitting &&
          (pendingChoice.decision !== 'MANUAL_GL' || Boolean(pendingChoice.glAccountId));

        return (
          <div
            key={item.approvalId}
            data-testid="authority-conflict-item"
            data-approval-id={item.approvalId}
            className="space-y-3 rounded-md border border-amber-300/60 bg-amber-50/30 p-3 dark:border-amber-800/60 dark:bg-amber-950/20"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-0.5">
                <p className="text-sm font-medium">{item.transaction.description}</p>
                <p className="text-xs text-muted-foreground">
                  {new Date(item.transaction.date).toLocaleDateString()} ·{' '}
                  {item.transaction.amount.toFixed(2)}
                </p>
              </div>
              <Badge variant="outline" className="text-[11px]">
                {t('banks.authorityConflicts.pendingBadge')}
              </Badge>
            </div>

            <p className="text-xs text-muted-foreground" data-testid="conflict-reason-text">
              <span className="font-medium text-foreground">
                {t('banks.authorityConflicts.reasonLabel')}:
              </span>{' '}
              {reasonText(item.conflictReason)}
            </p>

            <div className="grid gap-2 sm:grid-cols-2 text-xs">
              <div
                data-testid="conflict-rule-candidate"
                className="rounded border bg-background p-2 space-y-1"
              >
                <div className="flex items-center justify-between gap-1 font-medium">
                  <span>{t('banks.authorityConflicts.ruleProposal')}</span>
                  {!item.validity.canApplyRule && (
                    <Badge variant="destructive" className="text-[10px]">
                      {t('banks.authorityConflicts.unavailableOption')}
                    </Badge>
                  )}
                </div>
                <p data-testid="conflict-rule-gl">{ruleAccountLabel}</p>
                {item.ruleCandidate.matchedRuleId && (
                  <p className="text-[11px] text-muted-foreground font-mono truncate">
                    {item.ruleCandidate.matchedRuleId}
                  </p>
                )}
              </div>

              <div
                data-testid="conflict-pattern-candidate"
                className="rounded border bg-background p-2 space-y-1"
              >
                <div className="flex items-center justify-between gap-1 font-medium">
                  <span>{t('banks.authorityConflicts.patternProposal')}</span>
                  {!item.validity.canApplyPattern && (
                    <Badge variant="destructive" className="text-[10px]">
                      {t('banks.authorityConflicts.unavailableOption')}
                    </Badge>
                  )}
                </div>
                <p data-testid="conflict-pattern-gl">{patternAccountLabel}</p>
                {item.knowledgeCandidate.authorizedPatternId && (
                  <p className="text-[11px] text-muted-foreground font-mono truncate">
                    {item.knowledgeCandidate.authorizedPatternId}
                  </p>
                )}
              </div>
            </div>

            {item.validity.staleReasons.length > 0 && (
              <div
                data-testid="conflict-stale-notice"
                className="flex items-start gap-2 rounded border border-amber-400/50 bg-amber-100/40 p-2 text-xs text-amber-900 dark:bg-amber-950/40 dark:text-amber-200"
              >
                <AlertTriangle className="size-3.5 mt-0.5 shrink-0" />
                <div>
                  <p className="font-medium">{t('banks.authorityConflicts.staleNotice')}</p>
                  <p className="font-mono text-[11px]">{item.validity.staleReasons.join(', ')}</p>
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant={selectedDecision === 'APPLY_RULE' ? 'default' : 'outline'}
                data-testid={`conflict-choose-rule-${item.approvalId}`}
                disabled={submitting || !item.validity.canApplyRule}
                onClick={() =>
                  setPendingChoice({ approvalId: item.approvalId, decision: 'APPLY_RULE' })
                }
              >
                {t('banks.authorityConflicts.chooseApplyRule')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={selectedDecision === 'APPLY_PATTERN' ? 'default' : 'outline'}
                data-testid={`conflict-choose-pattern-${item.approvalId}`}
                disabled={submitting || !item.validity.canApplyPattern}
                onClick={() =>
                  setPendingChoice({ approvalId: item.approvalId, decision: 'APPLY_PATTERN' })
                }
              >
                {t('banks.authorityConflicts.chooseApplyPattern')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant={selectedDecision === 'MANUAL_GL' ? 'default' : 'outline'}
                data-testid={`conflict-choose-manual-${item.approvalId}`}
                disabled={submitting || !item.validity.movementEligible}
                onClick={() =>
                  setPendingChoice({
                    approvalId: item.approvalId,
                    decision: 'MANUAL_GL',
                    glAccountId: null,
                  })
                }
              >
                {t('banks.authorityConflicts.chooseManualGl')}
              </Button>
            </div>

            {isSelectedForItem && (
              <div
                data-testid={`conflict-confirm-panel-${item.approvalId}`}
                className="space-y-3 rounded border bg-background p-3"
              >
                <p className="text-xs font-medium">
                  {t('banks.authorityConflicts.selectedActionLabel')}:{' '}
                  <span className="font-mono">{pendingChoice.decision}</span>
                </p>

                {pendingChoice.decision === 'MANUAL_GL' && (
                  <div className="space-y-1">
                    <p className="text-xs text-muted-foreground">
                      {t('banks.authorityConflicts.manualGlOption')}
                    </p>
                    <AccountSelector
                      accounts={accounts}
                      value={pendingChoice.glAccountId}
                      onChange={(glId) =>
                        setPendingChoice({
                          approvalId: item.approvalId,
                          decision: 'MANUAL_GL',
                          glAccountId: glId,
                        })
                      }
                      placeholder={t('banks.importReview.selectAccount')}
                    />
                  </div>
                )}

                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    data-testid="confirm-conflict-resolution-btn"
                    disabled={!canConfirm}
                    onClick={() => void confirmResolution(item)}
                  >
                    {submittingId === item.approvalId ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        {t('banks.authorityConflicts.confirming')}
                      </>
                    ) : (
                      t('banks.authorityConflicts.confirmResolution')
                    )}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    data-testid="cancel-conflict-selection-btn"
                    disabled={submitting}
                    onClick={() => setPendingChoice(null)}
                  >
                    {t('banks.authorityConflicts.cancelSelection')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </section>
  );
}
