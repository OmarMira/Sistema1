'use client';

import { useCallback, useEffect, useState } from 'react';
import { Loader2, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useLanguageStore } from '@/store/language-store';
import { useAuthStore } from '@/store/auth-store';
import { toast } from 'sonner';

/* ─── Types ─── */

/**
 * One durable rule application (RuleApplyRecord) as listed by
 * GET /api/bank-rules/applications, and revertible through
 * POST /api/bank-rules/applications/[id]/rollback.
 */
interface AppliedBatch {
  id: string;
  ruleName: string | null;
  appliedAt: string;
  transactionCount: number;
}

/* ─── Helpers ─── */

/** Narrow the server payload at the trust boundary; anything else is ignored. */
function parseBatches(payload: unknown): AppliedBatch[] {
  const rows = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) return [];
  return rows.filter((row): row is AppliedBatch => {
    if (!row || typeof row !== 'object') return false;
    const batch = row as Partial<AppliedBatch>;
    return (
      typeof batch.id === 'string' &&
      (batch.ruleName === null || typeof batch.ruleName === 'string') &&
      typeof batch.appliedAt === 'string' &&
      typeof batch.transactionCount === 'number'
    );
  });
}

/* ─── Component ─── */

export function AppliedBatchesPanel({ refreshToken = 0 }: { refreshToken?: number }) {
  const t = useLanguageStore((s) => s.t);
  const activeCompany = useAuthStore((s) => s.activeCompany);
  const companyId = activeCompany?.id ?? null;

  const [batches, setBatches] = useState<AppliedBatch[]>([]);
  const [confirmBatch, setConfirmBatch] = useState<AppliedBatch | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  // The list is a convenience, never a gate: a failed read leaves the rules
  // screen untouched and simply shows no revertible applications.
  const fetchBatches = useCallback(async () => {
    if (!companyId) {
      setBatches([]);
      return;
    }
    try {
      const res = await fetch(`/api/bank-rules/applications?companyId=${companyId}`);
      if (!res.ok) return;
      setBatches(parseBatches(await res.json()));
    } catch {
      setBatches([]);
    }
  }, [companyId]);

  // refreshToken changes after a new application, so a batch that was just
  // applied shows up here without a page reload.
  useEffect(() => {
    fetchBatches();
  }, [fetchBatches, refreshToken]);

  const closeConfirmation = () => {
    setConfirmBatch(null);
    setUndoError(null);
  };

  const handleUndo = async () => {
    if (!confirmBatch || !companyId) return;
    setUndoing(true);
    setUndoError(null);
    try {
      const res = await fetch(
        `/api/bank-rules/applications/${confirmBatch.id}/rollback?companyId=${companyId}`,
        {
          method: 'POST',
        },
      );
      if (!res.ok) {
        // The server names what blocks the revert — how many movements are
        // already reconciled and which ones — so it is shown verbatim and the
        // batch stays listed: nothing was undone.
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        const serverMessage = body?.error;
        setUndoError(
          typeof serverMessage === 'string' && serverMessage.trim().length > 0
            ? serverMessage
            : t('bankRules.appliedBatches.undoFailed'),
        );
        return;
      }
      closeConfirmation();
      toast.success(t('bankRules.appliedBatches.undoSuccess'));
      await fetchBatches();
    } catch {
      setUndoError(t('bankRules.appliedBatches.undoFailed'));
    } finally {
      setUndoing(false);
    }
  };

  if (batches.length === 0) return null;

  return (
    <div className="space-y-3" data-testid="applied-batches">
      <div>
        <h3 className="text-lg font-semibold tracking-tight">
          {t('bankRules.appliedBatches.title')}
        </h3>
        <p className="text-sm text-muted-foreground mt-1">
          {t('bankRules.appliedBatches.description')}
        </p>
      </div>

      <Card>
        <CardContent className="p-0">
          <div className="overflow-x-auto">
            <Table className="min-w-max">
              <TableHeader>
                <TableRow>
                  <TableHead className="min-w-[240px] whitespace-normal">
                    {t('bankRules.appliedBatches.ruleLabel')}
                  </TableHead>
                  <TableHead className="min-w-[180px] whitespace-normal">
                    {t('bankRules.appliedBatches.appliedAtLabel')}
                  </TableHead>
                  <TableHead className="text-center whitespace-nowrap min-w-[120px]">
                    {t('bankRules.appliedBatches.movementsLabel')}
                  </TableHead>
                  <TableHead className="text-right whitespace-nowrap min-w-[180px]">
                    {t('common.actions')}
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {batches.map((batch) => (
                  <TableRow key={batch.id} data-testid={`applied-batch-${batch.id}`}>
                    <TableCell className="font-medium min-w-[240px] whitespace-normal">
                      {batch.ruleName ?? t('bankRules.appliedBatches.unknownRule')}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground min-w-[180px] whitespace-normal">
                      {new Date(batch.appliedAt).toLocaleString()}
                    </TableCell>
                    <TableCell className="text-center">
                      <Badge variant="secondary" className="font-mono">
                        {batch.transactionCount}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      {batch.transactionCount > 0 && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="gap-2"
                          data-testid={`undo-application-${batch.id}`}
                          onClick={() => {
                            setUndoError(null);
                            setConfirmBatch(batch);
                          }}
                        >
                          <RotateCcw className="size-3.5" />
                          {t('bankRules.appliedBatches.undo')}
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      {/* Confirmation: the rule and the movement count are always stated, and
          nothing is sent until the user confirms. */}
      <AlertDialog
        open={confirmBatch !== null}
        onOpenChange={(open) => {
          if (!open) closeConfirmation();
        }}
      >
        <AlertDialogContent data-testid="undo-application-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('bankRules.appliedBatches.undoConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirmBatch &&
                t('bankRules.appliedBatches.undoConfirmDesc')
                  .replace(
                    '{rule}',
                    confirmBatch.ruleName ?? t('bankRules.appliedBatches.unknownRule'),
                  )
                  .replace('{count}', String(confirmBatch.transactionCount))}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {undoError && (
            <p data-testid="undo-application-error" className="text-sm text-destructive break-words">
              {undoError}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <Button
              data-testid="undo-application-confirm-btn"
              onClick={handleUndo}
              disabled={undoing}
              className="gap-2"
            >
              {undoing && <Loader2 className="size-4 animate-spin" />}
              {t('bankRules.appliedBatches.undoConfirmAction')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
