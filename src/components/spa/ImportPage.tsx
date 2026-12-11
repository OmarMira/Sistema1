'use client';

import React, { useState, useEffect, useCallback, useLayoutEffect, useRef } from 'react';
import {
  Loader2,
  AlertCircle,
  Clock,
  BarChart3,
  Landmark,
  RefreshCcw,
  FileUp,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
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
import { useAuthStore, type Company } from '@/store/auth-store';
import { useLanguageStore } from '@/store/language-store';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { AccountSelector, type GlAccountOption } from './journal/AccountSelector';
import { EntityOnboardingModal } from '@/components/learning/EntityOnboardingModal';
import { logger } from '@/lib/logger';
import { firstFreeChildCode } from '@/lib/accounting/first-free-child-code';
import { ImportDropZone } from '@/components/import/ImportDropZone';
import { ImportResultDialog } from '@/components/import/ImportResultDialog';
import { UncategorizedReviewDialog } from '@/components/import/UncategorizedReviewDialog';
import { MismatchWarningDialog } from '@/components/import/MismatchWarningDialog';
import { BankProfilePreviewDialog, type BankProfilePreview } from '@/components/import/BankProfilePreviewDialog';
import {
  type BankAccountOption,
  type ImportStatement,
  type ImportResult,
  type ValidationResult,
  CURRENCIES,
  getFileIcon,
  getFormatBadge,
  formatDateShort,
} from '@/lib/types/import-page';
import { translateApiError } from '@/i18n/errors';

const BANK_GL_PARENT_CODE = '1010';
const STALE_CHILD_CODE_ERROR = 'Child account code is stale or invalid';

type BankGlSuggestion = { companyId: string } & (
  | { code: string; parentId: string }
  | { error: 'importPage.fetchAccountsFailed' | 'importPage.parentAccountNotFound' }
);

async function loadBankGlSuggestion(companyId: string, signal: AbortSignal): Promise<BankGlSuggestion> {
  try {
    // Unlike the linking picker, this catalog includes inactive accounts that still occupy codes.
    const res = await fetch(`/api/accounts?companyId=${companyId}`, { cache: 'no-store', signal });
    if (!res.ok) return { companyId, error: 'importPage.fetchAccountsFailed' };
    const { accounts }: { accounts: (GlAccountOption & { isActive: boolean })[] } = await res.json();
    const parent = accounts.find((account) => account.code === BANK_GL_PARENT_CODE);
    if (!parent?.isActive || parent.accountType !== 'asset' || parent.normalBalance !== 'debit') {
      return { companyId, error: 'importPage.parentAccountNotFound' };
    }
    return { companyId, code: firstFreeChildCode(parent.code, accounts), parentId: parent.id };
  } catch {
    return { companyId, error: 'importPage.fetchAccountsFailed' };
  }
}

type ImportRun = {
  companyId: string;
  files: readonly File[];
  index: number;
  controller: AbortController;
  processing: boolean;
  holderApproved: boolean;
  // These two fields belong only to the file at index.
  bankAccountId?: string;
  approvedProposalId?: string;
  skippedMonths: string[];
  result: ImportResult;
};

// A company change discards unsubmitted files, decisions and drafts.
export function ImportPage() {
  const activeCompany = useAuthStore((s) => s.activeCompany);
  return <CompanyImportPage key={activeCompany?.id} activeCompany={activeCompany} />;
}

function CompanyImportPage({ activeCompany }: { activeCompany: Company | null }) {
  const t = useLanguageStore((s) => s.t);
  const setCurrentView = useAuthStore((s) => s.setCurrentView);

  const startProcessing = useAuthStore((s) => s.startProcessing);
  const stopProcessing = useAuthStore((s) => s.stopProcessing);

  // State
  const [, setBankAccounts] = useState<BankAccountOption[]>([]);
  const [history, setHistory] = useState<ImportStatement[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);

  // Bank Account Creation Modal State (when required by the import)
  const [bankSetup, setBankSetup] = useState<{ run: ImportRun; index: number } | null>(null);
  const [createdGl, setCreatedGl] = useState<{ id: string; code: string; name: string } | null>(null);
  const [formAccountName, setFormAccountName] = useState('');
  const [formBankName, setFormBankName] = useState('');
  const [formAccountNo, setFormAccountNo] = useState('');
  const [formRoutingNo, setFormRoutingNo] = useState('');
  const [formGlOption, setFormGlOption] = useState<'create' | 'link'>('create');
  const [formGlAccountId, setFormGlAccountId] = useState<string | null>(null);
  const [formBalance, setFormBalance] = useState('');
  const [formCurrency, setFormCurrency] = useState('USD');
  const [formError, setFormError] = useState('');
  const [savingBank, setSavingBank] = useState(false);
  const [assetAccounts, setAssetAccounts] = useState<GlAccountOption[]>([]);
  const [bankGlSuggestion, setBankGlSuggestion] = useState<BankGlSuggestion | null>(null);
  const companyId = activeCompany?.id;
  const currentSuggestion = bankGlSuggestion?.companyId === companyId ? bankGlSuggestion : null;
  const suggestedGl = currentSuggestion && 'code' in currentSuggestion ? currentSuggestion : null;

  // Upload state
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const [profileNotice, setProfileNotice] = useState('');
  const [profileBusy, setProfileBusy] = useState(false);
  const [pendingProfile, setPendingProfile] = useState<{ run: ImportRun; approvalId: string; digest: string; preview: BankProfilePreview } | null>(null);
  const importRun = useRef<ImportRun | null>(null);

  useLayoutEffect(() => () => {
    const run = importRun.current;
    if (!run) return;
    run.controller.abort();
    if (run.processing) stopProcessing();
  }, [stopProcessing]);

  // Result dialog
  const [resultOpen, setResultOpen] = useState(false);
  const [reviewDialogOpen, setReviewDialogOpen] = useState(false);
  const [entityOnboardingOpen, setEntityOnboardingOpen] = useState(false);
  const [importResult, setImportResult] = useState<ImportResult | null>(null);

  // Mismatch warning dialog states
  const [mismatchFiles, setMismatchFiles] = useState<
    { fileName: string; extractedHolder: string; score: number }[]
  >([]);
  const [mismatchModalOpen, setMismatchModalOpen] = useState(false);
  const [isStrict, setIsStrict] = useState(false);

  // ─── Helpers ────────────────────────────────────────────────────────
  function formatNumberWithComas(val: string): string {
    const cleaned = val.replace(/[^0-9.]/g, '');
    const parts = cleaned.split('.');
    if (parts.length > 2) return val;
    const integerPart = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    if (parts.length === 2) {
      return `${integerPart}.${parts[1].slice(0, 2)}`;
    }
    return integerPart;
  }

  // ─── Fetch data ───────────────────────────────────────────────────

  const fetchBankAccounts = useCallback(async () => {
    if (!activeCompany) return;
    try {
      const res = await fetch(`/api/banks?companyId=${activeCompany.id}`);
      if (res.ok) {
        const data = await res.json();
        const active = (data.accounts || []).filter((a: { isActive: boolean }) => a.isActive);
        setBankAccounts(
          active.map((a: BankAccountOption) => ({
            id: a.id,
            accountName: a.accountName,
            bankName: a.bankName,
            accountNo: a.accountNo,
          })),
        );
      }
    } catch (err) {
      logger.error('Failed to fetch bank accounts:', { error: String(err) });
    }
  }, [activeCompany]);

  const fetchAssetAccounts = useCallback(async () => {
    if (!activeCompany) return;
    try {
      const res = await fetch(`/api/journal/accounts?companyId=${activeCompany.id}`);
      if (res.ok) {
        const data = await res.json();
        setAssetAccounts(
          (data.data || data.accounts || []).filter(
            (a: GlAccountOption) => a.accountType === 'asset',
          ),
        );
      }
    } catch (err) {
      logger.error('Failed to fetch GL accounts:', { error: String(err) });
    }
  }, [activeCompany]);

  const fetchHistory = useCallback(async () => {
    if (!activeCompany) return;
    setLoadingHistory(true);
    try {
      const res = await fetch(`/api/import/history?companyId=${activeCompany.id}`);
      if (res.ok) {
        const data = await res.json();
        setHistory(data.statements || []);
      }
    } catch (err) {
      logger.error('Failed to fetch import history:', { error: String(err) });
    } finally {
      setLoadingHistory(false);
    }
  }, [activeCompany]);

  useEffect(() => {
    fetchBankAccounts();
    fetchHistory();
    fetchAssetAccounts();
  }, [fetchBankAccounts, fetchHistory, fetchAssetAccounts]);

  useEffect(() => {
    if (!bankSetup || !companyId) return;
    let cancelled = false;
    void loadBankGlSuggestion(companyId, bankSetup.run.controller.signal).then((suggestion) => {
      if (!cancelled) setBankGlSuggestion(suggestion);
    });
    return () => { cancelled = true; };
  }, [bankSetup, companyId]);

  // ─── Handlers ────────────────────────────────────────────────────

  function resetImport() {
    importRun.current = null;
    setBankSetup(null);
    setBankGlSuggestion(null);
    setCreatedGl(null);
    setFormError('');
    setMismatchModalOpen(false);
    setPendingProfile(null);
    setProfileNotice('');
    setUploadError('');
  }

  function removeFile(index: number) {
    if (uploading) return;
    resetImport();
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  }

  function clearFiles() {
    resetImport();
    setSelectedFiles([]);
  }

  function handleFilesAdded(files: File[]) {
    if (uploading) return;
    resetImport();
    setSelectedFiles((prev) => [...prev, ...files]);
  }

  function handleUploadError(error: string) {
    setUploadError(error);
  }

  // ─── Upload ───────────────────────────────────────────────────────

  function isCurrentRun(run: ImportRun) {
    return importRun.current === run && !run.controller.signal.aborted
      && useAuthStore.getState().activeCompany?.id === run.companyId;
  }

  function beginProcessing(run: ImportRun, message: string) {
    run.processing = true;
    setUploading(true);
    startProcessing(message);
  }

  function finishProcessing(run: ImportRun) {
    run.processing = false;
    if (run.controller.signal.aborted) return;
    setUploading(false);
    setUploadProgress(0);
    stopProcessing();
  }

  function handleAcceptMismatch() {
    const run = importRun.current;
    if (!run || !isCurrentRun(run)) return;
    setMismatchModalOpen(false);
    run.holderApproved = true;
    void processImport(run);
  }

  async function handleProfileDecision(decision: 'accept' | 'reject') {
    if (!pendingProfile || profileBusy || !isCurrentRun(pendingProfile.run)) return;
    const { run, approvalId, digest } = pendingProfile;
    setProfileBusy(true);
    try {
      const res = await fetch(`/api/import/bank-profile-proposals/${encodeURIComponent(approvalId)}?companyId=${encodeURIComponent(run.companyId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: run.controller.signal,
        body: JSON.stringify({ companyId: run.companyId, digest, decision }),
      });
      const result = await res.json();
      if (!isCurrentRun(run)) return;
      if (!res.ok || result.status !== (decision === 'accept' ? 'ACCEPTED' : 'REJECTED')) throw new Error();
      run.approvedProposalId = decision === 'accept' ? approvalId : undefined;
      setProfileNotice(t(decision === 'accept' ? 'importPage.profileApprovedRetry' : 'importPage.profileRejected'));
    } catch {
      if (isCurrentRun(run)) setUploadError(t('importPage.profileReviewFailed'));
    } finally {
      if (isCurrentRun(run)) {
        setPendingProfile(null);
        setProfileBusy(false);
      }
    }
  }

  async function handleUpload() {
    if (!companyId || selectedFiles.length === 0 || bankSetup || pendingProfile || mismatchModalOpen) return;
    if (importRun.current) {
      // The file selection and company have not changed. Retry at the saved cursor.
      return processImport(importRun.current);
    }
    const run: ImportRun = {
      companyId, files: selectedFiles, index: 0, controller: new AbortController(), holderApproved: false,
      processing: false, skippedMonths: [],
      result: { statementId: '', transactionCount: 0, autoCategorizedCount: 0,
        duplicatesSkipped: 0, newAccountCreated: false, bankAccountName: '' },
    };
    importRun.current = run;
    if (!isCurrentRun(run)) return;

    // Pre-validate PDFs once for this batch, before any imports.
    if (run.files.some((file) => file.name.toLowerCase().endsWith('.pdf'))) {
      beginProcessing(run, t('bankRules.processing.validatingHolder'));
      try {
        const valData = new FormData();
        valData.append('companyId', run.companyId);
        run.files.forEach((file) => valData.append('files', file));
        const valRes = await fetch('/api/import/validate', {
          method: 'POST', body: valData, signal: run.controller.signal,
        });

        if (valRes.ok) {
          const valResult = await valRes.json();
          if (!isCurrentRun(run)) return;
          if (valResult.results.some((r: ValidationResult) => r.suspiciousInstruction)) {
            run.result.suspiciousInstruction = true;
            setProfileNotice(t('importPage.suspiciousStatementWarning'));
          }
          const mismatches = valResult.results.filter((r: ValidationResult) => r.requiresApproval);
          if (mismatches.length > 0) {
            setIsStrict(valResult.strictMode || false);
            setMismatchFiles(mismatches.map((m: ValidationResult) => ({
              fileName: m.fileName, extractedHolder: m.extractedHolder, score: Math.round(m.score * 100),
            })));
            setMismatchModalOpen(true);
            return;
          }
        }
      } catch (err) {
        if (isCurrentRun(run)) logger.error('Validation failed:', { error: String(err) });
      } finally {
        finishProcessing(run);
      }
    }

    return processImport(run);
  }

  function advanceImport(run: ImportRun) {
    run.index++;
    run.bankAccountId = undefined;
    run.approvedProposalId = undefined;
  }

  async function processImport(run: ImportRun) {
    if (!isCurrentRun(run) || run.processing) return;
    setUploadError('');
    beginProcessing(run, t('bankRules.processing.importingStatement'));

    try {
      const { result, skippedMonths } = run;
      for (; run.index < run.files.length; advanceImport(run)) {
        const file = run.files[run.index];
        const endProgress = ((run.index + 1) / run.files.length) * 100;
        setUploadProgress((run.index / run.files.length) * 100 + 5);

        const formData = new FormData();
        formData.append('file', file);
        formData.append('companyId', run.companyId);
        if (run.approvedProposalId) formData.append('approvedProposalId', run.approvedProposalId);
        if (run.holderApproved) formData.append('bypassHolderValidation', 'true');
        if (run.bankAccountId) formData.append('bankAccountId', run.bankAccountId);

        const res = await fetch('/api/import', {
          method: 'POST', body: formData, signal: run.controller.signal,
        });
        if (!isCurrentRun(run)) return;

        if (!res.ok) {
          const contentType = res.headers.get('content-type');
          if (!contentType?.includes('application/json')) {
            throw new Error(t('importPage.serverError').replace('{file}', file.name).replace('{status}', String(res.status)));
          }

          const err = await res.json();
          if (!isCurrentRun(run)) return;

          if (err.code === 'BANK_PROFILE_APPROVAL_REQUIRED') {
            const detail = err.details;
            if (!detail || typeof detail.approvalId !== 'string' || typeof detail.digest !== 'string' ||
              typeof detail.bankName !== 'string' || !Array.isArray(detail.warnings) ||
              !detail.warnings.every((warning: unknown) => typeof warning === 'string') ||
              !['transactionCount', 'openingBalance', 'closingBalance', 'inflows', 'outflows'].every((key) => typeof detail[key] === 'number' && Number.isFinite(detail[key])) ||
              typeof detail.mathValid !== 'boolean') throw new Error(t('importPage.profileReviewFailed'));
            const review = await fetch(`/api/import/bank-profile-proposals/${encodeURIComponent(detail.approvalId)}?companyId=${encodeURIComponent(run.companyId)}`, {
              signal: run.controller.signal,
            });
            const reviewed = await review.json();
            if (!isCurrentRun(run)) return;
            if (!review.ok || reviewed.status !== 'OK' || reviewed.digest !== detail.digest ||
              reviewed.proposal?.bankName !== detail.bankName || !reviewed.proposal?.config ||
              typeof reviewed.proposal.config !== 'object' || !Array.isArray(reviewed.proposal?.fingerprints)) {
              throw new Error(t('importPage.profileReviewFailed'));
            }
            setPendingProfile({ run, approvalId: detail.approvalId, digest: detail.digest,
              preview: { bankName: detail.bankName, transactionCount: detail.transactionCount, openingBalance: detail.openingBalance,
                closingBalance: detail.closingBalance, inflows: detail.inflows, outflows: detail.outflows, mathValid: detail.mathValid,
                warnings: detail.warnings, proposal: reviewed.proposal } });
            return;
          }

          if (err.code === 'BANK_CREATION_REQUIRED') {
            const meta = err.details || {};
            setFormAccountName(meta.bankName || t('importPage.defaultAccountName'));
            setFormBankName(meta.bankName || '');
            setFormAccountNo(meta.accountNo || '');
            setFormRoutingNo('');
            setFormGlAccountId(null);
            setFormGlOption('create');
            setFormBalance(
              meta.openingBalance !== undefined
                ? formatNumberWithComas(Number(meta.openingBalance.toFixed(2)).toString())
                : '0.00',
            );
            setFormCurrency(meta.currency || 'USD');
            setFormError('');
            setBankGlSuggestion(null);
            setCreatedGl(null);
            setBankSetup({ run, index: run.index });
            return;
          }

          // Skip CONFLICT (existing statement) — collect and continue.
          if (err.code === 'CONFLICT') {
            const monthMatch = err.error?.match(/período que inicia el\s+([^\s.]+)/i);
            skippedMonths.push(monthMatch ? monthMatch[1] : file.name.replace('.pdf', ''));
            setUploadProgress(endProgress);
            continue;
          }

          throw new Error(translateApiError(err, t, `${file.name}: ${t('banks.importFailed')}`));
        }

        const data: ImportResult = await res.json();
        if (!isCurrentRun(run)) return;
        result.statementId = data.statementId;
        result.transactionCount += data.transactionCount;
        result.autoCategorizedCount += data.autoCategorizedCount;
        result.duplicatesSkipped += data.duplicatesSkipped;
        if (data.newAccountCreated) result.newAccountCreated = true;
        if (data.suspiciousInstruction) result.suspiciousInstruction = true;
        result.bankAccountName = data.bankAccountName;
        setUploadProgress(endProgress);
      }

      // If ALL files were skipped, show a clear message.
      if (skippedMonths.length > 0 && result.transactionCount === 0) {
        const message = t('importPage.allMonthsSkipped').replace('{months}', skippedMonths.join(', '));
        clearFiles();
        setUploadError(result.suspiciousInstruction ? `${message} ${t('importPage.suspiciousStatementWarning')}` : message);
        return;
      }

      const skippedNote =
        skippedMonths.length > 0 ? ` ${t('importPage.skippedMonthsNote').replace('{months}', skippedMonths.join(', '))}` : '';
      setImportResult({ ...result, skippedNote });
      setResultOpen(true);
      clearFiles();
      void fetchBankAccounts();
      void fetchHistory();
    } catch (err: unknown) {
      if (isCurrentRun(run)) setUploadError(err instanceof Error ? err.message : String(err));
    } finally {
      finishProcessing(run);
    }
  }

  async function handleSaveBank() {
    if (!bankSetup || savingBank) return;
    const { run, index } = bankSetup;
    if (!isCurrentRun(run) || run.index !== index) return;
    if (!formAccountName.trim()) {
      setFormError(t('importPage.accountNameRequired'));
      return;
    }
    if (!formBankName.trim()) {
      setFormError(t('importPage.bankNameRequired'));
      return;
    }
    if (formGlOption === 'link' && !formGlAccountId) {
      setFormError(t('importPage.linkedAccountRequired'));
      return;
    }

    const { companyId, controller: { signal } } = run;
    let targetGlAccountId = createdGl?.id ?? formGlAccountId;
    setSavingBank(true);
    setFormError('');
    try {
      if (formGlOption === 'create' && !createdGl) {
        if (!suggestedGl) return;
        const name = `${formBankName} - ${formAccountName}`;
        const newAccRes = await fetch('/api/accounts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({
            companyId, code: suggestedGl.code, name, accountType: 'asset', normalBalance: 'debit',
            parentId: suggestedGl.parentId,
          }),
        });
        const newAccData = await newAccRes.json();
        if (!isCurrentRun(run)) return;

        if (!newAccRes.ok) {
          if (newAccRes.status === 409 && newAccData.error === STALE_CHILD_CODE_ERROR) {
            const refreshed = await loadBankGlSuggestion(companyId, signal);
            if (!isCurrentRun(run)) return;
            setBankGlSuggestion(refreshed);
            if ('code' in refreshed) setFormError(t('importPage.childCodeRefreshed'));
            return;
          }
          throw new Error(newAccData.error || t('importPage.createAccountFailed'));
        }

        targetGlAccountId = newAccData.account.id;
        setCreatedGl({ id: newAccData.account.id, code: suggestedGl.code, name: newAccData.account.name ?? name });
      }

      const body = {
        companyId,
        accountName: formAccountName,
        bankName: formBankName,
        accountNo: formAccountNo || null,
        routingNo: formRoutingNo || null,
        glAccountId: targetGlAccountId!,
        balance: parseFloat(formBalance.replace(/,/g, '')) || 0,
        currency: formCurrency,
      };

      const res = await fetch('/api/banks', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!isCurrentRun(run)) return;
      if (!res.ok) throw new Error(data.error || t('importPage.saveBankFailed'));
      if (typeof data.account?.id !== 'string' || !data.account.id) throw new Error(t('importPage.saveBankFailed'));

      run.bankAccountId = data.account.id;
      setBankSetup(null);
      setCreatedGl(null);
      void fetchBankAccounts();
      // Resume at the current cursor, with the new ID only for this file.
      void processImport(run);
    } catch (err: unknown) {
      if (isCurrentRun(run)) setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!signal.aborted) setSavingBank(false);
    }
  }

  // ─── Render ──────────────────────────────────────────────────────

  return (
    <div className="space-y-6">
      {/* Header */}
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{t('banks.importStatement')}</h2>
        <p className="text-sm text-muted-foreground">{t('banks.importStatement')}</p>
      </div>

      {/* Upload Card */}
      <Card>
        <CardContent className="pt-6">
          <div className="space-y-5">
            {/* Drop zone */}
            <ImportDropZone
              files={selectedFiles}
              onFilesAdded={handleFilesAdded}
              onRemoveFile={removeFile}
              onClearFiles={clearFiles}
              onError={handleUploadError}
              uploading={uploading}
            />

            {/* Upload progress */}
            {uploading && (
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span className="flex items-center gap-1">
                    <Loader2 className="size-3 animate-spin" />
                    {t('banks.processing')}
                  </span>
                  <span>{Math.round(uploadProgress)}%</span>
                </div>
                <Progress value={uploadProgress} className="h-1.5" />
              </div>
            )}

            {profileNotice && <p className="rounded-lg border p-3 text-sm" role="status">{profileNotice}</p>}

            {/* Upload error */}
            {uploadError && (
              <div className="flex items-start gap-2 rounded-lg border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/30 p-3">
                <AlertCircle className="size-4 text-red-500 shrink-0 mt-0.5" />
                <p className="text-sm text-red-700 dark:text-red-400">{uploadError}</p>
              </div>
            )}

            {/* Import button */}
            <div className="flex items-center gap-3">
              <Button
                onClick={() => handleUpload()}
                disabled={selectedFiles.length === 0 || uploading}
                className="w-full sm:w-auto h-10 px-6 text-sm font-semibold"
                size="lg"
              >
                {uploading ? (
                  <>
                    <Loader2 className="size-4 mr-2 animate-spin" />
                    {t('banks.processing')}
                  </>
                ) : (
                  <>
                    <FileUp className="size-4 mr-2" />
                    {t('banks.importStatement')}
                  </>
                )}
              </Button>
              <p className="text-xs text-muted-foreground">{t('banks.autoDetect')}</p>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Import History */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle className="text-base font-semibold">{t('banks.importHistory')}</CardTitle>
            <Button
              variant="ghost"
              size="sm"
              onClick={fetchHistory}
              className="text-muted-foreground"
            >
              <RefreshCcw className="size-3.5 mr-1" />
              {t('common.refresh')}
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {loadingHistory ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="size-6 animate-spin text-muted-foreground" />
            </div>
          ) : history.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-12 text-center">
              <Clock className="size-10 text-muted-foreground/50 mb-3" />
              <p className="text-sm text-muted-foreground">{t('banks.noImportHistory')}</p>
            </div>
          ) : (
            <div className="rounded-lg border overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('common.date')}</TableHead>
                    <TableHead>{t('common.name')}</TableHead>
                    <TableHead>{t('common.type')}</TableHead>
                    <TableHead className="hidden sm:table-cell">{t('banks.title')}</TableHead>
                    <TableHead className="text-center">{t('banks.transactionsImported')}</TableHead>
                    <TableHead className="text-center hidden md:table-cell">
                      {t('banks.autoCategorized')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {history.map((stmt) => (
                    <TableRow key={stmt.id}>
                      <TableCell className="font-medium text-sm whitespace-nowrap">
                        {formatDateShort(stmt.createdAt)}
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-2">
                          {getFileIcon(stmt.fileName || 'file.csv')}
                          <span className="text-sm truncate max-w-[150px]">
                            {stmt.fileName || '—'}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell>{getFormatBadge(stmt.format)}</TableCell>
                      <TableCell className="hidden sm:table-cell text-sm">
                        <span className="flex items-center gap-1">
                          <Landmark className="size-3 text-muted-foreground" />
                          {stmt.bankAccount.accountName}
                        </span>
                      </TableCell>
                      <TableCell className="text-center">
                        <Badge variant="outline" className="font-mono text-xs">
                          {stmt.transactionCount}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-center hidden md:table-cell">
                        <div className="flex items-center justify-center gap-1">
                          <BarChart3 className="size-3 text-muted-foreground" />
                          <span
                            className={cn(
                              'text-xs font-medium',
                              stmt.autoCategorizedPercent >= 70
                                ? 'text-success-text'
                                : stmt.autoCategorizedPercent >= 40
                                  ? 'text-warning'
                                  : 'text-muted-foreground',
                            )}
                          >
                            {stmt.autoCategorizedPercent}%
                          </span>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      {pendingProfile && <BankProfilePreviewDialog open busy={profileBusy} preview={pendingProfile.preview}
        onClose={() => setPendingProfile(null)} onDecision={(decision) => { void handleProfileDecision(decision); }} />}

      {/* ─── Import Result Dialog ───────────────────────────────────── */}
      <ImportResultDialog
        open={resultOpen}
        onOpenChange={setResultOpen}
        result={importResult}
        onClassifyEntities={() => {
          setResultOpen(false);
          setEntityOnboardingOpen(true);
        }}
        onGoToReconciliation={() => {
          setResultOpen(false);
          setCurrentView('reconciliation');
        }}
        onReviewUncategorized={() => {
          setReviewDialogOpen(true);
        }}
      />

      {/* ─── Entity Onboarding Modal ───────────────── */}
      <EntityOnboardingModal
        isOpen={entityOnboardingOpen}
        onClose={() => setEntityOnboardingOpen(false)}
        companyId={activeCompany?.id || ''}
      />

      {/* ─── Uncategorized Review Dialog ───────────────── */}
      <UncategorizedReviewDialog open={reviewDialogOpen} onOpenChange={setReviewDialogOpen} />

      {/* ─── Pre-filled Bank Account Creation Dialog ───────────────── */}
      <Dialog
        open={bankSetup !== null}
        onOpenChange={(open) => {
          if (!open && !savingBank) clearFiles();
        }}
      >
        <DialogContent className="sm:max-w-[480px]">
          <DialogHeader>
            <DialogTitle>{t('banks.newBankAccount')}</DialogTitle>
            <DialogDescription>{t('banks.newBankAccountDetectDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {/* Account Name */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium">
                {t('common.name')} <span className="text-red-500">*</span>
              </label>
              <Input
                placeholder={t('importPage.accountNamePlaceholder')}
                value={formAccountName}
                onChange={(e) => setFormAccountName(e.target.value)}
              />
            </div>

            {/* Bank Name */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium">
                {t('banks.bankName')} <span className="text-red-500">*</span>
              </label>
              <Input
                placeholder={t('importPage.bankNamePlaceholder')}
                value={formBankName}
                onChange={(e) => setFormBankName(e.target.value)}
              />
            </div>

            {/* Account Number + Routing */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-sm font-medium">{t('banks.accountNumber')}</label>
                <Input
                  placeholder={t('importPage.accountNumberPlaceholder')}
                  value={formAccountNo}
                  onChange={(e) => setFormAccountNo(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">{t('banks.routingNumber')}</label>
                <Input
                  placeholder={t('importPage.routingNumberPlaceholder')}
                  value={formRoutingNo}
                  onChange={(e) => setFormRoutingNo(e.target.value)}
                />
              </div>
            </div>

            {/* GL Account Option Selection */}
            <div className="space-y-1.5">
              <label className="text-sm font-medium">{t('importPage.glAccountLabel')}</label>
              <div className="grid grid-cols-2 gap-2 bg-inverse/50 dark:bg-inverse/80 p-1 rounded-lg border">
                <button
                  type="button"
                  onClick={() => setFormGlOption('create')}
                  disabled={savingBank || createdGl !== null}
                  className={cn(
                    'py-1.5 text-xs font-semibold rounded-md transition-all',
                    formGlOption === 'create'
                      ? 'bg-primary text-white shadow-sm'
                      : 'text-inverse-muted-foreground hover:text-inverse-foreground',
                  )}
                >
                  {t('importPage.createNewAuto')}
                </button>
                <button
                  type="button"
                  onClick={() => setFormGlOption('link')}
                  disabled={savingBank || createdGl !== null}
                  className={cn(
                    'py-1.5 text-xs font-semibold rounded-md transition-all',
                    formGlOption === 'link'
                      ? 'bg-primary text-white shadow-sm'
                      : 'text-inverse-muted-foreground hover:text-inverse-foreground',
                  )}
                >
                  {t('importPage.linkExisting')}
                </button>
              </div>
            </div>

            {formGlOption === 'create' ? (
              <div className="rounded-lg bg-primary/15 border border-primary/20 p-3 text-xs leading-relaxed text-primary-text space-y-2">
                <p className="font-semibold text-primary-text">✨ {t('importPage.autoConfigTitle')}</p>
                <p>{t(createdGl ? 'importPage.bankRetryUsesCreatedGl' : 'importPage.autoConfigDesc')}</p>
                <div className="mt-1 bg-inverse/80 p-2.5 rounded border border-white/5 font-mono text-[11px] text-white space-y-1">
                  <div>
                    <span className="text-inverse-muted-foreground">{t('importPage.glCodeLabel')}</span>{' '}
                    {createdGl || suggestedGl ? (
                      <span className="text-primary-text font-bold">{createdGl?.code ?? suggestedGl?.code}</span>
                    ) : currentSuggestion && 'error' in currentSuggestion ? (
                      <span role="alert">{t(currentSuggestion.error)}</span>
                    ) : (
                      <span role="status">{t('common.loading')}</span>
                    )}
                  </div>
                  <div>
                    <span className="text-inverse-muted-foreground">{t('importPage.glNameLabel')}</span>{' '}
                    <span className="text-success-text font-bold">
                      {createdGl?.name ?? (formBankName
                        ? `${formBankName} - ${formAccountName || t('importPage.defaultAccountName')}`
                        : t('importPage.defaultBankAccountName'))}
                    </span>
                  </div>
                  <div>
                    <span className="text-inverse-muted-foreground">{t('importPage.parentAccountLabel')}</span>{' '}
                    {BANK_GL_PARENT_CODE} - Cash & Cash Equivalents
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-1.5">
                <label className="text-sm font-medium">
                  {t('banks.linkedAccount')} <span className="text-red-500">*</span>
                </label>
                <AccountSelector
                  accounts={assetAccounts}
                  value={formGlAccountId}
                  onChange={setFormGlAccountId}
                  placeholder={t('importPage.selectAssetAccount')}
                />
                <p className="text-xs text-muted-foreground">{t('banks.linkedAccountHelp')}</p>
              </div>
            )}

            {/* Starting Balance + Currency */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-sm font-medium">{t('banks.startingBalance')}</label>
                <Input
                  type="text"
                  placeholder="0.00"
                  value={formBalance}
                  onChange={(e) => setFormBalance(formatNumberWithComas(e.target.value))}
                  className="font-mono text-right"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-sm font-medium">{t('banks.currency')}</label>
                <Select value={formCurrency} onValueChange={setFormCurrency}>
                  <SelectTrigger className="h-9">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {CURRENCIES.map((c) => (
                      <SelectItem key={c.value} value={c.value}>
                        {c.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Error */}
            {formError && <p role="alert" className="text-sm text-red-600 dark:text-red-400">{formError}</p>}
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={clearFiles} disabled={savingBank}>
              {t('common.cancel')}
            </Button>
            <Button onClick={handleSaveBank} disabled={savingBank || (formGlOption === 'create' && !createdGl && !suggestedGl)}>
              {savingBank && <Loader2 className="size-4 mr-1 animate-spin" />}
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Account Holder Mismatch Warning Dialog ───────────────── */}
      <MismatchWarningDialog
        open={mismatchModalOpen}
        onOpenChange={(open) => { if (!open) resetImport(); }}
        mismatches={mismatchFiles}
        isStrict={isStrict}
        companyName={activeCompany?.legalName || ''}
        onReject={clearFiles}
        onAccept={handleAcceptMismatch}
      />
    </div>
  );
}
