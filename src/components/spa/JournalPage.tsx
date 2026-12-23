'use client';

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Plus,
  Loader2,
  FileText,
  Eye,
  Pencil,
  SendHorizontal,
  Ban,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { useAuthStore } from '@/store/auth-store';
import { useLanguageStore } from '@/store/language-store';
import { isPeriodLocked } from '@/lib/fiscal-period/utils';
import { translateApiError } from '@/i18n/errors';
import { logger } from '@/lib/logger';
import { toast } from 'sonner';
import {
  JournalFilters,
  JournalDetailView,
  JournalFormDialog,
  ConfirmActionDialog,
  StatusBadge,
  fmt,
  formatDate,
  type JournalLineData,
} from './journal';
import type { GlAccountOption } from './journal/AccountSelector';

interface JournalEntryLine {
  id: string;
  glAccountId: string;
  description: string | null;
  debit: number;
  credit: number;
  glAccount: { id: string; code: string; name: string; accountType: string; normalBalance: string };
}

interface JournalEntry {
  id: string;
  companyId: string;
  date: string;
  description: string;
  reference: string | null;
  status: 'draft' | 'posted' | 'void';
  createdAt: string;
  updatedAt: string;
  lines: JournalEntryLine[];
  _totalDebit?: number;
  _totalCredit?: number;
}

type ViewMode = 'list' | 'detail';

export type { JournalEntry, JournalEntryLine, JournalLineData };

export function JournalPage() {
  const t = useLanguageStore((s) => s.t);
  const activeCompany = useAuthStore((s) => s.activeCompany);

  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  const [selectedEntry, setSelectedEntry] = useState<JournalEntry | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const [batchLoading, setBatchLoading] = useState(false);
  const [selectingAll, setSelectingAll] = useState(false);
  const selectingAllRef = useRef(false);
  const batchRunning = useRef(false);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const requestVersion = useRef(0);

  // Filters
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  // Modal
  const [modalOpen, setModalOpen] = useState(false);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);

  // Form state
  const [formDate, setFormDate] = useState(new Date().toISOString().split('T')[0]);
  const [formDescription, setFormDescription] = useState('');
  const [formReference, setFormReference] = useState('');
  const [formLines, setFormLines] = useState<JournalLineData[]>([]);
  const [saving, setSaving] = useState(false);

  // Accounts
  const [accounts, setAccounts] = useState<GlAccountOption[]>([]);
  const [fiscalPeriods, setFiscalPeriods] = useState<{ id: string; name: string; startDate: string; endDate: string; isLocked: boolean }[]>([]);

  const fetchFiscalPeriods = useCallback(async () => {
    if (!activeCompany) return;
    try {
      const res = await fetch(`/api/settings?companyId=${activeCompany.id}`);
      if (res.ok) {
        const data = await res.json();
        setFiscalPeriods(data.periods || []);
      }
    } catch (err) {
      logger.error('Failed to fetch fiscal periods:', { error: String(err) });
    }
  }, [activeCompany]);

  // Confirmation dialog
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<'post' | 'void' | null>(null);
  const [confirmTarget, setConfirmTarget] = useState<string | null>(null);
  // S7: a void must say WHY. The reason travels with the request and is stored
  // in the JOURNAL_VOIDED audit row by the server.
  const [voidReason, setVoidReason] = useState('');

  const entryParams = useCallback((companyId: string, cursor: string) => {
    const params = new URLSearchParams({ companyId, cursor });
    if (statusFilter !== 'all') params.set('status', statusFilter);
    if (searchQuery) params.set('search', searchQuery);
    if (startDate) params.set('startDate', startDate);
    if (endDate) params.set('endDate', endDate);
    return params;
  }, [statusFilter, searchQuery, startDate, endDate]);

  const fetchEntries = useCallback(async (cursor = '') => {
    if (!activeCompany) return;
    const version = ++requestVersion.current;
    setLoading(true);
    if (!cursor) {
      setEntries([]);
      setNextCursor(null);
      setCheckedIds(new Set());
    }
    try {
      const params = entryParams(activeCompany.id, cursor);

      const res = await fetch(`/api/journal?${params.toString()}`);
      if (res.ok) {
        const data = await res.json();
        if (version !== requestVersion.current) return;
        setEntries((current) => cursor
          ? [...current, ...data.data.filter((entry: JournalEntry) => !current.some((row) => row.id === entry.id))]
          : data.data);
        setNextCursor(data.nextCursor ?? null);
      }
    } catch (err) {
      logger.error('Failed to fetch entries:', { error: String(err) });
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, [activeCompany, entryParams]);

  const fetchAccounts = useCallback(async () => {
    if (!activeCompany) return;
    try {
      const res = await fetch(`/api/journal/accounts?companyId=${activeCompany.id}`);
      if (res.ok) {
        const data = await res.json();
        setAccounts(data.data);
      }
    } catch (err) {
      logger.error('Failed to fetch accounts:', { error: String(err) });
    }
  }, [activeCompany]);

  useEffect(() => {
    fetchAccounts();
    fetchFiscalPeriods();
  }, [fetchAccounts, fetchFiscalPeriods]);

  useEffect(() => {
    fetchEntries();
  }, [fetchEntries]);

  const isEligibleDraft = (entry: JournalEntry) => entry.companyId === activeCompany?.id && entry.status === 'draft'
    && !isPeriodLocked(new Date(entry.date), fiscalPeriods);
  const drafts = entries.filter(isEligibleDraft);
  const checkedDrafts = drafts.filter((entry) => checkedIds.has(entry.id));
  const mayHaveDrafts = nextCursor && (statusFilter === 'draft' || statusFilter === 'all');

  async function selectFilteredDrafts(checked: boolean) {
    if (selectingAllRef.current || !activeCompany) return;
    if (!checked) {
      setCheckedIds(new Set());
      return;
    }
    const version = requestVersion.current;
    const companyId = activeCompany.id;
    const collected = new Map(entries.map((entry) => [entry.id, entry]));
    const seenCursors = new Set<string>();
    let cursor = nextCursor;
    selectingAllRef.current = true;
    setSelectingAll(true);
    const isCurrent = () => version === requestVersion.current
      && useAuthStore.getState().activeCompany?.id === companyId;
    try {
      while (cursor && isCurrent()) {
        if (seenCursors.has(cursor)) throw new Error('Repeated journal cursor');
        seenCursors.add(cursor);
        const response = await fetch(`/api/journal?${entryParams(companyId, cursor)}`);
        if (!response.ok) throw new Error('Journal page not available');
        const page: { data: JournalEntry[]; nextCursor: string | null } = await response.json();
        for (const entry of page.data) collected.set(entry.id, entry);
        cursor = page.nextCursor;
      }
      if (!isCurrent()) return;
      const filteredEntries = [...collected.values()];
      setEntries(filteredEntries);
      setNextCursor(null);
      setCheckedIds(new Set(filteredEntries.filter(isEligibleDraft).map(({ id }) => id)));
    } catch (err) {
      if (isCurrent()) toast.error(t('journal.selectDraftsFailed'));
      logger.error('Failed to load filtered journal entries:', { error: String(err) });
    } finally {
      selectingAllRef.current = false;
      setSelectingAll(false);
    }
  }

  async function confirmBatch() {
    const companyId = activeCompany?.id;
    const submitted = checkedDrafts;
    if (!companyId || submitted.length === 0 || actionLoading || batchRunning.current || selectingAllRef.current
      || companyId !== useAuthStore.getState().activeCompany?.id) return;
    batchRunning.current = true;
    setBatchLoading(true);
    let posted = 0;
    let stopReason = '';
    try {
      for (const entry of submitted) {
        if (companyId !== useAuthStore.getState().activeCompany?.id) break;
        const response = await fetch(`/api/journal/${entry.id}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'post' }),
        });
        if (!response.ok) {
          stopReason = translateApiError(await response.json().catch(() => ({})), t);
          break;
        }
        posted++;
      }
    } catch (error) {
      logger.error('Batch confirmation interrupted:', { error: String(error) });
    } finally {
      const count = submitted.length;
      if (posted === count) toast.success(t('journal.batchComplete', { count }));
      else toast.error(t('journal.batchInterrupted', { posted, count }), { description: stopReason || undefined });
      setBatchLoading(false);
      batchRunning.current = false;
      if (companyId === useAuthStore.getState().activeCompany?.id) void fetchEntries();
    }
  }

  function createEmptyLine(): JournalLineData {
    return {
      id: crypto.randomUUID(),
      glAccountId: null,
      description: '',
      debit: 0,
      credit: 0,
    };
  }

  function openNewModal() {
    setEditingEntryId(null);
    setFormDate(new Date().toISOString().split('T')[0]);
    setFormDescription('');
    setFormReference('');
    setFormLines([createEmptyLine(), createEmptyLine()]);
    setModalOpen(true);
  }

  function openEditModal(entry: JournalEntry) {
    setEditingEntryId(entry.id);
    setFormDate(entry.date.split('T')[0]);
    setFormDescription(entry.description);
    setFormReference(entry.reference ?? '');
    setFormLines(
      entry.lines.map((l) => ({
        id: l.id,
        glAccountId: l.glAccountId,
        description: l.description ?? '',
        debit: l.debit,
        credit: l.credit,
      })),
    );
    setModalOpen(true);
  }

  function addLine() {
    setFormLines((prev) => [...prev, createEmptyLine()]);
  }

  function removeLine(lineId: string) {
    setFormLines((prev) => {
      if (prev.length <= 2) return prev;
      return prev.filter((l) => l.id !== lineId);
    });
  }

  function updateLine(lineId: string, field: keyof JournalLineData, value: unknown) {
    setFormLines((prev) => prev.map((l) => (l.id === lineId ? { ...l, [field]: value } : l)));
  }

  const totalDebits = formLines.reduce((s, l) => s + (l.debit || 0), 0);
  const totalCredits = formLines.reduce((s, l) => s + (l.credit || 0), 0);
  const isBalanced = formLines.length >= 2 && Math.abs(totalDebits - totalCredits) < 0.005;

  function validateForm(): string | null {
    if (!formDate) return t('journal.dateRequired');
    if (!formDescription.trim()) return t('journal.descriptionRequired');
    if (formLines.length < 2) return t('journal.atLeastTwoLines');
    for (const line of formLines) {
      if (!line.glAccountId) return t('journal.allLinesNeedAccount');
    }
    if (!isBalanced) return t('journal.mustBalance');
    return null;
  }

  async function handleSave(status: 'draft' | 'posted') {
    const validationError = validateForm();
    if (validationError) {
      toast.error(validationError);
      return;
    }

    const entryDate = new Date(formDate);
    if (isPeriodLocked(entryDate, fiscalPeriods)) {
      toast.error(t('journal.cannotRegisterLockedPeriod'));
      return;
    }

    setSaving(true);
    try {
      const body = {
        companyId: activeCompany!.id,
        date: formDate,
        description: formDescription,
        reference: formReference || null,
        status,
        lines: formLines.map((l) => ({
          glAccountId: l.glAccountId,
          description: l.description || null,
          debit: Number(l.debit) || 0,
          credit: Number(l.credit) || 0,
        })),
      };

      const url = editingEntryId ? `/api/journal/${editingEntryId}` : '/api/journal';
      const method = editingEntryId ? 'PUT' : 'POST';

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        setModalOpen(false);
        fetchEntries();
        if (selectedEntry && editingEntryId === selectedEntry.id) {
          const data = await res.json();
          setSelectedEntry(data);
        }
      } else {
        const err = await res.json();
        toast.error(err.error || 'Failed to save');
      }
    } catch (err) {
      logger.error('Save error:', { error: String(err) });
    } finally {
      setSaving(false);
    }
  }

  function requestAction(entryId: string, action: 'post' | 'void') {
    if (batchRunning.current) return;
    setConfirmAction(action);
    setConfirmTarget(entryId);
    // Never carry a stale reason from a previous void into this one.
    setVoidReason('');
    setConfirmOpen(true);
  }

  async function executeAction() {
    if (!confirmTarget || !confirmAction) return;

    if (confirmAction === 'post') {
      const entryToPost = entries.find((e) => e.id === confirmTarget);
      if (entryToPost && isPeriodLocked(new Date(entryToPost.date), fiscalPeriods)) {
        toast.error(t('journal.cannotPostLockedPeriod'));
        setConfirmOpen(false);
        return;
      }
    }

    const requestBody =
      confirmAction === 'void'
        ? { action: 'void', reason: voidReason.trim() }
        : { action: 'post' };

    setActionLoading(true);
    try {
      const res = await fetch(`/api/journal/${confirmTarget}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
      });
      if (res.ok) {
        const data = await res.json();
        if (selectedEntry?.id === confirmTarget) {
          setSelectedEntry(data);
        }
        fetchEntries();
      } else {
        const err = await res.json();
        // S7: the server answers a stable code (VALIDATION_ERROR +
        // details.code VOID_REASON_REQUIRED), so the reason rule is shown in the
        // operator's locale instead of a raw English string.
        toast.error(translateApiError(err, t));
      }
    } catch (err) {
      logger.error('Action error:', { error: String(err) });
    } finally {
      setActionLoading(false);
      setConfirmOpen(false);
      setConfirmAction(null);
      setConfirmTarget(null);
      setVoidReason('');
    }
  }

  function openDetail(entry: JournalEntry) {
    setSelectedEntry(entry);
    setViewMode('detail');
  }

  async function refreshDetail() {
    if (!selectedEntry) return;
    try {
      const res = await fetch(`/api/journal/${selectedEntry.id}`);
      if (res.ok) {
        const data = await res.json();
        setSelectedEntry(data);
      }
    } catch (err) {
      logger.error('Failed to refresh entry:', { error: String(err) });
    }
  }

  const detailTotalDebits = selectedEntry?.lines.reduce((s, l) => s + l.debit, 0) ?? 0;
  const detailTotalCredits = selectedEntry?.lines.reduce((s, l) => s + l.credit, 0) ?? 0;
  const detailBalanced = Math.abs(detailTotalDebits - detailTotalCredits) < 0.005;

  if (viewMode === 'detail' && selectedEntry) {
    return (
      <JournalDetailView
        entry={selectedEntry}
        onBack={() => {
          setViewMode('list');
          setSelectedEntry(null);
        }}
        onEdit={openEditModal}
        onPost={(id) => requestAction(id, 'post')}
        onVoid={(id) => requestAction(id, 'void')}
        totalDebits={detailTotalDebits}
        totalCredits={detailTotalCredits}
        balanced={detailBalanced}
      />
    );
  }

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{t('journal.title')}</h2>
          <p className="text-sm text-muted-foreground">{t('journal.subtitle')}</p>
        </div>
        <Button onClick={openNewModal}>
          <Plus className="size-4 mr-1" />
          {t('journal.newEntry')}
        </Button>
      </div>

      <JournalFilters
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        statusFilter={statusFilter}
        onStatusChange={setStatusFilter}
        startDate={startDate}
        onStartDateChange={setStartDate}
        endDate={endDate}
        onEndDateChange={setEndDate}
        onClearFilters={() => {
          setStatusFilter('all');
          setStartDate('');
          setEndDate('');
        }}
      />

      {!loading && (drafts.length > 0 || mayHaveDrafts) && (
        <Button onClick={confirmBatch} disabled={checkedDrafts.length === 0 || actionLoading || batchLoading || selectingAll}>
          {(batchLoading || selectingAll) && <Loader2 className="size-4 mr-1 animate-spin" />}
          {t('journal.confirmSelectedDrafts')} ({checkedDrafts.length})
        </Button>
      )}

      {/* Entries table */}
      <div className="rounded-lg border bg-card overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="size-6 animate-spin text-muted-foreground" />
          </div>
        ) : entries.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center">
            <FileText className="size-10 text-muted-foreground/50 mb-3" />
            <p className="text-sm text-muted-foreground">{t('journal.noEntries')}</p>
          </div>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-44 bg-muted/40">
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="journal-select-filtered-drafts"
                      className="size-6 border-2 border-foreground/60"
                      aria-label={t('journal.selectFilteredDrafts')}
                      title={t('journal.selectFilteredDrafts')}
                      disabled={(!drafts.length && !mayHaveDrafts) || batchLoading || selectingAll || actionLoading}
                      checked={checkedDrafts.length === 0 ? false : checkedDrafts.length === drafts.length && !nextCursor ? true : 'indeterminate'}
                      onCheckedChange={(checked) => void selectFilteredDrafts(checked === true)}
                    />
                    <label htmlFor="journal-select-filtered-drafts" className="cursor-pointer whitespace-nowrap text-sm font-semibold text-foreground">
                      {t('journal.selectAllDraftsLabel')}
                    </label>
                  </div>
                </TableHead>
                <TableHead>{t('common.date')}</TableHead>
                <TableHead className="hidden sm:table-cell">{t('common.reference')}</TableHead>
                <TableHead>{t('common.description')}</TableHead>
                <TableHead className="text-right hidden md:table-cell">
                  {t('journal.debitTotal')}
                </TableHead>
                <TableHead className="text-right hidden md:table-cell">
                  {t('journal.creditTotal')}
                </TableHead>
                <TableHead>{t('common.status')}</TableHead>
                <TableHead className="text-right">{t('common.actions')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.map((entry) => (
                <TableRow
                  key={entry.id}
                  className="cursor-pointer"
                  onClick={() => openDetail(entry)}
                >
                  <TableCell onClick={(event) => event.stopPropagation()}>
                    {entry.status === 'draft' && (
                      <Checkbox
                        className="size-5 border-2 border-foreground/60"
                        aria-label={t('journal.selectDraft', { description: entry.description })}
                        checked={checkedIds.has(entry.id)}
                        disabled={entry.companyId !== activeCompany?.id || batchLoading || selectingAll || isPeriodLocked(new Date(entry.date), fiscalPeriods)}
                        onCheckedChange={(checked) => setCheckedIds((current) => {
                          const next = new Set(current);
                          if (checked === true) next.add(entry.id);
                          else next.delete(entry.id);
                          return next;
                        })}
                      />
                    )}
                  </TableCell>
                  <TableCell className="font-medium">{formatDate(entry.date)}</TableCell>
                  <TableCell className="hidden sm:table-cell text-muted-foreground">
                    {entry.reference || '—'}
                  </TableCell>
                  <TableCell className="max-w-[250px] truncate">{entry.description}</TableCell>
                  <TableCell className="text-right font-mono hidden md:table-cell">
                    {fmt(entry._totalDebit ?? 0)}
                  </TableCell>
                  <TableCell className="text-right font-mono hidden md:table-cell">
                    {fmt(entry._totalCredit ?? 0)}
                  </TableCell>
                  <TableCell>
                    <StatusBadge status={entry.status} />
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex items-center justify-end gap-1">
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        onClick={(e) => {
                          e.stopPropagation();
                          openDetail(entry);
                        }}
                        title={t('journal.viewEntry')}
                      >
                        <Eye className="size-3.5" />
                      </Button>
                      {entry.status === 'draft' && (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            onClick={(e) => {
                              e.stopPropagation();
                              openEditModal(entry);
                            }}
                            title={t('common.edit')}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8 text-success-text"
                            onClick={(e) => {
                              e.stopPropagation();
                              requestAction(entry.id, 'post');
                            }}
                            title={t('journal.postEntry')}
                          >
                            <SendHorizontal className="size-3.5" />
                          </Button>
                        </>
                      )}
                      {entry.status === 'posted' && (
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-8 text-red-600 hover:text-red-700"
                          onClick={(e) => {
                            e.stopPropagation();
                            requestAction(entry.id, 'void');
                          }}
                          title={t('journal.voidEntry')}
                        >
                          <Ban className="size-3.5" />
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>

      {!loading && nextCursor && (
        <Button variant="outline" disabled={batchLoading || selectingAll} onClick={() => void fetchEntries(nextCursor)}>
          {t('journal.loadMoreEntries')}
        </Button>
      )}

      <JournalFormDialog
        open={modalOpen}
        onOpenChange={(val) => {
          setModalOpen(val);
          if (!val) setEditingEntryId(null);
        }}
        editingEntryId={editingEntryId}
        formDate={formDate}
        onFormDateChange={setFormDate}
        formDescription={formDescription}
        onFormDescriptionChange={setFormDescription}
        formReference={formReference}
        onFormReferenceChange={setFormReference}
        formLines={formLines}
        accounts={accounts}
        onAddLine={addLine}
        onRemoveLine={removeLine}
        onUpdateLine={updateLine}
        totalDebits={totalDebits}
        totalCredits={totalCredits}
        isBalanced={isBalanced}
        saving={saving}
        onSave={handleSave}
      />

      <ConfirmActionDialog
        open={confirmOpen}
        onOpenChange={setConfirmOpen}
        action={confirmAction}
        loading={actionLoading}
        onConfirm={executeAction}
        reason={voidReason}
        onReasonChange={setVoidReason}
      />
    </div>
  );
}
