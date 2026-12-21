'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AccountSelector, type GlAccountOption } from '@/components/spa/journal/AccountSelector';
import { EntityAccountGuidance } from '@/components/learning/EntityAccountGuidance';
import type { AccountGuidance, GuidanceAccount } from '@/lib/services/entity-account-guidance';
import { Button } from '@/components/ui/button';
import { useLanguageStore } from '@/store/language-store';
import { rankPublicBusinesses } from '@/lib/services/public-business-ranking';
import { publicBusinessDomain } from '@/lib/services/public-business-domain';

type Statement = { id: string; accountName: string; startDate: string; endDate: string };
type State = 'categorized' | 'suggested' | 'pending' | 'conflict' | 'ignored';
type Result = { id: string; date: string; description: string; amount: number; currency: string; bankAccount: string; bankAccountId: string; state: State; entity?: { id: string; name: string; confirmedRole?: string | null; rememberedRelationship?: string | null; confirmedIdentity?: string | null } | null; account?: string; accountCode?: string; rule?: string };
const accountLabel = (row: Result) => [row.accountCode, row.account].filter(Boolean).join(' · ');

type BalanceSummary = { bankAccountId: string; accountName: string; currency: string; openingDate: string; closingDate: string; openingBalance: number; closingBalance: number };

function submitTextOnEnter(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>, enabled: boolean, submit: () => void) {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
  event.preventDefault();
  if (enabled && !event.repeat) submit();
}

type PublicBusinessMatch = { name: string; summary: string; url: string; sourceSummary?: string };

function EntityRelationship({ companyId, name, rows, confirmedIdentity, remembered, activeRelationship, onConfirm }: { companyId: string; name: string; rows: readonly Result[]; confirmedIdentity?: string | null; remembered: string; activeRelationship: string; onConfirm: (relationship: string) => void }) {
  const { t, language } = useLanguageStore();
  const label = (key: string) => t('bankRules.statementAnalysis.' + key);
  const needsLookup = !confirmedIdentity && !remembered && !activeRelationship;
  const automaticDomain = publicBusinessDomain(name);
  const [commercialName, setCommercialName] = useState('');
  const [lookupBusy, setLookupBusy] = useState(false);
  const [publicResult, setPublicResult] = useState<
    PublicBusinessMatch | 'choose' | 'not-found' | 'unavailable' | null
  >(null);
  const [publicOptions, setPublicOptions] = useState<PublicBusinessMatch[]>([]);
  const publicMatch = publicResult && typeof publicResult === 'object' ? publicResult : null;
  const lookup = useRef<AbortController | null>(null);
  useEffect(() => () => lookup.current?.abort(), []);
  const lookupIdentity = async (query: string, manual = false) => {
    if (!needsLookup || lookup.current || publicResult !== null || !query.trim()) return;
    const request = new AbortController();
    lookup.current = request;
    setLookupBusy(true);
    try {
      const response = await fetch('/api/company-knowledge/public-business?companyId=' + encodeURIComponent(companyId), {
        method: 'POST', signal: request.signal, headers: { 'Content-Type': 'application/json', 'x-locale': language },
        body: JSON.stringify({ publicName: query.trim(), ...(manual && { manual: true }) }),
      });
      if (request.signal.aborted) return;
      if (response.status === 400) { setPublicResult('not-found'); return; }
      if (!response.ok) throw new Error('Public lookup unavailable');
      const data = await response.json();
      if (request.signal.aborted) return;
      const candidates = Array.isArray(data.candidates) ? data.candidates.slice(0, 3) as PublicBusinessMatch[] : [];
      if (candidates.length > 1) {
        setPublicOptions(candidates);
        setPublicResult('choose');
      } else {
        setPublicResult(candidates[0] ?? 'not-found');
      }
    } catch {
      if (!request.signal.aborted) setPublicResult('unavailable');
    } finally {
      if (lookup.current === request) lookup.current = null;
      if (!request.signal.aborted) setLookupBusy(false);
    }
  };
  const [description, setDescription] = useState(remembered);
  const [clarification, setClarification] = useState('');
  const [answer, setAnswer] = useState<{ relationship: string | null; question: string | null } | null>(remembered ? { relationship: remembered, question: null } : null);
  const [confirmed, setConfirmed] = useState(Boolean(remembered));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const details = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => () => pending.current?.abort(), []);
  const interpret = async () => {
    if (pending.current || description.trim().length < 3 || (answer?.question && !clarification.trim())) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError(null);
    setConfirmed(false);
    try {
      const response = await fetch('/api/learning/suggest-role?companyId=' + encodeURIComponent(companyId), {
        method: 'POST', signal: request.signal, headers: { 'Content-Type': 'application/json', 'x-locale': language },
        body: JSON.stringify({
          relationshipOnly: true, description: description.trim(), movementClarification: clarification.trim(),
          ...(publicMatch && { publicIdentity: { name: publicMatch.name, summary: publicMatch.summary || publicMatch.sourceSummary || '' } }),
        }),
      });
      const data = await response.json();
      if (!response.ok) { setError(data.code === 'AI_NOT_CONFIGURED' ? 'relationshipUnavailable' : data.code === 'AI_PROVIDER_RATE_LIMITED' ? 'relationshipRateLimited' : 'relationshipFailed'); return; }
      if (data.question && clarification) setDescription((description.trim() + ' ' + clarification.trim()).slice(0, 300));
      if (!request.signal.aborted) { setAnswer(data); setClarification(''); }
    } catch { if (!request.signal.aborted) setError('relationshipFailed'); }
    finally { pending.current = null; if (!request.signal.aborted) setBusy(false); }
  };
  const canInterpret = !busy && description.trim().length >= 3 && (!answer?.question || Boolean(clarification.trim()));
  const sendOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>) =>
    submitTextOnEnter(event, canInterpret && !confirmed && !answer?.relationship, interpret);
  return <details ref={details} className="group min-w-0" onToggle={event => {
    if (event.currentTarget.open && automaticDomain) void lookupIdentity(automaticDomain);
  }}>
    <summary ref={trigger} className="flex w-fit max-w-full cursor-pointer list-none items-center gap-2 rounded-md border border-neutral-950/40 bg-white/90 px-3 py-1.5 text-sm font-semibold text-neutral-950 shadow-sm hover:bg-white focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-neutral-950 [&::-webkit-details-marker]:hidden">
      {activeRelationship && <span aria-hidden="true" className="shrink-0 text-emerald-800">✓</span>}
      <span className="min-w-0 break-words">{activeRelationship || label('relationshipTitle')}</span>
      <span aria-hidden="true" className="ml-0.5 inline-flex shrink-0 group-open:rotate-180 motion-safe:transition-transform">⌄</span>
    </summary>
    <div className="mt-2 w-full space-y-2 rounded-md border bg-card p-3 text-card-foreground sm:w-96">
      {needsLookup && <div role="status" className="text-sm">
        {publicResult === null ? automaticDomain || lookupBusy ? label('publicLookupWorking') : <>
          <label className="block text-sm">{label('publicLookupCommercialName')}
            <input className="mt-1 block w-full rounded border bg-background p-2" value={commercialName}
              maxLength={80} onChange={event => setCommercialName(event.target.value)}
              onKeyDown={event => submitTextOnEnter(event, Boolean(commercialName.trim()), () => lookupIdentity(commercialName, true))} />
          </label>
          <p className="text-xs text-muted-foreground">{label('publicLookupCommercialPrivacy')}</p>
          <Button type="button" variant="outline" size="sm" disabled={!commercialName.trim()}
            onClick={() => lookupIdentity(commercialName, true)}>{label('publicLookupCommercialSearch')}</Button>
        </> : publicResult === 'not-found' ? label('publicLookupNotFound')
          : publicResult === 'unavailable' ? label('publicLookupUnavailable')
          : publicResult === 'choose' ? <>
            <p>{label('publicLookupChoose')}</p>
            {rankPublicBusinesses(publicOptions, rows, name).map(option => <div key={option.url} className="my-1">
              <Button type="button" variant="outline" size="sm" onClick={() => setPublicResult(option)}>{option.name}</Button>
              <p>{option.summary || label('publicLookupSummaryUnavailable')} <a href={option.url} target="_blank" rel="noopener noreferrer" className="underline">{label('publicLookupSource')}</a></p>
            </div>)}
            <Button type="button" variant="ghost" size="sm" onClick={() => setPublicResult('not-found')}>{label('publicLookupNone')}</Button>
          </> : <>
            <p><strong>{publicResult.name}</strong>{': ' + (publicResult.summary || label('publicLookupSummaryUnavailable'))}{' '}
              <a href={publicResult.url} target="_blank" rel="noopener noreferrer" className="underline">{label('publicLookupSource')}</a>
            </p>
          </>}
      </div>}
      {(!needsLookup || (publicResult !== 'choose' && (publicResult !== null || !automaticDomain))) && <>
      {confirmedIdentity && <p className="text-sm"><strong>{label('identityConfirmed')}</strong> {confirmedIdentity}</p>}
      <label className="block text-sm font-medium">{t('bankRules.statementAnalysis.relationshipQuestion', { name })}
        <textarea className="mt-1 block w-full rounded border bg-background p-2" rows={2} maxLength={300} value={description}
          disabled={busy} onKeyDown={sendOnEnter} onChange={event => { setDescription(event.target.value); setAnswer(null); setClarification(''); setConfirmed(false); setError(null); }} />
      </label>
      <p className="text-xs text-muted-foreground">{label('relationshipPrivacy')}</p>
      {answer?.question && <label className="block text-sm">{answer.question}
        <textarea className="mt-1 block w-full rounded border bg-background p-2" rows={2} maxLength={300} value={clarification}
          disabled={busy} onKeyDown={sendOnEnter} onChange={event => setClarification(event.target.value)} />
      </label>}
      {error && <p role="alert">{label(error)}</p>}
      {answer?.relationship && <p role="status">{label(confirmed ? 'relationshipConfirmed' : 'relationshipUnderstood')} <strong>{answer.relationship}</strong></p>}
      {answer?.relationship && !confirmed ? <Button type="button" size="sm" disabled={busy} onClick={async () => {
        const relationship = answer.relationship;
        if (!relationship) return;
        setBusy(true);
        setError(null);
        try {
          const keywords = [...new Set(name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])].slice(0, 30);
          const res = await fetch('/api/ai-assistant/memory?companyId=' + encodeURIComponent(companyId), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ companyId, decision: 'approve', scope: 'bank_relationship', proposal: {
              type: 'fact', title: name.slice(0, 200), content: name + ': ' + relationship, keywords,
            } }),
          });
          if (!res.ok) { setError('relationshipFailed'); return; }
          setConfirmed(true);
          onConfirm(relationship);
          if (details.current) details.current.open = false;
          trigger.current?.focus();
        } catch { setError('relationshipFailed'); }
        finally { setBusy(false); }
      }}>{label('relationshipConfirm')}</Button> : !confirmed &&
        <Button type="button" size="sm" disabled={!canInterpret} onClick={interpret}>
          {label(busy ? 'relationshipWorking' : 'relationshipAnalyze')}
        </Button>}
      </>}
    </div>
  </details>;
}

const bankReferenceMarker = /\b(?:conf(?:irmation)?|ref(?:erence)?|txn|trace|auth(?:orization)?)\s*[#:]|\b(?:conf|ref|trace)\s+(?=[a-z0-9]{5,})/i;

function accountMovementText(description: string, party?: string) {
  let text = description.split(bankReferenceMarker)[0]?.trim() ?? '';
  if (party) {
    const target = party.trim().toLowerCase();
    const offset = target ? text.toLowerCase().indexOf(target) : -1;
    if (offset >= 0) text = text.slice(0, offset) + ' ' + text.slice(offset + target.length);
  }
  return text.replace(/\b(?=[a-z0-9-]*\d)[a-z0-9-]+\b/gi, '').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function readEdiCredit(row: Result) {
  if (!(row.amount > 0)) return null;
  // EDI credits keep the originator/payment prefix and the complete named
  // recipient field. Only the single ID token is allowed to vary.
  const fields = row.description.trim().match(/^(\S.+?\s+DES:\s*EDI PAYMNT\s+ID:)\s*[a-z0-9-]+\s+(INDN:\s*[\p{L}\p{M}][\p{L}\p{M}\s&'’.,-]+)$/iu);
  return fields ? { prefix: fields[1], suffix: fields[2] } : null;
}

const normalizeRuleText = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');

function previewPattern(row: Result, allowBlank: boolean) {
  if (row.state !== 'pending' || !Number.isFinite(row.amount) || row.amount === 0) return null;
  const edi = readEdiCredit(row);
  const description = edi ? JSON.stringify(['edi', normalizeRuleText(edi.prefix), normalizeRuleText(edi.suffix)])
    : accountMovementText(row.description, row.entity?.name).toLowerCase();
  return description || allowBlank ? JSON.stringify([row.bankAccountId, row.currency, Math.sign(row.amount), description]) : null;
}

function matchingPreviewRows(rows: Result[]) {
  const first = rows[0];
  if (!first) return false;
  const allowBlank = rows.length === 1;
  const pattern = previewPattern(first, allowBlank);
  return pattern !== null && rows.every(row => previewPattern(row, allowBlank) === pattern);
}

function selectionConflictIds(rows: Result[]) {
  if (!rows.length || matchingPreviewRows(rows)) return new Set<string>();
  const patterns = new Map<string, string[]>();
  for (const row of rows) {
    const pattern = previewPattern(row, false);
    if (pattern === null) continue;
    const ids = patterns.get(pattern) ?? [];
    ids.push(row.id);
    patterns.set(pattern, ids);
  }
  const [largest, next] = [...patterns.values()].sort((a, b) => b.length - a.length);
  const baseline = largest && largest.length > (next?.length ?? 0) ? new Set(largest) : null;
  return new Set(rows.filter(row => !baseline?.has(row.id)).map(row => row.id));
}

export type StatementRuleSuggestion = {
  companyId: string;
  name: string;
  role: string;
  bankAccountId: string;
  bankAccount: string;
  exampleCount: number;
  direction: 'debit' | 'credit';
  account: GlAccountOption;
  conditionType: 'starts_with' | 'equals';
  conditionValue: string;
  requiredDescription?: string;
  requiredDescriptionOperator?: 'ends_with';
};

function selectedRuleSuggestion(rows: Result[], companyId: string, entityName: string, role: string, account: GlAccountOption, meaning: string): StatementRuleSuggestion | null {
  const first = rows[0];
  if (!first?.bankAccountId || rows.length < 2 || !matchingPreviewRows(rows)) return null;
  const raw = first.description.trim();
  const edi = readEdiCredit(first);
  const normalize = normalizeRuleText;
  // Keep both the payment type and the bank's complete named-party field.
  // Matching just the prefix before the ACH reference would include other people.
  const achFields = /^(\S.+?\s+DES:\s*ACH PMT\s+ID:)\s*\S+\s+(INDN:\s*[^:]+?\s+CO\s+ID:)/i;
  const ach = raw.match(achFields);
  if (ach && !rows.every(row => {
    const fields = row.description.trim().match(achFields);
    return fields && normalize(fields[1]) === normalize(ach[1]) && normalize(fields[2]) === normalize(ach[2]);
  })) return null;
  const marker = raw.match(bankReferenceMarker);
  const prefix = edi?.prefix ?? ach?.[1] ?? (marker && marker.index !== undefined && /[#:]$/.test(marker[0])
    ? raw.slice(0, marker.index + marker[0].length) : '');
  const value = prefix || raw;
  if (!value || (!edi && !ach && !rows.every(row => {
    const description = row.description.trim().toLowerCase();
    return prefix ? description.startsWith(value.toLowerCase()) : description === value.toLowerCase();
  }))) return null;
  return {
    companyId, name: [entityName, meaning].join(' · '), role, account,
    bankAccountId: first.bankAccountId, bankAccount: first.bankAccount,
    exampleCount: rows.length, direction: first.amount < 0 ? 'debit' : 'credit',
    conditionType: prefix ? 'starts_with' : 'equals', conditionValue: value,
    ...(edi ? { requiredDescription: edi.suffix, requiredDescriptionOperator: 'ends_with' as const }
      : ach ? { requiredDescription: ach[2] } : {}),
  };
}

function contextualSubaccountName(accounts: GlAccountOption[], code: string, entity: string | undefined, language: string) {
  const selected = accounts.find(account => account.code === code);
  const parent = selected?.code.includes('-') ? accounts.find(account => account.id === selected.parentId) ?? selected : selected;
  const labels = parent?.name.split(' / ').map(label => label.trim()).filter(Boolean) ?? [];
  const concept = language === 'es' ? labels[labels.length - 1] : labels[0];
  return [concept, entity?.trim()].filter(Boolean).join(' · ');
}

function PreviewAccountHelp({ companyId, rows, role, accounts, bulk, onCreated, onResult }: { companyId: string; rows: Result[]; role: string; accounts: GlAccountOption[]; onCreated: (account: GuidanceAccount) => void; bulk: { count: number; code: string; apply: () => void } | null; onResult: (id: string | null, alternatives?: string[], chosen?: boolean) => void }) {
  const { t, language } = useLanguageStore();
  const label = (key: string) => t('bankRules.statementAnalysis.' + key);
  const [question, setQuestion] = useState('');
  const [reply, setReply] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [guidance, setGuidance] = useState<AccountGuidance>();
  const [interpretation, setInterpretation] = useState('');
  const [proposal, setProposal] = useState<{ parent: GuidanceAccount; name: string } | null>(null);
  const [selectedCode, setSelectedCode] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  const [createdSubaccount, setCreatedSubaccount] = useState<GuidanceAccount | null>(null);
  const [creatingSubaccount, setCreatingSubaccount] = useState(false);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const previousRole = useRef(role);
  const resetClarification = useRef(false);
  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (previousRole.current === role) return;
    previousRole.current = role;
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    setQuestion('');
    setGuidance(undefined);
    setInterpretation('');
    setProposal(null);
    setSelectedCode('');
    setCreatedSubaccount(null);
    setMessage('');
    setCollapsed(false);
  }, [role]);
  const compatibleSelection = matchingPreviewRows(rows);
  const mixedSelection = rows.length > 0 && !compatibleSelection;
  const getAccount = async (resume = false) => {
    const row = rows[0];
    const answer = resume ? '' : reply.trim();
    setCollapsed(false);
    if (pending.current || (!resume && question && !answer)) return;
    if (!row || !compatibleSelection) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setMessage('');
    onResult(null);
    setGuidance(undefined);
    setInterpretation('');
    setProposal(null);
    setSelectedCode('');
    setCreatedSubaccount(null);
    const next = answer ? [...history, answer] : history;
    try {
      const response = await fetch('/api/learning/suggest-role?companyId=' + encodeURIComponent(companyId), {
        method: 'POST', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'x-locale': language },
        body: JSON.stringify({
          previewAccountOnly: true,
          previewSelection: { bankAccountId: row.bankAccountId, ids: rows.map(movement => movement.id) },
          resetClarification: resetClarification.current,
          previewRole: role,
          previewCounterparty: row.entity?.name,
          previewAnswer: answer,
          previewQuestion: answer ? question : undefined,
          description: accountMovementText(row.description, row.entity?.name) || label('accountUnknownMovement'),
          directionProfile: { creditPct: Number(row.amount > 0), debitPct: Number(row.amount < 0) },
          movementClarification: next.slice(-3).map(part => part.slice(0, 150)).join(' '),
        }),
      });
      const data = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok) { setMessage(data.code === 'AI_NOT_CONFIGURED' ? 'relationshipUnavailable' : data.code === 'AI_PROVIDER_RATE_LIMITED' ? 'relationshipRateLimited' : data.code === 'AI_PREVIEW_INVALID' ? 'accountPreviewInvalid' : 'relationshipFailed'); return; }
      setInterpretation(typeof data.interpretation === 'string' ? data.interpretation : '');
      const proposedParent = accounts.find(account => account.id === data.subaccountProposal?.parent?.id);
      if (proposedParent && typeof data.subaccountProposal.name === 'string') {
        setProposal({ parent: { ...proposedParent, parentId: proposedParent.parentId ?? null }, name: data.subaccountProposal.name });
      }
      resetClarification.current = false;
      setHistory(next.slice(-3));
      if (answer) setReply('');
      setQuestion(typeof data.question === 'string' ? data.question : '');
      const id = typeof data.accountId === 'string' && !data.question ? data.accountId : null;
      const candidates = Array.isArray(data.candidateIds) ? data.candidateIds.filter((key: unknown): key is string => typeof key === 'string') : undefined;
      onResult(id, candidates);
      if (id) {
        setGuidance(data.accountGuidance as AccountGuidance | undefined);
        setSelectedCode(accounts.find(account => account.id === id)?.code ?? '');
        setMessage('accountGroupSuggested');
      }
      else if (!data.question) setMessage(data.understood === 'ownerWithdrawal' ? (candidates?.length ? 'accountWithdrawalChoices' : 'accountWithdrawalMissing') : data.accountIssue === 'rejected' ? 'accountPreviewRejected' : data.accountIssue === 'missing' ? 'accountPreviewMissing' : data.accountIssue === 'unresolved' ? 'accountPreviewUnresolved' : 'accountNoMatch');
    } catch { if (!controller.signal.aborted) setMessage('relationshipFailed'); }
    finally { if (pending.current === controller) { pending.current = null; setBusy(false); } }
  };
  const startOver = () => {
    if (pending.current || !compatibleSelection) return;
    setCollapsed(false);
    setReply('');
    setHistory([]);
    resetClarification.current = true;
    setGuidance(undefined);
    setInterpretation('');
    setProposal(null);
    setSelectedCode('');
    setCreatedSubaccount(null);
    setMessage('');
    onResult(null, []);
    setQuestion(label('accountPurposeQuestion'));
  };
  const canReply = !busy && Boolean(reply.trim());
  return <>
    <Button type="button" size="sm" variant="secondary" disabled={!compatibleSelection || busy || creatingSubaccount}
      className="lg:col-start-3 lg:justify-self-end" title={label('accountPreviewPrivacy')}
      onClick={() => void getAccount(true)}>
      {label(busy ? 'relationshipWorking' : 'accountLookUp')}
    </Button>
    {mixedSelection && <div role="status" className="order-last col-span-full w-full rounded-md border-2 border-red-600 bg-red-50 px-3 py-2 text-sm text-red-950 dark:border-red-500 dark:bg-red-950 dark:text-red-100">
      <strong className="block text-base"><span aria-hidden="true">⚠ </span>{label('accountMixedTitle')}</strong>
      <p>{label('accountMixedSelection')}</p>
    </div>}
    {!collapsed && (busy || question || message || bulk || interpretation) && <div className="order-last col-span-full grid w-full gap-2 rounded-md border bg-card p-3 text-card-foreground sm:grid-cols-[1fr_auto]">
    <div>
      <p className="text-xs text-muted-foreground">{label('accountPreviewPrivacy')}</p>
      {interpretation && <p className="text-sm">{t('bankRules.statementAnalysis.accountInterpretation', { interpretation })}</p>}
      {question && <label className="block pt-1 text-sm">{question}
        <input className="mt-1 block w-full rounded border bg-background px-2 py-1" maxLength={110}
          value={reply} disabled={busy} onChange={event => setReply(event.target.value)}
          onKeyDown={event => submitTextOnEnter(event, canReply, getAccount)} />
      </label>}
      {!busy && (question || message) && <Button type="button" variant="ghost" size="sm" onClick={startOver}>{label('accountStartOver')}</Button>}
      {message && <p role="status">{label(message === 'accountPreviewMissing' && !proposal ? 'accountPreviewNoParent' : message)}</p>}
      {proposal && <p className="text-sm">{t('bankRules.statementAnalysis.accountSubaccountProposal', { name: proposal.name, parent: proposal.parent.name, code: proposal.parent.code })}</p>}
      {(guidance?.account || proposal || selectedCode) && <EntityAccountGuidance companyId={companyId} guidance={guidance}
        accounts={accounts.filter(account => account.accountType === (guidance?.account?.accountType ?? proposal?.parent.accountType ?? accounts.find(selected => selected.code === selectedCode)?.accountType)).map(account => ({ ...account, parentId: account.parentId ?? null }) as GuidanceAccount)}
        locale={language} rentReceipt={Boolean(rows[0] && rows[0].amount > 0)} clarification="" selectedCode={selectedCode}
        comparisonAccounts={accounts.map(account => ({ ...account, parentId: account.parentId ?? null }))}
        suggestedEntityName={rows[0]?.entity?.name}
        proposedParentCode={proposal?.parent.code}
        suggestedSubaccountName={proposal?.name ?? [accounts.find(account => account.code === selectedCode)?.name.split(' / ').at(language === 'es' ? -1 : 0), rows[0]?.entity?.name].filter(Boolean).join(' · ')} onClarify={() => {}} onBusyChange={setCreatingSubaccount} t={t}
        confirmCreateInChart restrictToSuggestion allowSuggestedBreakdown onCreated={account => { setCreatedSubaccount(account); setProposal(null); onCreated(account); }}
        onSelect={code => {
          setSelectedCode(code);
          const existing = accounts.find(account => account.code === code);
          if (existing) { setProposal(null); onResult(existing.id, undefined, true); }
        }} />}
      {createdSubaccount && <p role="status">{t('bankRules.statementAnalysis.subaccountCreated', { code: createdSubaccount.code, name: createdSubaccount.name })}</p>}
      {bulk && <div className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3">
        <Button type="button" size="sm" disabled={busy || creatingSubaccount} onClick={() => { bulk.apply(); setCollapsed(true); setMessage(''); }}>
          {t(bulk.count === 1 ? 'bankRules.statementAnalysis.assignBatchOne' : 'bankRules.statementAnalysis.assignBatchMany', { count: bulk.count, code: bulk.code })}
        </Button>
        <span className="text-xs text-muted-foreground">{label('assignBatchPreview')}</span>
      </div>}
    </div>
    {question && <Button type="button" size="sm" variant="outline" disabled={!canReply} onClick={() => void getAccount()}>
      {label(busy ? 'relationshipWorking' : 'accountAnswer')}
    </Button>}
  </div>}
  </>;
}

export function BankStatementAnalysisPanel({ companyId, accounts: baseAccounts, onClose, onSuggestRule }: { companyId: string; accounts: GlAccountOption[]; onClose: () => void; onSuggestRule: (draft: StatementRuleSuggestion, onSaved: () => void) => void }) {
  const { t, language } = useLanguageStore();
  const [createdAccounts, setCreatedAccounts] = useState<GuidanceAccount[]>([]);
  const accounts = [...baseAccounts, ...createdAccounts.filter(account => !baseAccounts.some(base => base.id === account.id))];
  const [statements, setStatements] = useState<Statement[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [selectedRows, setSelectedRows] = useState<Set<string>>(() => new Set());
  const [savedRuleGroups, setSavedRuleGroups] = useState<Record<string, boolean>>({});
  const [choices, setChoices] = useState<Record<string, string | null>>({});
  const [assigned, setAssigned] = useState<Record<string, string>>({});
  const [roles, setRoles] = useState<Record<string, string>>({});
  const [rulePatternWarning, setRulePatternWarning] = useState<string | null>(null);
  const [guided, setGuided] = useState<Record<string, string | null>>({});
  const [guidanceOptions, setGuidanceOptions] = useState<Record<string, string[]>>({});
  const clearLocalAssignments = (rows: Result[]) => {
    const clear = <T,>(previous: Record<string, T>) => {
      const next = { ...previous };
      for (const row of rows) delete next[row.id];
      return next;
    };
    setChoices(clear);
    setAssigned(clear);
  };
  const effectiveAccountId = (id: string) => choices[id] === undefined ? guided[id] ?? null : choices[id];
  const optionsFor = (row: Result) => accounts.filter(account => row.amount !== 0 &&
    (account.id === guided[row.id] || (guidanceOptions[row.id]?.length ? guidanceOptions[row.id].includes(account.id) : account.normalBalance === (row.amount < 0 ? 'debit' : 'credit'))));
  const [job, setJob] = useState<string[] | null>(null);
  const [report, setReport] = useState<{ results: Result[]; balances: BalanceSummary[]; statementCount: number; bankNames?: string[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const selectorRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
      setError(true);
      setLoading(false);
    }, 30_000);
    const params = new URLSearchParams({ companyId });
    for (const id of job ?? []) params.append('statementId', id);
    fetch('/api/bank-rules/analyze-statement?' + params, { signal: controller.signal, cache: 'no-store' })
      .then(async response => {
        if (!response.ok) throw new Error('Statement preview failed');
        const data = await response.json();
        if (controller.signal.aborted) return;
        if (job) setReport(data);
        else {
          setStatements(data.statements);
          setSelected(data.statements.length === 1 ? [data.statements[0].id] : []);
        }
      })
      .catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => {
        clearTimeout(timeout);
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => {
      clearTimeout(timeout);
      controller.abort();
    };
  }, [companyId, job]);
  const locale = language === 'es' ? 'es-AR' : 'en-US';
  const date = (value: string) => new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeZone: 'UTC' }).format(new Date(value + 'T00:00:00Z'));
  const money = (value: number, currency: string) => new Intl.NumberFormat(locale, { style: 'currency', currency }).format(value);
  const renderSavedRows = (rows: Result[]) => (
      <ul className="divide-y">
        {rows.map(row => (
          <li key={row.id} className="grid grid-cols-[4.5rem_minmax(0,1fr)_8.5rem] items-center gap-3 px-4 py-2 text-sm lg:grid-cols-[4.5rem_minmax(0,1fr)_8.5rem_minmax(14rem,24rem)]">
            <span className="whitespace-nowrap">{date(row.date)}</span>
            <span className="min-w-0" title={row.description}>{row.description}</span>
            <span className="whitespace-nowrap text-right tabular-nums">{money(row.amount, row.currency)}</span>
            <span className="col-start-2 min-w-0 font-medium lg:col-start-auto">{accountLabel(row)}</span>
          </li>
        ))}
      </ul>
  );
  const [totalBeforeBanks, totalAfterBanks] = report
    ? t(report.bankNames?.length
      ? (report.statementCount > 1 ? 'bankRules.statementAnalysis.totalMultipleBanks' : 'bankRules.statementAnalysis.totalOneBank')
      : (report.statementCount > 1 ? 'bankRules.statementAnalysis.totalMultiple' : 'bankRules.statementAnalysis.total'), {
      count: report.results.length, statements: report.statementCount, banks: '{banks}',
    }).split('{banks}')
    : [];
  const setRowsChecked = (ids: string[], checked: boolean) => {
    setSelectedRows(previous => {
      const next = new Set(previous);
      for (const id of ids) {
        if (checked) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };
  const byEntity = new Map<string | null, { name?: string; rows: Result[] }>();
  for (const row of report?.results ?? []) {
    const key = row.entity?.id ?? null;
    const group = byEntity.get(key) ?? { name: row.entity?.name, rows: [] };
    group.rows.push(row);
    byEntity.set(key, group);
  }
  const entityGroups = [...byEntity].sort(([keyA, a], [keyB, b]) =>
    Number(keyA === null) - Number(keyB === null) || b.rows.length - a.rows.length ||
    (a.name ?? '').localeCompare(b.name ?? '', locale));
  return <section className="space-y-4 rounded-lg border bg-card p-4 sm:p-6" aria-labelledby="statement-analysis-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 id="statement-analysis-title" className="text-lg font-semibold">{t('bankRules.analyzeStatement')}</h3>
          <p className="text-sm text-muted-foreground">{t('bankRules.statementAnalysis.description')}</p>
        </div>
        <Button type="button" variant="outline" onClick={onClose}>{t('bankRules.statementAnalysis.back')}</Button>
      </div>
      {loading && <p role="status">{t('bankRules.statementAnalysis.loading')}</p>}
      {error && <p role="alert" className="text-destructive">{t('bankRules.statementAnalysis.error')}</p>}
      {!loading && !error && statements.length === 0 && <p>{t('bankRules.statementAnalysis.empty')}</p>}
      {statements.length > 0 && <div className="flex flex-wrap items-start gap-2">
        <details ref={selectorRef} className="min-w-64 rounded border bg-background px-2 py-2 text-sm">
          <summary className="cursor-pointer">
            {t(selected.length === 0 ? 'bankRules.statementAnalysis.choose'
              : selected.length === statements.length && statements.length > 1 ? 'bankRules.statementAnalysis.all'
              : selected.length === 1 ? 'bankRules.statementAnalysis.selectedOne' : 'bankRules.statementAnalysis.selectedMany',
            { count: selected.length })}
          </summary>
          <fieldset disabled={loading} className="mt-2 max-h-56 divide-y overflow-y-auto border-t">
            <legend className="sr-only">{t('bankRules.statementAnalysis.choose')}</legend>
            {statements.length > 1 && <label className="flex items-center gap-2 py-2 font-medium">
              <input type="checkbox" className="size-4 accent-primary" checked={selected.length === statements.length}
                onChange={e => { setSelected(e.target.checked ? statements.map(s => s.id) : []); setReport(null); setError(false); }} />
              {t('bankRules.statementAnalysis.all')}
            </label>}
            {statements.map(s => <label key={s.id} className="flex cursor-pointer items-center gap-2 py-2">
              <input type="checkbox" className="size-4 shrink-0 accent-primary" checked={selected.includes(s.id)}
                onChange={e => {
                  const checked = e.target.checked;
                  setSelected(ids => checked ? [...ids, s.id] : ids.filter(id => id !== s.id));
                  setReport(null);
                  setError(false);
                }} />
              <span>{s.accountName} · {date(s.startDate)} – {date(s.endDate)}</span>
            </label>)}
          </fieldset>
        </details>
        <Button type="button" disabled={loading || selected.length === 0} onClick={() => {
          if (selectorRef.current) selectorRef.current.open = false;
          setReport(null);
          setLoading(true);
          setError(false);
          setSelectedRows(new Set());
          setSavedRuleGroups({});
          setChoices({});
          setRoles({});
          setGuided({});
          setGuidanceOptions({});
          setAssigned({});
          setRulePatternWarning(null);
          setJob([...selected]);
        }}>
          {t('bankRules.analyzeStatement')}
        </Button>
      </div>}
      {report && <div className="space-y-4">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2">
          <p className="font-medium">
            {totalBeforeBanks}
            {report.bankNames?.length ? <span className="text-orange-700 dark:text-orange-400">{report.bankNames.join(' · ')}</span> : null}
            {totalAfterBanks}
          </p>
          {(['opening', 'closing'] as const).map(kind => (
            <div key={kind} className={kind === 'opening' ? 'col-start-2 row-start-1 space-y-1' : 'col-start-2 row-start-2 space-y-1'}>
              {report.balances.map(balance => (
                <dl key={balance.bankAccountId} className="flex flex-wrap items-baseline justify-end gap-x-2 rounded-lg border bg-muted/30 px-3 py-2 sm:flex-nowrap sm:whitespace-nowrap">
                  <dt className="text-xs font-medium text-muted-foreground">
                    {report.balances.length > 1 && <>{balance.accountName} · </>}
                    {t(kind === 'opening' ? 'bankRules.statementAnalysis.openingBalance' : 'bankRules.statementAnalysis.closingBalance')}
                  </dt>
                  <dd className="whitespace-nowrap font-semibold tabular-nums">{money(kind === 'opening' ? balance.openingBalance : balance.closingBalance, balance.currency)}</dd>
                  <dd className="text-xs text-muted-foreground">{date(kind === 'opening' ? balance.openingDate : balance.closingDate)}</dd>
                </dl>
              ))}
            </div>
          ))}
          <p id="statement-analysis-pending" className="col-start-1 row-start-2 font-semibold">
            {t('bankRules.statementAnalysis.pending')} ({report.results.filter(row => row.state === 'pending').length})
          </p>
        </div>
        {entityGroups.map(([entity, { name, rows }]) => {
          const groupName = name ?? t('bankRules.statementAnalysis.ungrouped');
          const savedRows = rows.filter(row => row.state === 'categorized' && Boolean(row.account));
          const reviewRows = rows.filter(row => row.state !== 'categorized' || !row.account);
          if (reviewRows.length === 0) {
            const destinations = new Map<string, number>();
            for (const row of savedRows) {
              const label = accountLabel(row);
              destinations.set(label, (destinations.get(label) ?? 0) + 1);
            }
            const confirmedRole = rows[0]?.entity?.confirmedRole;
            return (
              <details key={entity ?? 'ungrouped'} className="group rounded border">
                <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-t bg-orange-400 px-4 py-2 text-neutral-950 focus-visible:outline focus-visible:outline-2 [&::-webkit-details-marker]:hidden">
                  <span className="flex min-w-0 items-center gap-2 font-medium">
                    <span aria-hidden="true" className="inline-block transition-transform group-open:rotate-90">▸</span>
                    {groupName} ({rows.length})
                    {confirmedRole && <span className="font-normal">· {t('bankRules.statementAnalysis.savedRole.' + confirmedRole)}</span>}
                  </span>
                  {destinations.size === 1 ? (
                    <span className="min-w-0">
                      {t('bankRules.statementAnalysis.savedAssignment')}: <strong>{destinations.keys().next().value}</strong>
                    </span>
                  ) : (
                    <span className="ml-auto grid min-w-0 max-w-full grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5" aria-label={t('bankRules.statementAnalysis.savedByAccount')}>
                      {[...destinations].map(([label, count]) => (
                        <span key={label} className="col-span-2 grid grid-cols-subgrid items-baseline">
                          <span className="text-right tabular-nums">
                            {t(count === 1 ? 'bankRules.statementAnalysis.savedMovementOne' : 'bankRules.statementAnalysis.savedMovementCount', { count })}
                          </span>
                          <strong className="[overflow-wrap:anywhere]">{label}</strong>
                        </span>
                      ))}
                    </span>
                  )}
                </summary>
                {renderSavedRows(savedRows)}
              </details>
            );
          }
          const checked = reviewRows.filter(row => selectedRows.has(row.id));
          const checkedCount = checked.length;
          const conflicts = selectionConflictIds(checked);
          const eligible = checked.filter(row => row.state === 'pending' && row.amount !== 0 && !assigned[row.id] && guided[row.id] && guided[row.id] === effectiveAccountId(row.id));
          const candidateIds = new Set(eligible.map(row => guided[row.id]));
          const batchAccount = candidateIds.size === 1 ? accounts.find(account => candidateIds.has(account.id)) : undefined;
          const bulk = batchAccount ? { count: eligible.length, code: batchAccount.code, apply: () => {
            setAssigned(previous => {
              const next = { ...previous };
              for (const row of eligible) if (!next[row.id]) next[row.id] = batchAccount.id;
              return next;
            });
          } } : null;
          const savedRole = rows[0]?.entity?.confirmedRole;
          const remembered = rows[0]?.entity?.rememberedRelationship ?? (savedRole ? t('bankRules.statementAnalysis.savedRole.' + savedRole) : '');
          const selectedRole = entity ? roles[entity] ?? remembered : '';
          const helpKey = JSON.stringify(checked.map(row => row.id));
          const examples = checked.filter(row => assigned[row.id]);
          const first = examples[0];
          const sameScope = (row: Result) => first && row.bankAccountId === first.bankAccountId &&
            row.currency === first.currency && Math.sign(row.amount) === Math.sign(first.amount);
          const destination = first && accounts.find(account => account.id === assigned[first.id]);
          const ready = Boolean(entity && destination && first?.amount && examples.length >= 2 &&
            examples.length === checkedCount && examples.every(row => sameScope(row) && assigned[row.id] === destination?.id));
          const draft = ready && destination
            ? selectedRuleSuggestion(examples, companyId, groupName, selectedRole, destination,
                contextualSubaccountName(accounts, destination.code, undefined, language) || destination.name)
            : null;
          const collapsed = entity !== null && savedRuleGroups[entity] === true;
          return <section key={entity ?? 'ungrouped'} className="rounded border">
            {entity && savedRuleGroups[entity] !== undefined && (
              <button type="button" className="flex w-full items-center justify-between gap-3 rounded-t bg-orange-400 px-4 py-2 text-left text-neutral-950 focus-visible:outline focus-visible:outline-2" aria-expanded={!collapsed}
                onClick={() => setSavedRuleGroups(previous => ({ ...previous, [entity]: !collapsed }))}>
                <span className="font-medium">{groupName} ({rows.length})</span>
                <span>{t('bankRules.statementAnalysis.ruleSavedGroup')} {collapsed ? '▸' : '▾'}</span>
              </button>
            )}
            <div hidden={collapsed}>
            <div className="grid grid-cols-2 items-center gap-2 rounded-t border-b bg-orange-400 px-4 py-2 text-neutral-950 dark:bg-orange-400 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto]">
            <h4 className="font-medium">
              <label className="flex cursor-pointer items-center gap-3">
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-primary"
                  aria-label={t('bankRules.statementAnalysis.selectGroup', { group: groupName })}
                  checked={checkedCount === reviewRows.length}
                  ref={input => { if (input) input.indeterminate = checkedCount > 0 && checkedCount < reviewRows.length; }}
                  onChange={e => setRowsChecked(reviewRows.map(row => row.id), e.target.checked)}
                />
                <span>{groupName} ({rows.length})</span>
              </label>
            </h4>
            {entity && <EntityRelationship key={JSON.stringify([companyId, entity, remembered])} companyId={companyId} name={groupName} rows={checked.length ? checked : rows} confirmedIdentity={rows[0]?.entity?.confirmedIdentity} remembered={remembered} activeRelationship={selectedRole} onConfirm={role => {
              setRoles(previous => ({ ...previous, [entity]: role }));
              const scoped = (data: Record<string, string | null>) => {
                const next = { ...data }; rows.forEach(row => delete next[row.id]); return next;
              };
              setChoices(scoped);
              setGuided(scoped);
              setGuidanceOptions(previous => {
                const next = { ...previous }; rows.forEach(row => delete next[row.id]); return next;
              });
              setAssigned(previous => {
                const next = { ...previous }; rows.forEach(row => delete next[row.id]); return next;
              });
            }} />}
            <PreviewAccountHelp key={helpKey} companyId={companyId} rows={checked} role={selectedRole} accounts={accounts} bulk={bulk} onCreated={account => {
              setCreatedAccounts(previous => [...previous.filter(item => item.id !== account.id), account]);
              clearLocalAssignments(checked);
              setGuided(previous => {
                const next = { ...previous }; checked.forEach(row => { next[row.id] = account.id; }); return next;
              });
            }} onResult={(id, alternatives, chosen) => {
              if (chosen) clearLocalAssignments(checked);
              const accountId = id && accounts.some(account => account.id === id) ? id : null;
              if (alternatives) setGuidanceOptions(previous => {
                const next = { ...previous };
                checked.forEach(row => { next[row.id] = alternatives; });
                return next;
              });
              setGuided(previous => {
                const next = { ...previous };
                checked.forEach(row => { next[row.id] = accountId; });
                return next;
              });
            }} />
            <Button type="button" size="sm" variant="secondary" disabled={!ready}
              className="col-start-2 lg:col-start-4" onClick={() => {
                if (draft && entity) onSuggestRule(draft, () => setSavedRuleGroups(previous => ({ ...previous, [entity]: true })));
                else setRulePatternWarning(entity);
              }}>
              {t('bankRules.statementAnalysis.suggestRule')}
            </Button>
            </div>
            {ready && !draft && rulePatternWarning === entity && <p role="status" className="px-4 py-2 text-sm text-muted-foreground">{t('bankRules.statementAnalysis.ruleSelectSimilar')}</p>}
              <ul className="divide-y">{reviewRows.map(row => <li key={row.id} data-selection-conflict={conflicts.has(row.id) || undefined} className={`grid grid-cols-[1rem_4rem_minmax(0,1fr)_7.5rem] items-center gap-3 px-4 py-2 text-sm lg:grid-cols-[1rem_4.5rem_minmax(0,1fr)_8.5rem_minmax(15rem,24rem)_10rem] ${conflicts.has(row.id) ? 'relative bg-red-500/10 before:absolute before:inset-y-0 before:left-0 before:w-1 before:bg-red-500' : ''}`}>
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  aria-label={t('bankRules.statementAnalysis.selectMovement', { date: date(row.date), description: row.description })}
                  checked={selectedRows.has(row.id)}
                  onChange={e => setRowsChecked([row.id], e.target.checked)}
                />
                <span className="whitespace-nowrap">{date(row.date)}</span>
                <span className="min-w-0 lg:truncate" title={row.description}>{conflicts.has(row.id) && <span className="block font-semibold text-red-700 dark:text-red-300">{t('bankRules.statementAnalysis.accountMixedRow')}</span>}{row.description}{row.state !== 'pending' && <span className="block text-muted-foreground lg:ml-2 lg:inline">{t('bankRules.statementAnalysis.' + row.state)}{row.account && <> · {row.account}</>}{row.rule && <> · {row.rule}</>}</span>}</span>
                <span className="whitespace-nowrap text-right tabular-nums">{money(row.amount, row.currency)}</span>
                <div className="col-start-3 min-w-0 lg:col-start-auto">
                  {<AccountSelector
                    showFullName
                    accounts={optionsFor(row)}
                    value={choices[row.id] ?? assigned[row.id] ?? null}
                    onChange={accountId => {
                      setChoices(previous => ({ ...previous, [row.id]: accountId }));
                      setAssigned(previous => {
                        const next = { ...previous };
                        delete next[row.id];
                        return next;
                      });
                    }}
                    placeholder={guided[row.id] && choices[row.id] === undefined
                      ? t('bankRules.statementAnalysis.accountSuggestedLabel', { account: accounts.find(account => account.id === guided[row.id])?.name ?? '' })
                      : t('bankRules.statementAnalysis.chooseAccount')}
                    disabled={optionsFor(row).length === 0 || row.state !== 'pending'}
                  />}

                </div>
                <Button type="button" size="sm" variant="outline" className="w-full min-w-0"
                  title={t(assigned[row.id] ? 'bankRules.statementAnalysis.assignedPreview' : 'bankRules.statementAnalysis.assign')}
                  disabled={!optionsFor(row).some(account => account.id === effectiveAccountId(row.id)) || !!assigned[row.id] || row.state !== 'pending'}
                  onClick={() => {
                    const accountId = effectiveAccountId(row.id);
                    if (accountId) setAssigned(previous => ({ ...previous, [row.id]: accountId }));
                  }}>
                  <span className="truncate">{t(assigned[row.id] ? 'bankRules.statementAnalysis.assignedPreview' : 'bankRules.statementAnalysis.assign')}</span>
                </Button>
              </li>)}</ul>
            {savedRows.length > 0 && (
              <details className="border-t">
                <summary className="cursor-pointer bg-muted/40 px-4 py-2 text-sm font-medium hover:bg-muted">
                  {t('bankRules.statementAnalysis.savedAssignmentDetail', { count: savedRows.length })}
                </summary>
                {renderSavedRows(savedRows)}
              </details>
            )}
            </div>
          </section>;
        })}
      </div>}
  </section>;
}
