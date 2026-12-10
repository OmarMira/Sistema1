'use client';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { useLanguageStore } from '@/store/language-store';

export type BankProfilePreview = {
  bankName: string;
  transactionCount: number;
  openingBalance: number;
  closingBalance: number;
  inflows: number;
  outflows: number;
  mathValid: boolean;
  warnings: string[];
  proposal: { config: Record<string, unknown>; fingerprints: string[] };
};

export function BankProfilePreviewDialog({ open, busy, preview, onClose, onDecision }: {
  open: boolean;
  busy: boolean;
  preview: BankProfilePreview;
  onClose: () => void;
  onDecision: (decision: 'accept' | 'reject') => void;
}) {
  const t = useLanguageStore((state) => state.t);
  const amount = (value: number) => value.toLocaleString(undefined, { maximumFractionDigits: 6 });
  const values = [
    [t('importPage.profileTransactions'), String(preview.transactionCount)],
    [t('importPage.profileOpeningBalance'), amount(preview.openingBalance)],
    [t('importPage.profileInflows'), amount(preview.inflows)],
    [t('importPage.profileOutflows'), amount(preview.outflows)],
    [t('importPage.profileClosingBalance'), amount(preview.closingBalance)],
  ];
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>{t('importPage.profileTitle')}</DialogTitle>
          <DialogDescription>{t('importPage.profileDescription')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div>
            <p className="text-sm text-muted-foreground">{t('importPage.profileBank')}</p>
            <p className="font-medium break-words">{preview.bankName}</p>
            <p className="text-sm text-muted-foreground">{String(preview.proposal.config.layoutType ?? '')}</p>
          </div>
          <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
            {values.map(([label, value]) => <div key={label}><dt className="text-muted-foreground">{label}</dt><dd className="font-medium">{value}</dd></div>)}
          </dl>
          <p className="text-sm" role="status">{preview.mathValid ? t('importPage.profileMathMatches') : t('importPage.profileMathMismatch')}</p>
          {preview.warnings.length > 0 && <div className="rounded-md border p-3 text-sm">
            <p className="font-medium">{t('importPage.profileWarnings')}</p>
            <ul className="list-disc pl-5">{preview.warnings.map((warning, index) => <li key={index} className="break-words">{warning}</li>)}</ul>
          </div>}
          <details className="text-sm">
            <summary className="cursor-pointer font-medium">{t('importPage.profileTechnicalDetails')}</summary>
            <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3">{JSON.stringify(preview.proposal, null, 2)}</pre>
          </details>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>{t('common.cancel')}</Button>
          <Button variant="outline" onClick={() => onDecision('reject')} disabled={busy}>{t('importPage.profileReject')}</Button>
          <Button onClick={() => onDecision('accept')} disabled={busy}>{t('importPage.profileApprove')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
