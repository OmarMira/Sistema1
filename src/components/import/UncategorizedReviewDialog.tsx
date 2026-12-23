'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { CheckCircle2, ClipboardList, Loader2, Tag } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { toast } from 'sonner';
import { useLanguageStore } from '@/store/language-store';
import { useAuthStore } from '@/store/auth-store';
import { AccountSelector, type GlAccountOption } from '@/components/spa/journal/AccountSelector';
import { AiProposalSection } from '@/components/import/AiProposalSection';
import {
  AuthorityConflictSection,
  type ConflictStateSnapshot,
} from '@/components/import/AuthorityConflictSection';
import { logger } from '@/lib/logger';
import { MovementBreakdownForm } from './MovementBreakdownForm';
import { requiresMovementBreakdown } from '@/lib/services/movement-breakdown-policy';

interface UncategorizedTransaction {
  id: string;
  date: string;
  description: string;
  amount: number;
  direction: 'credit' | 'debit';
  glAccountId: string | null;
  isReconciled: boolean;
  bankAccountId: string;
  bankAccountName: string;
}

interface ReviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

type FetchState = 'loading' | 'loaded' | 'error';

export function UncategorizedReviewDialog({ open, onOpenChange }: ReviewDialogProps) {
  const t = useLanguageStore((s) => s.t);
  const language = useLanguageStore((s) => s.language);
  const activeCompany = useAuthStore((s) => s.activeCompany);
  const companyId = activeCompany?.id ?? null;

  const [fetchState, setFetchState] = useState<FetchState>('loading');
  const [transactions, setTransactions] = useState<UncategorizedTransaction[]>([]);
  const [accounts, setAccounts] = useState<GlAccountOption[]>([]);
  const [selectedTxId, setSelectedTxId] = useState<string | null>(null);
  const [selectedGlId, setSelectedGlId] = useState<string | null>(null);
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  // BankTransaction ids that currently hold a pending AI proposal — the
  // legacy PATCH action is suppressed for these rows (S10 §10): a proposal
  // is resolved ONLY via the certified POST /api/import/ai-proposals.
  const [pendingProposalTxIds, setPendingProposalTxIds] = useState<Set<string>>(
    () => new Set(),
  );
  // Authority conflicts lock the row against legacy PATCH while loading,
  // failing to load, or listing a pending conflict for that transaction.
  const [conflictState, setConflictState] = useState<{
    status: ConflictStateSnapshot['status'];
    transactionIds: Set<string>;
  }>(() => ({ status: 'loading', transactionIds: new Set() }));

  const fetchQueue = useCallback(async () => {
    if (!companyId) return;
    setFetchState('loading');
    try {
      const [queueRes, accountsRes] = await Promise.all([
        fetch(
          `/api/transactions?classificationStatus=uncategorized&companyId=${companyId}`,
        ),
        fetch(`/api/journal/accounts?companyId=${companyId}`),
      ]);
      if (!queueRes.ok || !accountsRes.ok) {
        throw new Error('Failed to load review data');
      }
      const queueData = await queueRes.json();
      const accountsData = await accountsRes.json();
      setTransactions(queueData.transactions ?? []);
      setAccounts(accountsData.accounts ?? []);
      setFetchState('loaded');
    } catch (error) {
      logger.error('Failed to load uncategorized review data', { error: String(error) });
      setFetchState('error');
    }
  }, [companyId]);

  useEffect(() => {
    if (open) {
      setConflictState({ status: 'loading', transactionIds: new Set() });
      void fetchQueue();
      setSelectedTxId(null);
      setSelectedGlId(null);
    }
  }, [open, fetchQueue]);

  const conflictsUnavailable = conflictState.status !== 'loaded';

  const isRowProtected = useCallback(
    (txId: string) =>
      pendingProposalTxIds.has(txId) ||
      conflictState.transactionIds.has(txId) ||
      conflictsUnavailable,
    [pendingProposalTxIds, conflictState.transactionIds, conflictsUnavailable],
  );

  const handleSelectTx = (tx: UncategorizedTransaction) => {
    // S10 §10 + Etapa 2B: rows with a pending AI proposal, a pending
    // authority conflict, or unverified conflict state never enter legacy PATCH.
    if (isRowProtected(tx.id)) return;
    setSelectedTxId(tx.id);
    setSelectedGlId(null);
  };

  const handlePendingProposalsChange = useCallback((ids: string[]) => {
    setPendingProposalTxIds(new Set(ids));
  }, []);

  const handleConflictStateChange = useCallback((snapshot: ConflictStateSnapshot) => {
    setConflictState({
      status: snapshot.status,
      transactionIds: new Set(snapshot.transactionIds),
    });
  }, []);

  // Drop any active legacy selection immediately if the row becomes protected.
  useEffect(() => {
    if (selectedTxId && isRowProtected(selectedTxId)) {
      setSelectedTxId(null);
      setSelectedGlId(null);
    }
  }, [isRowProtected, selectedTxId]);

  const handleProposalResolved = useCallback(() => {
    // A proposal or conflict decision re-classifies the transaction server-side,
    // so the uncategorized queue is re-fetched to stay authoritative.
    void fetchQueue();
  }, [fetchQueue]);

  const handleConfirm = async () => {
    if (!selectedTxId || !selectedGlId || submittingId || isRowProtected(selectedTxId)) return;
    setSubmittingId(selectedTxId);
    try {
      // Single authority: the existing PATCH /api/transactions/[id].
      // It performs accounting + journal + learning + confidence + conflicts.
      // §GAP8-2A: this dialog is the post-import review flow (only consumer:
      // ImportPage), so it propagates the correction provenance as
      // 'import_correction' — the authority records it, nothing else changes.
      const res = await fetch(`/api/transactions/${selectedTxId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          glAccountId: selectedGlId,
          source: 'import_correction',
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        toast.error(errBody?.error ?? t('banks.importReview.classifyFailed'));
        return;
      }
      toast.success(t('banks.importReview.classified'));
      // Server-authoritative refresh — no optimistic removal.
      setTransactions((prev) => prev.filter((tx) => tx.id !== selectedTxId));
      setSelectedTxId(null);
      setSelectedGlId(null);
    } catch (error) {
      logger.error('Failed to classify transaction', { error: String(error) });
      toast.error(t('banks.importReview.classifyFailed'));
    } finally {
      setSubmittingId(null);
    }
  };

  const selectedTx = transactions.find((tx) => tx.id === selectedTxId) ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-4xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ClipboardList className="size-5" />
            {t('banks.importReview.title')}
          </DialogTitle>
          <DialogDescription>{t('banks.importReview.description')}</DialogDescription>
        </DialogHeader>

        {companyId && (
          <AuthorityConflictSection
            companyId={companyId}
            accounts={accounts}
            onConflictStateChange={handleConflictStateChange}
            onConflictResolved={handleProposalResolved}
          />
        )}

        {companyId && (
          <AiProposalSection
            companyId={companyId}
            accounts={accounts}
            onPendingProposalsChange={handlePendingProposalsChange}
            onProposalResolved={handleProposalResolved}
          />
        )}

        {fetchState === 'loading' && (
          <div className="flex items-center justify-center gap-2 py-10 text-muted-foreground">
            <Loader2 className="size-5 animate-spin" />
            {t('banks.importReview.loading')}
          </div>
        )}

        {fetchState === 'error' && (
          <div className="py-10 text-center space-y-3">
            <p className="text-sm text-destructive">{t('banks.importReview.loadError')}</p>
            <Button variant="outline" onClick={() => void fetchQueue()}>
              {t('banks.importReview.retry')}
            </Button>
          </div>
        )}

        {fetchState === 'loaded' && transactions.length === 0 && (
          <div className="flex flex-col items-center justify-center gap-2 py-10 text-center">
            <CheckCircle2 className="size-10 text-success-text" />
            <p className="text-sm text-muted-foreground">{t('banks.importReview.empty')}</p>
          </div>
        )}

        {fetchState === 'loaded' && transactions.length > 0 && (
          <div className="space-y-4">
            {conflictState.status === 'error' && (
              <p
                data-testid="conflicts-unavailable-banner"
                className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive"
              >
                {t('banks.authorityConflicts.blockedWhileUnavailable')}
              </p>
            )}
            <div className="rounded-md border overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('banks.importReview.date')}</TableHead>
                    <TableHead>{t('banks.importReview.descriptionLabel')}</TableHead>
                    <TableHead className="text-right">{t('banks.importReview.amount')}</TableHead>
                    <TableHead>{t('banks.importReview.account')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {transactions.map((tx) => {
                    const proposalPending = pendingProposalTxIds.has(tx.id);
                    const conflictPending = conflictState.transactionIds.has(tx.id);
                    const rowDisabled = isRowProtected(tx.id);
                    return (
                      <TableRow
                        key={tx.id}
                        data-testid={`review-row-${tx.id}`}
                        data-proposal-pending={proposalPending ? 'true' : 'false'}
                        data-conflict-pending={conflictPending ? 'true' : 'false'}
                        aria-disabled={rowDisabled}
                        className={
                          rowDisabled
                            ? 'opacity-60'
                            : selectedTxId === tx.id
                              ? 'bg-primary/5 cursor-pointer'
                              : 'cursor-pointer'
                        }
                        onClick={() => handleSelectTx(tx)}
                      >
                        <TableCell className="whitespace-nowrap">
                          {new Date(tx.date).toLocaleDateString(undefined, { timeZone: 'UTC' })}
                        </TableCell>
                        <TableCell className="max-w-[220px] truncate">
                          <span className="block truncate">{tx.description}</span>
                          {!tx.isReconciled && requiresMovementBreakdown(tx.description) && (
                            <Badge variant="outline" className="mt-0.5 text-[10px]">
                              {language === 'es' ? 'Requiere desglose' : 'Needs breakdown'}
                            </Badge>
                          )}
                          {conflictPending && (
                            <Badge
                              variant="outline"
                              className="mt-0.5 text-[10px]"
                              data-testid={`conflict-pending-badge-${tx.id}`}
                            >
                              {t('banks.authorityConflicts.pendingBadge')}
                            </Badge>
                          )}
                          {proposalPending && (
                            <Badge
                              variant="outline"
                              className="mt-0.5 text-[10px]"
                              data-testid={`proposal-pending-badge-${tx.id}`}
                            >
                              {t('banks.aiProposals.pendingBadge')}
                            </Badge>
                          )}
                          {tx.isReconciled && (
                            <Badge
                              variant="outline"
                              className="mt-0.5 text-[10px]"
                              data-testid={`reconciled-badge-${tx.id}`}
                            >
                              {t('banks.importReview.reconciled')}
                            </Badge>
                          )}
                        </TableCell>
                        <TableCell
                          className={`text-right font-mono ${
                            tx.direction === 'credit' ? 'text-success-text' : 'text-rose-600'
                          }`}
                        >
                          {tx.amount.toFixed(2)}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline">{tx.bankAccountName}</Badge>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            {selectedTx && !isRowProtected(selectedTx.id) && (
              <div className="space-y-3 rounded-md border p-3">
                <div className="flex items-center gap-2 text-sm font-medium">
                  <Tag className="size-4" />
                  {t('banks.importReview.classifyTitle')}
                </div>
                <p className="text-xs text-muted-foreground">
                  {new Date(selectedTx.date).toLocaleDateString(undefined, { timeZone: 'UTC' })} · {selectedTx.description} ·{' '}
                  {selectedTx.amount.toFixed(2)}
                </p>
                {!selectedTx.isReconciled && requiresMovementBreakdown(selectedTx.description) ? (
                  <MovementBreakdownForm key={selectedTx.id} transaction={selectedTx} accounts={accounts} companyId={companyId ?? ''}
                    onResolved={() => { void fetchQueue(); setSelectedTxId(null); setSelectedGlId(null); }} />
                ) : <>
                <AccountSelector
                  accounts={accounts}
                  value={selectedGlId}
                  onChange={(id) => setSelectedGlId(id)}
                  placeholder={t('banks.importReview.selectAccount')}
                />
                <DialogFooter>
                  <Button
                    data-testid="confirm-classify-btn"
                    onClick={() => void handleConfirm()}
                    disabled={!selectedGlId || submittingId !== null}
                  >
                    {submittingId ? (
                      <>
                        <Loader2 className="size-4 animate-spin" />
                        {t('banks.importReview.submitting')}
                      </>
                    ) : (
                      t('banks.importReview.confirm')
                    )}
                  </Button>
                </DialogFooter>
                </>}
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
