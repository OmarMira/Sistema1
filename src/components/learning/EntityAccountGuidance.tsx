'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { firstFreeChildCode } from '@/lib/accounting/first-free-child-code';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import type { AccountGuidance, GuidanceAccount } from '@/lib/services/entity-account-guidance';

const nameKey = (name: string) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
const tokens = (name: string) => name.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';
const containsName = (name: string, query: string) => Boolean(query && name && (' ' + name + ' ').includes(' ' + query + ' '));

type Translate = (key: string, params?: Record<string, string | number>) => string;

interface Props {
  companyId: string;
  guidance?: AccountGuidance;
  accounts: GuidanceAccount[];
  comparisonAccounts?: GuidanceAccount[];
  suggestedEntityName?: string;
  selectedCode: string;
  locale: string;
  rentReceipt: boolean;
  clarification: string;
  suggestedSubaccountName?: string;
  proposedParentCode?: string;
  hideIntentLabel?: boolean;
  onClarify: (value: string) => void;
  onSelect: (code: string) => void;
  onCreated: (account: GuidanceAccount) => void;
  onBusyChange: (busy: boolean) => void;
  t: Translate;
  confirmCreateInChart?: boolean;
  restrictToSuggestion?: boolean;
  allowSuggestedBreakdown?: boolean;
}

export function EntityAccountGuidance({
  companyId,
  guidance,
  accounts,
  comparisonAccounts = accounts,
  suggestedEntityName,
  selectedCode,
  locale,
  rentReceipt,
  clarification,
  suggestedSubaccountName,
  proposedParentCode,
  hideIntentLabel = false,
  onClarify,
  onSelect,
  onCreated,
  onBusyChange,
  t,
  confirmCreateInChart = false,
  restrictToSuggestion = false,
  allowSuggestedBreakdown = false,
}: Props) {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [category, setCategory] = useState('');
  const [declined, setDeclined] = useState('');
  const [reused, setReused] = useState(false);
  const categories = ['revenue', 'expense', 'asset', 'liability', 'equity'];
  const selected = accounts.find(a => a.code === selectedCode);
  const parents = accounts.filter(a => a.id && categories.includes(a.accountType) && ['debit', 'credit'].includes(a.normalBalance)
    && accounts.some(child => child.id !== a.id && child.parentId === a.id && child.accountType === a.accountType));
  const selectedIsSubaccount = Boolean(selected?.parentId && selected.code.includes('-'));
  const selectedDirectParent = selected && selected.id && categories.includes(selected.accountType) && ['debit', 'credit'].includes(selected.normalBalance)
    ? selectedIsSubaccount
      ? accounts.find(a => a.id === selected.parentId && a.accountType === selected.accountType)
      : (parents.find(a => a.id === selected.id)
          ?? (selected.parentId && accounts.some(a => a.id === selected.parentId) ? selected : undefined))
    : undefined;
  const breakdownParent = allowSuggestedBreakdown && selected && categories.includes(selected.accountType) && ['debit', 'credit'].includes(selected.normalBalance) ? selected : undefined;
  const related = breakdownParent ?? (proposedParentCode && !selected ? accounts.find(a => a.code === proposedParentCode) : undefined)
    ?? selectedDirectParent
    ?? parents.find(a => a.id === selected?.parentId && selected.accountType === a.accountType)
    ?? (confirmCreateInChart && selected && !selectedIsSubaccount && categories.includes(selected.accountType) ? selected : undefined);
  const matches = parents.filter(a => a.accountType === category);
  const parent = creating ? related ?? (matches.length === 1 ? matches[0] : undefined) : undefined;

  const chart = comparisonAccounts.filter(a => a.companyId == null || a.companyId === companyId);
  const query = tokens(name);
  const entity = nameKey(name) === nameKey(suggestedSubaccountName ?? '') ? tokens(suggestedEntityName ?? '') : '';
  const duplicate = Boolean(parent && name.trim() && chart.some(a => a.parentId === parent.id && nameKey(a.name) === nameKey(name)));
  const candidates = !parent || !query ? [] : chart.filter(a => a.isActive !== false
    && [query, entity].some(q => containsName(tokens(a.name), q)))
    .map(a => ({
      account: a,
      accountParent: chart.find(p => p.id === a.parentId),
      compatible: a.accountType === parent.accountType && a.normalBalance === parent.normalBalance && accounts.some(option => option.id === a.id),
    }))
    .sort((a, b) => Number(nameKey(b.account.name) === nameKey(name)) - Number(nameKey(a.account.name) === nameKey(name))
      || Number(b.compatible) - Number(a.compatible) || a.account.code.localeCompare(b.account.code));
  const reviewKey = JSON.stringify([parent?.id, nameKey(name), candidates.map(c => [c.account.id, c.compatible])]);
  const reviewRequired = candidates.length > 0 && declined !== reviewKey;
  const childCode = parent ? firstFreeChildCode(parent.code, accounts) : '';
  const canCreate = parent && ['debit', 'credit'].includes(parent.normalBalance) && !!parent.accountType;

  function renderExistingSubaccounts(accountParent: GuidanceAccount) {
    const children = accounts.filter(a => a.id !== accountParent.id && a.parentId === accountParent.id && a.accountType === accountParent.accountType);
    if (children.length === 0) return null;
    return <div className="space-y-1.5" data-testid="existing-subaccounts-list">
      <p className="text-xs text-muted-foreground">
        {t('bankRules.statementAnalysis.existingSubaccountsUnder', { parent: accountParent.name })}
      </p>
      <div className="flex flex-wrap gap-1.5">
        {children.map(sub => <Button key={sub.id} type="button" size="sm"
          variant={selectedCode === sub.code ? 'default' : 'outline'}
          aria-pressed={selectedCode === sub.code}
          className="h-auto min-h-7 whitespace-normal text-left text-xs"
          data-testid="existing-subaccount-option"
          disabled={saving}
          onClick={() => { onSelect(sub.code); setCreating(false); setName(''); setError(''); }}>
          {t('bankRules.statementAnalysis.useExistingSubaccount', { code: sub.code, name: sub.name })}
        </Button>)}
      </div>
    </div>;
  }

  async function createChild() {
    if (!parent || !canCreate || !name.trim() || duplicate || saving || reviewRequired || reused) return;
    setSaving(true);
    onBusyChange(true);
    setError('');
    try {
      const response = await fetch(`/api/accounts?companyId=${encodeURIComponent(companyId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-locale': locale },
        body: JSON.stringify({
          code: childCode, name: name.trim(), accountType: parent.accountType,
          normalBalance: parent.normalBalance, parentId: parent.id,
        }),
      });
      if (!mounted.current) return;
      if (!response.ok) {
        setError(t(response.status === 409 ? 'learning.accountGuidance.codeConflict' : 'learning.accountGuidance.createError'));
        return;
      }
      const { account } = await response.json();
      if (!mounted.current) return;
      onCreated(account);
      onSelect(account.code);
      setCreating(false);
      setName('');
    } catch {
      if (mounted.current) setError(t('learning.accountGuidance.createError'));
    } finally {
      onBusyChange(false);
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <div className="border-t mt-3 pt-3 space-y-3">
      {guidance?.needsClarification && (
        <div className="space-y-2">
          <p className="text-sm font-medium">{guidance.question || t('learning.accountGuidance.clarification')}</p>
          {/* When the only blocker is picking an account, the message explains it and
              the selector below replaces the free-text clarification input. */}
          {!guidance.requiresManualAccountPick && (
            <Input
              aria-label={t('learning.accountGuidance.clarification')}
              placeholder={t('learning.accountGuidance.clarificationPlaceholder')}
              value={clarification}
              onChange={(event) => onClarify(event.target.value)}
              data-testid="guidance-clarification"
            />
          )}
        </div>
      )}
      {guidance?.account && (
        <div className="space-y-2">
          {guidance.reason && <p className="text-sm text-muted-foreground">{guidance.reason}</p>}
          {guidance.intent && !hideIntentLabel && <p className="text-sm">{t(rentReceipt && guidance.intent === 'RENT_PAYMENT' ? 'learning.rentReceipt' : `transactionIntent.${guidance.intent}`)}</p>}
        </div>
      )}
      {selected && <p className="text-sm font-medium">{locale === 'es' ? 'Cuenta seleccionada' : 'Selected account'}: {selected.name} ({selected.code})</p>}
      {!restrictToSuggestion && <details open={!selected}>
        <summary>{locale === 'es' ? 'Ver detalles / Cambiar cuenta' : 'View details / Change account'}</summary>
      <label className="block text-xs text-muted-foreground">{t('learning.accountGuidance.chooseExisting')}
        <Select value={selectedCode} onValueChange={(code) => {
          setReused(false);
          onSelect(code);
          // Simple flow: picking a parent-capable account implies its category,
          // so the separate "¿Qué representa este concepto?" question disappears.
          const chosen = accounts.find((account) => account.code === code);
          if (chosen && categories.includes(chosen.accountType)) {
            setCategory(chosen.accountType);
            setName(suggestedSubaccountName?.trim() ?? '');
          }
        }} disabled={saving}>
          <SelectTrigger data-testid="guidance-account-select" className="mt-1"><SelectValue placeholder={t('learning.accountPlaceholder')} /></SelectTrigger>
          <SelectContent>{accounts.map((account) => <SelectItem key={account.id} value={account.code}>{account.code} — {account.name}</SelectItem>)}</SelectContent>
        </Select>
      </label>
      </details>}
      {(!restrictToSuggestion || breakdownParent) && confirmCreateInChart && !creating && related && renderExistingSubaccounts(related)}
      {!creating && !reused && (!restrictToSuggestion || breakdownParent || (proposedParentCode && !selected)) && (
        <Button
          type="button"
          variant={restrictToSuggestion ? "default" : "outline"}
          size="sm"
          data-testid="create-subaccount-btn"
          onClick={() => {
            setCreating(true);
            setDeclined('');
            setCategory('');
            setName(suggestedSubaccountName?.trim() ?? '');
            setError('');
          }}
        >
          {breakdownParent ? (locale === 'es' ? '¿Querés crear una subcuenta?' : 'Create a subaccount?') : restrictToSuggestion
            ? (locale === 'es' ? 'Crear la subcuenta propuesta' : 'Create the proposed subaccount')
            : (locale === 'es' ? 'Separarlo en una subcuenta' : 'Separate into a subaccount')}
        </Button>
      )}
      {creating && !related && <label className="block text-sm">{t('learning.accountGuidance.category')}
        <select value={category} disabled={saving} onChange={e => { setCategory(e.target.value); setName(suggestedSubaccountName?.trim() ?? ''); setError(''); }}>
          <option value="">—</option>
          {categories.map(key => <option key={key} value={key}>{t(`learning.accountGuidance.${key}`)}</option>)}
        </select>
      </label>}
      {creating && !parent && <>
        {category && <p role="status">{t('learning.accountGuidance.noParent')}</p>}
        <Button type="button" variant="ghost" data-testid="cancel-subaccount-btn" onClick={() => setCreating(false)}>{t('learning.accountGuidance.cancel')}</Button>
      </>}
      {creating && parent && (
        <div className="space-y-2 rounded border border-border p-3" data-testid="subaccount-panel">
          <p className="text-sm font-medium" data-testid="subaccount-parent-label">
            {locale === 'es'
              ? `Subcuenta bajo: ${parent.name}`
              : `Subaccount under: ${parent.name}`}
          </p>
          {!restrictToSuggestion && renderExistingSubaccounts(parent)}
          <details><summary className="text-xs text-muted-foreground cursor-pointer">{locale === 'es' ? 'Detalles técnicos' : 'Technical details'}</summary><span className="text-xs text-muted-foreground">{parent.name} → {childCode}</span></details>
          <label className="block text-sm">{t('learning.accountGuidance.childName')}
          <Input aria-label={t('learning.accountGuidance.childName')} data-testid="subaccount-name" value={name} onChange={(event) => { setName(event.target.value); setDeclined(''); }} disabled={saving} /></label>
          {reviewRequired && <div className="space-y-2" data-testid="subaccount-match-review">
            <p className="text-sm font-medium">{t('learning.accountGuidance.matchQuestion')}</p>
            <ul className="space-y-2">
              {candidates.map(({ account, accountParent, compatible }) => <li key={account.id} className="space-y-1">
                <p className="text-sm">{account.code} - {account.name}</p>
                <p className="text-xs text-muted-foreground">{accountParent
                  ? t('learning.accountGuidance.matchParent', { code: accountParent.code, name: accountParent.name })
                  : t('learning.accountGuidance.matchNoParent')}</p>
                {compatible ? <Button type="button" size="sm" variant="outline" disabled={saving}
                  onClick={() => {
                    setReused(true);
                    setCreating(false);
                    setName('');
                    setError('');
                    onSelect(account.code);
                  }}>{t('learning.accountGuidance.matchReuse', { code: account.code })}</Button>
                  : <p className="text-xs text-warning">{t('learning.accountGuidance.matchIncompatible', { category: t('learning.accountGuidance.' + account.accountType) })}</p>}
              </li>)}
            </ul>
            {!duplicate && <Button type="button" size="sm" variant="ghost" onClick={() => setDeclined(reviewKey)}>
              {t('learning.accountGuidance.matchDifferent')}
            </Button>}
          </div>}
          {duplicate && <p role="status" className="text-xs text-warning">{t('learning.accountGuidance.duplicateName')}</p>}
          {confirmCreateInChart && <p className="text-xs text-muted-foreground">{t('bankRules.statementAnalysis.createSubaccountNote', { code: childCode })}</p>}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" data-testid="confirm-subaccount-btn" onClick={createChild} disabled={saving || !name.trim() || duplicate || reviewRequired || reused}>{t(confirmCreateInChart ? 'bankRules.statementAnalysis.createSubaccountInChart' : 'learning.accountGuidance.confirmCreate')}</Button>
            <Button type="button" size="sm" variant="ghost" data-testid="cancel-subaccount-btn" disabled={saving} onClick={() => { setCreating(false); setError(''); }}>{t('learning.accountGuidance.cancel')}</Button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <p className="text-xs text-muted-foreground">{t('learning.accountGuidance.caution')}</p>
    </div>
  );
}
