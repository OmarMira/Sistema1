'use client';

import { useCallback, useEffect, useState, type MouseEvent } from 'react';
import {
  Plus,
  Play,
  Pencil,
  Trash2,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Zap,
  Loader2,
  Sparkles,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogDescription,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Checkbox } from '@/components/ui/checkbox';
import { useLanguageStore } from '@/store/language-store';
import { useAuthStore } from '@/store/auth-store';
import { toast } from 'sonner';
import { AccountSelector, type GlAccountOption } from '@/components/spa/journal/AccountSelector';
import { BankStatementAnalysisPanel, type StatementRuleSuggestion } from './BankStatementAnalysisPanel';
import { hasBankAccountScope } from '@/lib/rule-engine/bank-account-scope';
import { AppliedBatchesPanel } from '@/components/rules/AppliedBatchesPanel';
import { RuleConflictsPanel, type RuleConflict } from '@/components/rules/RuleConflictsPanel';

/* ─── Types ─── */

interface AmbiguousCandidate {
  ruleId: string;
  ruleName: string;
  confidenceLabel: 'high' | 'medium' | 'low';
  matchQuality: number;
  specificityScore: number;
  evaluatedConditions: { type: string; detail: string }[];
}

interface AmbiguousTx {
  transactionId: string;
  candidates: AmbiguousCandidate[];
}

interface ApplyAllExecuted {
  status: 'EXECUTED';
  success: boolean;
  matched: number;
  total: number;
  remaining: number;
  rulesApplied: Array<{
    ruleId: string;
    ruleName: string;
    count: number;
    confidenceDistribution: { high: number; medium: number; low: number };
  }>;
  policyWarning?: { reasonCode: string; transactionCount: number; profileId: string; profileVersion: string };
  policyUnavailable?: { errorCode: string };
  warning?: string;
  policyObservation?: unknown;
  ambiguousTransactions?: AmbiguousTx[];
  conflicts?: RuleConflict[];
}

interface ApplyAllConfirmation {
  status: 'CONFIRMATION_REQUIRED';
  decision: { reasonCode: string; summary: string; profileId: string; profileVersion: string; readinessStatus: string };
  context: { transactionCount: number; matchedRuleCount: number };
  ambiguousTransactions?: AmbiguousTx[];
}

interface ApplyAllBlocked {
  status: 'BLOCKED';
  reasonCode: string;
  summary: string;
  profileId: string;
  profileVersion: string;
}

type ApplyAllResponse = ApplyAllExecuted | ApplyAllConfirmation | ApplyAllBlocked;

interface GlAccount {
  id: string;
  code: string;
  name: string;
  accountType: string;
}

interface BankRule {
  id: string;
  companyId: string;
  name: string;
  conditionType: string;
  conditionValue: string;
  transactionDirection: string;
  glAccountId: string;
  priority: number;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  glAccount: GlAccount;
  _matchCount: number;
  // V2 fields (additive, no V1 removal)
  conditions: { field: string; operator: string; value: string }[];
  debitGlAccountId: string | null;
  creditGlAccountId: string | null;
}

interface RuleForm {
  name: string;
  conditionType: string;
  conditionValue: string;
  transactionDirection: string;
  glAccountId: string | null;
  priority: number;
  isActive: boolean;
  // V2 fields (additive)
  conditions: { field: string; operator: string; value: string }[];
  debitGlAccountId: string | null;
  creditGlAccountId: string | null;
}

// The real preview the server answers for a draft (POST /api/bank-rules/preview).
interface RuleDraftPreview {
  matchCount: number;
  sample: { id: string; date: string; description: string; amount: number }[];
  window: { movements: number; from: string | null; to: string | null };
}

// Typing a condition asks once the operator pauses, not once per keystroke.
const DRAFT_PREVIEW_DEBOUNCE_MS = 300;

function buildFormConditions(
  form: { conditionType: string; conditionValue: string },
  editingRule: BankRule | null,
  bankAccountId?: string,
  requiredDescription?: string,
  requiredDescriptionOperator: 'contains' | 'ends_with' = 'contains',
) {
  const conditions = buildSimpleFormConditions(form, editingRule);
  if (requiredDescription) conditions.push({ field: 'description', operator: requiredDescriptionOperator, value: requiredDescription });
  return bankAccountId
    ? [...conditions, { field: 'bankAccountId', operator: 'equals', value: bankAccountId }]
    : conditions;
}

const defaultForm: RuleForm = {
  name: '',
  conditionType: 'contains',
  conditionValue: '',
  transactionDirection: 'any',
  glAccountId: null,
  priority: 10,
  isActive: true,
  // V2 fields (additive)
  conditions: [],
  debitGlAccountId: null,
  creditGlAccountId: null,
};

// The accounts the form actually shows, mirroring the server's resolution: once
// either side of the debit/credit pair exists it is the destination, and only
// a rule with no pair falls back to the legacy single glAccountId.
function effectiveAccountIds(draft: RuleForm): { debit: string | null; credit: string | null } {
  const hasBifurcated = Boolean(draft.debitGlAccountId || draft.creditGlAccountId);
  const legacy = hasBifurcated ? null : draft.glAccountId;
  return {
    debit: draft.debitGlAccountId ?? legacy,
    credit: draft.creditGlAccountId ?? legacy,
  };
}

const conditionTypes = [
  'contains',
  'starts_with',
  'ends_with',
  'equals',
  'amount_greater',
  'amount_less',
];

// The amount operators compare a movement amount instead of its description, so
// the stored condition must carry the field they read — otherwise both rule
// engines read the description text as a number and the rule never matches.
function isAmountConditionType(conditionType: string): boolean {
  return conditionType.startsWith('amount');
}

function conditionFieldFor(conditionType: string): 'amount' | 'description' {
  return isAmountConditionType(conditionType) ? 'amount' : 'description';
}

// Amounts are stored in units (the currency amount the operator types, e.g.
// 50000), the same value the rule engines compare. A non-numeric value can only
// ever produce NaN, so the form refuses to save it.
function isNumericAmount(value: string): boolean {
  const trimmed = value.trim();
  return trimmed !== '' && Number.isFinite(Number(trimmed));
}

const directions = ['any', 'debit', 'credit'];

// V2 conditions the simple form owns: the one condition it shows, identified by
// the rule's loaded operator. An edit sends back the conditions the rule already
// had and only rewrites that entry when the user actually changed it. A rule
// with several conditions is never flattened to one, and an amount operator
// always carries `field: 'amount'` so both engines compare the movement amount
// instead of its description. Shared with the draft preview, so the preview
// answers for exactly the rule the save would persist.
function buildSimpleFormConditions(
  payload: { conditionType: string; conditionValue: string },
  editingRule: BankRule | null,
): { field: string; operator: string; value: string }[] {
  const simpleCondition = {
    field: conditionFieldFor(payload.conditionType),
    operator: payload.conditionType,
    value: payload.conditionValue.trim(),
  };
  const loadedConditions = editingRule?.conditions ?? [];
  const descriptionEdited =
    !!editingRule &&
    (payload.conditionType !== editingRule.conditionType ||
      payload.conditionValue.trim() !== editingRule.conditionValue);
  const ownedSimpleSlot = loadedConditions.findIndex(c =>
    c.field === conditionFieldFor(editingRule?.conditionType ?? payload.conditionType) &&
    c.operator === editingRule?.conditionType && String(c.value).trim() === editingRule.conditionValue.trim());
  return loadedConditions.length === 0 || !editingRule
    ? [simpleCondition]
    : descriptionEdited
      ? ownedSimpleSlot >= 0
        ? loadedConditions.map((c, index) => (index === ownedSimpleSlot ? simpleCondition : c))
        : [simpleCondition, ...loadedConditions]
      : loadedConditions;
}

/* ─── Helpers ─── */
function getPriorityBadge(priority: number, t: (k: string) => string) {
  if (priority <= 4) {
    return (
      <Badge className="bg-red-100 text-red-700 border-red-200 dark:bg-red-900/40 dark:text-red-300 dark:border-red-800">
        {t('bankRules.priorityCritical')} ({priority})
      </Badge>
    );
  }
  if (priority <= 9) {
    return (
      <Badge className="bg-warning/15 text-warning border-warning/20">
        {t('bankRules.priorityHigh')} ({priority})
      </Badge>
    );
  }
  if (priority <= 14) {
    return (
      <Badge className="bg-primary/15 text-primary-text border-primary/20">
        {t('bankRules.priorityMedium')} ({priority})
      </Badge>
    );
  }
  return (
    <Badge className="bg-muted text-muted-foreground border-border">
      {t('bankRules.priorityLow')} ({priority})
    </Badge>
  );
}

// Stored condition operator -> i18n key. The one map the dialog select, the
// rule list and the draft preview all read, so the three can never disagree.
// The amount operators have their own camelCase copy: building the key from the
// stored value ("amount_greater") misses it and renders the humanised fallback.
const conditionTypeKeys: Record<string, string> = {
  contains: 'bankRules.contains',
  starts_with: 'bankRules.startsWith',
  ends_with: 'bankRules.endsWith',
  equals: 'bankRules.equals',
  amount_greater: 'bankRules.amountGreater',
  amount_less: 'bankRules.amountLess',
};

function conditionTypeLabel(conditionType: string, t: (k: string) => string): string {
  const key = conditionTypeKeys[conditionType];
  return key ? t(key) : conditionType;
}

function getConditionDisplay(rule: BankRule, t: (k: string) => string): string {
  const dirLabel =
    rule.transactionDirection === 'any'
      ? ''
      : ` (${rule.transactionDirection === 'debit' ? t('bankRules.debit') : t('bankRules.credit')})`;

  return `${conditionTypeLabel(rule.conditionType, t)} '${rule.conditionValue}'${dirLabel}`;
}

function getConditionPreview(form: RuleForm, t: (k: string) => string): string {
  const dirLabel =
    form.transactionDirection === 'any'
      ? ''
      : ` (${form.transactionDirection === 'debit' ? t('bankRules.debit') : t('bankRules.credit')})`;

  if (!form.conditionValue) {
    return `— ${t('bankRules.conditionPreviewHint')}`;
  }

  return `${t('bankRules.description')} ${conditionTypeLabel(form.conditionType, t)} '${form.conditionValue}'${dirLabel}`;
}

/* ─── Component ─── */
export function BankRulesPage() {
  const t = useLanguageStore((s) => s.t);

  // Presentation-only mapping: internal policy codes -> human-readable copy.
  // Backend codes stay untouched (audit trail); the UI never renders them raw.
  const applyAllReasonLabel = (code: string): string => {
    switch (code) {
      case 'INSUFFICIENT_SAMPLE':
        return t('bankRules.applyAllReasons.insufficientSample');
      case 'READINESS_NOT_MET':
        return t('bankRules.applyAllReasons.readinessNotMet');
      case 'HIGH_RISK':
        return t('bankRules.applyAllReasons.highRisk');
      case 'CONDITIONS_WORSENED':
        return t('bankRules.applyAllReasons.conditionsWorsened');
      default:
        return t('bankRules.applyAllReasons.generic');
    }
  };

  const applyAllReadinessLabel = (code: string): string => {
    switch (code) {
      case 'READY':
        return t('bankRules.applyAllReadiness.ready');
      case 'NOT_READY':
        return t('bankRules.applyAllReadiness.notReady');
      case 'INSUFFICIENT_DATA':
        return t('bankRules.applyAllReadiness.insufficientData');
      default:
        return t('bankRules.applyAllReadiness.generic');
    }
  };

  const applyAllDescription = (reasonCode: string, readinessStatus: string): string =>
    reasonCode === 'INSUFFICIENT_SAMPLE' || readinessStatus === 'INSUFFICIENT_DATA'
      ? t('bankRules.applyAllConfirmDesc.insufficientHistory')
      : t('bankRules.applyAllConfirmDesc.generic');
  const activeCompany = useAuthStore((s) => s.activeCompany);

  const [rules, setRules] = useState<BankRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [accountCatalog, setAccountCatalog] = useState<{ companyId: string; accounts: GlAccountOption[] }>();
  const accounts = accountCatalog?.companyId === activeCompany?.id ? accountCatalog?.accounts ?? [] : [];
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  // Modal state
  const [modalOpen, setModalOpen] = useState(false);
  const [analysisOpen, setAnalysisOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<BankRule | null>(null);
  const [form, setForm] = useState<RuleForm>(defaultForm);
  const [ruleSuggestion, setRuleSuggestion] = useState<StatementRuleSuggestion | null>(null);
  const [notifySuggestionSaved, setNotifySuggestionSaved] = useState<(() => void) | null>(null);
  const [accountsTouched, setAccountsTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  // Draft preview: how many movements the draft the form shows would match.
  const [conditionPreview, setConditionPreview] = useState<RuleDraftPreview | null>(null);

  // Fase 3: explicit activation confirmation. A draft only becomes active
  // through this step; applying the rule to history is a separate action.
  const [activateConfirmOpen, setActivateConfirmOpen] = useState(false);
  const [activating, setActivating] = useState(false);
  // Inactive rule the list switch wants to turn on: same confirmation step.
  const [pendingToggleRule, setPendingToggleRule] = useState<BankRule | null>(null);

  // Delete dialog
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [deletingRule, setDeletingRule] = useState<BankRule | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Bulk selection and deletion states
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [bulkDeleteDialogOpen, setBulkDeleteDialogOpen] = useState(false);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<{ companyId: string; target: boolean; rules: BankRule[] } | null>(null);
  const [bulkChanging, setBulkChanging] = useState(false);

  // Apply all dialog
  const [applyDialogOpen, setApplyDialogOpen] = useState(false);
  const [applyState, setApplyState] = useState<{
    view: 'idle' | 'loading' | 'result' | 'confirm' | 'blocked';
    data: ApplyAllResponse | null;
  }>({ view: 'idle', data: null });

  // Conflicts reported by the last apply-all run: movements that were not
  // applied because more than one active rule matched them. Shown until the
  // operator decides which rule stays active; nothing is resolved on its own.
  const [ruleConflicts, setRuleConflicts] = useState<RuleConflict[]>([]);
  const [resolvingConflictTxId, setResolvingConflictTxId] = useState<string | null>(null);

  // Entity onboarding / unified movement review modal

  // Bumped after every successful application so the applied-batches list below
  // the table shows the batch the user just applied, ready to be undone.
  const [appliedBatchesRefreshToken, setAppliedBatchesRefreshToken] = useState(0);

  // Fetch accounts for dropdown
  const fetchAccounts = useCallback(async (signal: AbortSignal) => {
    if (!activeCompany?.id) return;
    try {
      const res = await fetch(`/api/journal/accounts?companyId=${activeCompany.id}`, { signal });
      if (res.ok) {
        const data = await res.json();
        if (!signal.aborted) setAccountCatalog({ companyId: activeCompany.id, accounts: data.data ?? data });
      }
    } catch {
      if (!signal.aborted) toast.error(t('bankRules.errors.loadAccountsFailed'));
    }
  }, [activeCompany, t]);

  // Fetch rules
  const fetchRules = useCallback(async () => {
    if (!activeCompany?.id) return;
    setLoading(true);
    try {
      const res = await fetch(`/api/bank-rules?companyId=${activeCompany.id}`);
      if (res.ok) {
        const data = await res.json();
        setRules(data.data ?? []);
        setSelectedIds([]);
      }
    } catch {
      toast.error(t('bankRules.errors.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [activeCompany, t]);

  useEffect(() => {
    const catalogRequest = new AbortController();
    fetchAccounts(catalogRequest.signal);
    fetchRules();
    return () => catalogRequest.abort();
  }, [fetchAccounts, fetchRules]);

  // Toggle sort direction
  const toggleSort = () => {
    setSortDir((prev) => (prev === 'asc' ? 'desc' : 'asc'));
  };

  const sortedRules = [...rules].sort((a, b) =>
    sortDir === 'asc' ? a.priority - b.priority : b.priority - a.priority,
  );

  const isAllSelected =
    sortedRules.length > 0 && sortedRules.every((r) => selectedIds.includes(r.id));
  const isSomeSelected = selectedIds.length > 0 && !isAllSelected;
  const selectedRules = sortedRules.filter(rule => selectedIds.includes(rule.id));
  const selectedActive = selectedRules.filter(rule => rule.isActive);
  const selectedInactive = selectedRules.filter(rule => !rule.isActive);

  const handleSelectAll = (checked: boolean | 'indeterminate') => {
    if (checked === true) {
      setSelectedIds(sortedRules.map((r) => r.id));
    } else {
      setSelectedIds([]);
    }
  };

  const handleSelectRule = (ruleId: string, checked: boolean | 'indeterminate') => {
    if (checked === true) {
      setSelectedIds((prev) => [...prev, ruleId]);
    } else {
      setSelectedIds((prev) => prev.filter((id) => id !== ruleId));
    }
  };

  const handleBulkDelete = async () => {
    if (selectedIds.length === 0 || !activeCompany?.id) return;
    setBulkDeleting(true);
    try {
      const res = await fetch('/api/bank-rules', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: selectedIds,
          companyId: activeCompany.id,
        }),
      });
      if (res.ok) {
        setBulkDeleteDialogOpen(false);
        fetchRules();
      } else {
        toast.error(t('bankRules.errors.bulkDeleteFailed'));
      }
    } catch {
      toast.error(t('bankRules.errors.bulkDeleteFailed'));
    } finally {
      setBulkDeleting(false);
    }
  };

  // Open create modal
  const handleCreate = () => {
    setRuleSuggestion(null);
    setConditionPreview(null);
    setEditingRule(null);
    setForm(defaultForm);
    setAccountsTouched(false);
    setModalOpen(true);
  };

  const handleSuggestedRule = (draft: StatementRuleSuggestion, onSaved: () => void) => {
    if (draft.companyId !== activeCompany?.id) return;
    setRuleSuggestion(draft);
    setNotifySuggestionSaved(() => onSaved);
    setConditionPreview(null);
    setEditingRule(null);
    setAccountsTouched(false);
    setAccountCatalog(current => {
      const list = current?.companyId === draft.companyId ? current.accounts : [];
      return list.some(account => account.id === draft.account.id) ? current : { companyId: draft.companyId, accounts: [...list, draft.account] };
    });
    setForm({
      ...defaultForm,
      name: draft.name, conditionType: draft.conditionType, conditionValue: draft.conditionValue,
      transactionDirection: draft.direction, isActive: false,
      debitGlAccountId: draft.direction === 'debit' ? draft.account.id : null,
      creditGlAccountId: draft.direction === 'credit' ? draft.account.id : null,
    });
    setModalOpen(true);
  };

  // Open edit modal
  const handleEdit = (rule: BankRule) => {
    setRuleSuggestion(null);
    setConditionPreview(null);
    setEditingRule(rule);
    setAccountsTouched(false);
    setForm({
      name: rule.name,
      conditionType: rule.conditionType,
      conditionValue: rule.conditionValue,
      transactionDirection: rule.transactionDirection,
      glAccountId: rule.glAccountId,
      priority: rule.priority,
      isActive: rule.isActive,
      conditions: rule.conditions,
      debitGlAccountId: rule.debitGlAccountId,
      creditGlAccountId: rule.creditGlAccountId,
    });
    setModalOpen(true);
  };

  // The operator changed the visible account. When an untouched legacy rule
  // still has a single glAccountId, seed the other visible side so changing one
  // selector does not make the other one disappear.
  const updateAccount = (side: 'debit' | 'credit', id: string | null) => {
    setAccountsTouched(true);
    setForm((f) => {
      if (f.transactionDirection === 'any') {
        const legacy = !f.debitGlAccountId && !f.creditGlAccountId ? f.glAccountId : null;
        const nextDebit = side === 'debit' ? id : (f.debitGlAccountId ?? legacy);
        const nextCredit = side === 'credit' ? id : (f.creditGlAccountId ?? legacy);
        return {
          ...f,
          debitGlAccountId: nextDebit,
          creditGlAccountId: nextCredit,
          glAccountId: nextDebit === null && nextCredit === null ? null : f.glAccountId,
        };
      }
      const otherSide = side === 'debit' ? f.creditGlAccountId : f.debitGlAccountId;
      return {
        ...f,
        ...(side === 'debit' ? { debitGlAccountId: id } : { creditGlAccountId: id }),
        glAccountId: id === null && !otherSide ? null : f.glAccountId,
      };
    });
  };

  // Mirror of the server's direction-profile guard for the accounts the form
  // actually shows: a one-way rule needs its own account and that account must
  // match its normal balance; an "any" rule needs both accounts.
  const effectiveAccounts = effectiveAccountIds(form);

  let accountDirectionIssue: string | null = null;
  if (form.transactionDirection === 'any') {
    if (
      (effectiveAccounts.debit || effectiveAccounts.credit) &&
      !(effectiveAccounts.debit && effectiveAccounts.credit)
    ) {
      accountDirectionIssue = t('bankRules.errors.anyDirectionNeedsTwoAccounts');
    }
  } else if (form.transactionDirection === 'debit') {
    const account = effectiveAccounts.debit
      ? accounts.find((a) => a.id === effectiveAccounts.debit)
      : null;
    if (account?.normalBalance === 'credit') {
      accountDirectionIssue = t('bankRules.errors.accountNormalBalanceMismatchDebit');
    }
  } else {
    const account = effectiveAccounts.credit
      ? accounts.find((a) => a.id === effectiveAccounts.credit)
      : null;
    if (account?.normalBalance === 'debit') {
      accountDirectionIssue = t('bankRules.errors.accountNormalBalanceMismatchCredit');
    }
  }

  const hasDestinationAccount =
    form.transactionDirection === 'any'
      ? Boolean(effectiveAccounts.debit && effectiveAccounts.credit)
      : form.transactionDirection === 'debit'
        ? Boolean(effectiveAccounts.debit)
        : Boolean(effectiveAccounts.credit);

  const amountValueInvalid =
    isAmountConditionType(form.conditionType) && !isNumericAmount(form.conditionValue);

  // Real preview — the shared service decides it, never the screen. Debounced
  // and re-asked whenever the condition or its direction changes.
  const draftConditionType = form.conditionType;
  const draftConditionValue = form.conditionValue;
  const draftDirection = form.transactionDirection;
  const draftAmountInvalid =
    isAmountConditionType(draftConditionType) && !isNumericAmount(draftConditionValue);
  const draftCompanyId = activeCompany?.id ?? null;
  const suggestedBankAccountId = ruleSuggestion?.bankAccountId;
  const suggestedRequiredDescription = ruleSuggestion?.requiredDescription;
  const suggestedRequiredDescriptionOperator = ruleSuggestion?.requiredDescriptionOperator;
  const retainedDescription = editingRule?.conditions?.find(c => c.field === 'description' &&
    (c.operator === 'contains' || c.operator === 'ends_with') && c.value !== editingRule.conditionValue);
  const additionalDescription = suggestedRequiredDescription ?? retainedDescription?.value;
  const additionalDescriptionOperator = suggestedRequiredDescriptionOperator ?? retainedDescription?.operator;

  useEffect(() => {
    const value = draftConditionValue.trim();
    if (!modalOpen || !draftCompanyId || !value || draftAmountInvalid) {
      setConditionPreview(null);
      return;
    }
    let cancelled = false;
    setConditionPreview(null);
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/bank-rules/preview?companyId=${draftCompanyId}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conditionType: draftConditionType,
            conditionValue: value,
            conditions: buildFormConditions(
              { conditionType: draftConditionType, conditionValue: value },
              editingRule,
              suggestedBankAccountId,
              suggestedRequiredDescription,
              suggestedRequiredDescriptionOperator,
            ),
            transactionDirection: draftDirection,
          }),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (!cancelled && data && typeof data.matchCount === 'number') {
          setConditionPreview(data as RuleDraftPreview);
        }
      } catch {
        // A preview that cannot be answered leaves the plain-language sentence.
      }
    }, DRAFT_PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    modalOpen,
    draftCompanyId,
    draftConditionType,
    draftConditionValue,
    draftDirection,
    draftAmountInvalid,
    editingRule,
    suggestedBankAccountId,
    suggestedRequiredDescription,
    suggestedRequiredDescriptionOperator,
  ]);

  // Save rule — activation guard (Fase 3): saving a rule that would become
  // active first shows an explicit confirmation. "Cancelar" writes nothing;
  // "Activar" only flips the draft to active (future movements) and never
  // applies it to history.
  const handleSave = async () => {
    if (!activeCompany?.id || !hasDestinationAccount || !form.name.trim() || (ruleSuggestion && !form.conditionValue.trim())) return;
    if (ruleSuggestion && ruleSuggestion.companyId !== activeCompany.id) return;
    const preview = conditionPreview;
    // Active rule whose preview already counted matches: always pause and show
    // that count before writing. A preview that answered zero matches needs no
    // confirmation step; without a preview, keep the existing Fase 3 guard.
    const matchesMovements = form.isActive && preview !== null && preview.matchCount > 0;
    const zeroMatches = preview !== null && preview.matchCount === 0;
    const needsActivationGuard = !editingRule?.isActive && form.isActive;
    if ((ruleSuggestion && form.isActive) || matchesMovements || (!zeroMatches && needsActivationGuard)) {
      setActivateConfirmOpen(true);
      return;
    }
    await performSave(form);
  };

  const performSave = async (payload: RuleForm) => {
    if (!activeCompany?.id) return;

    setSaving(true);
    try {
      const url = editingRule ? `/api/bank-rules/${editingRule.id}` : ruleSuggestion
        ? `/api/bank-rules?companyId=${encodeURIComponent(ruleSuggestion.companyId)}` : '/api/bank-rules';
      const method = editingRule ? 'PUT' : 'POST';

      const conditions = buildFormConditions(payload, editingRule, suggestedBankAccountId, suggestedRequiredDescription, suggestedRequiredDescriptionOperator);

      // Account fields: the server accepts a single glAccountId for a one-way
      // rule and the debit/credit pair for an "any" rule. An edit that leaves
      // the accounts untouched sends none of them, so stored accounts are never
      // overwritten by a recomputed value.
      const savedAccounts = effectiveAccountIds(payload);
      const accountFields: Record<string, string | null> = {};
      if (!editingRule || accountsTouched) {
        if (payload.transactionDirection === 'any') {
          accountFields.debitGlAccountId = savedAccounts.debit;
          accountFields.creditGlAccountId = savedAccounts.credit;
        } else if (payload.transactionDirection === 'debit') {
          accountFields.glAccountId = savedAccounts.debit;
          if (editingRule) {
            accountFields.debitGlAccountId = savedAccounts.debit;
            accountFields.creditGlAccountId = null;
          }
        } else {
          accountFields.glAccountId = savedAccounts.credit;
          if (editingRule) {
            accountFields.debitGlAccountId = null;
            accountFields.creditGlAccountId = savedAccounts.credit;
          }
        }
      }

      const body = {
        companyId: activeCompany.id,
        name: payload.name,
        conditionType: payload.conditionType,
        conditionValue: payload.conditionValue,
        transactionDirection: payload.transactionDirection,
        priority: payload.priority,
        isActive: ruleSuggestion ? false : payload.isActive,
        conditions,
        ...accountFields,
      };

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        if (ruleSuggestion && payload.isActive) {
          // Scoped rules must be created inactive. This separate, explicit
          // activation never applies the rule to existing movements.
          const saved = await res.json().catch(() => null);
          const id = saved?.data?.id;
          if (typeof id !== 'string' || !(await performToggleActive({ id, conditions }, true, false))) {
            toast.error(t('bankRules.errors.savedInactiveActivationFailed'));
          }
        }
        if (ruleSuggestion) notifySuggestionSaved?.();
        setModalOpen(false);
        fetchRules();
      } else {
        const errData = await res.json().catch(() => ({}));
        toast.error(errData.error || (editingRule ? t('bankRules.errors.updateFailed') : t('bankRules.errors.createFailed')));
      }
    } catch {
      toast.error(editingRule ? t('bankRules.errors.updateFailed') : t('bankRules.errors.createFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmActivate = async () => {
    setActivating(true);
    try {
      if (pendingToggleRule) {
        if (!(await performToggleActive(pendingToggleRule, true))) return;
        setPendingToggleRule(null);
      } else {
        await performSave({ ...form, isActive: true });
      }
      setActivateConfirmOpen(false);
    } finally {
      setActivating(false);
    }
  };

  const handleCancelActivate = () => {
    setPendingToggleRule(null);
    setActivateConfirmOpen(false);
  };

  // Account shown in the activation confirmation (plain language).
  const confirmAccount =
    editingRule?.glAccount ?? accounts.find((a) => a.id === (form.glAccountId ??
      (form.transactionDirection === 'credit' ? form.creditGlAccountId : form.debitGlAccountId))) ?? null;

  // What the activation confirmation is about: the draft in the modal, or the
  // inactive rule the list switch asked to turn on.
  const activationSubject = pendingToggleRule
    ? {
        name: pendingToggleRule.name,
        condition: getConditionDisplay(pendingToggleRule, t),
        account: pendingToggleRule.glAccount ?? null,
        matchCount: null,
      }
    : {
        name: form.name,
        condition: getConditionPreview(form, t),
        account: confirmAccount,
        matchCount: conditionPreview !== null ? conditionPreview.matchCount : null,
      };

  // Toggle active. Deactivating needs no confirmation; activating goes through
  // explicit confirmation. Account-scoped drafts have their own activation endpoint.
  const performToggleActive = async (rule: { id: string; conditions?: BankRule['conditions'] }, isActive: boolean, report = true): Promise<boolean> => {
    if (!activeCompany?.id) return false;
    try {
      const scopedActivation = isActive && hasBankAccountScope(rule.conditions);
      const base = `/api/bank-rules/${encodeURIComponent(rule.id)}`;
      const url = scopedActivation
        ? `${base}/activate?companyId=${encodeURIComponent(activeCompany.id)}`
        : report ? base : `${base}?companyId=${encodeURIComponent(activeCompany.id)}`;
      const res = await fetch(url, {
        method: scopedActivation ? 'POST' : 'PUT',
        headers: { 'Content-Type': 'application/json' },
        ...(scopedActivation ? {} : { body: JSON.stringify({ isActive, companyId: activeCompany.id }) }),
      });
      if (!res.ok) {
        const detail = scopedActivation && res.status >= 400 && res.status < 500
          ? await res.json().catch(() => null) : null;
        if (report) {
          toast.error(typeof detail?.error === 'string' ? detail.error : t('bankRules.errors.toggleFailed'));
          void fetchRules();
        }
        return false;
      }
      if (report) void fetchRules();
      return true;
    } catch {
      if (report) toast.error(t('bankRules.errors.toggleFailed'));
      return false;
    }
  };

  const openBulkStatus = (target: boolean) => {
    const targets = target ? selectedInactive : selectedActive;
    if (activeCompany?.id && targets.length && !bulkChanging) {
      setBulkStatus({ companyId: activeCompany.id, target, rules: targets });
    }
  };

  const confirmBulkStatus = async () => {
    if (!bulkStatus || bulkStatus.companyId !== activeCompany?.id || bulkChanging) return;
    setBulkChanging(true);
    const failed: string[] = [];
    try {
      for (const rule of bulkStatus.rules) {
        if (!(await performToggleActive(rule, bulkStatus.target, false))) failed.push(rule.name);
      }
      const changed = bulkStatus.rules.length - failed.length;
      if (changed) toast.success(t(bulkStatus.target ? 'bankRules.bulkActivated' : 'bankRules.bulkDeactivated', { count: changed }));
      if (failed.length) toast.error(t('bankRules.bulkStatusFailed', { names: failed.join(', ') }));
      await fetchRules();
    } finally {
      setBulkChanging(false);
      setBulkStatus(null);
    }
  };

  const handleToggleActive = async (rule: BankRule): Promise<boolean> => {
    if (!activeCompany?.id) return false;
    if (rule.isActive) {
      return performToggleActive(rule, false);
    }
    setPendingToggleRule(rule);
    setActivateConfirmOpen(true);
    return false;
  };

  // The operator chose which competing rule stays active: every other rule in
  // the conflict is deactivated through the same update path (and the same
  // confirmation rules) the list switch uses. Nothing is applied and apply-all
  // is never re-run here; the resolved movement only leaves the list once the
  // write succeeded.
  const handleChooseConflictRule = async (conflict: RuleConflict, keptRuleId: string) => {
    setResolvingConflictTxId(conflict.transaction.id);
    try {
      let allDeactivated = true;
      for (const other of conflict.rules.filter((r) => r.id !== keptRuleId)) {
        const rule = rules.find((r) => r.id === other.id);
        const deactivated = rule
          ? await handleToggleActive(rule)
          : await performToggleActive(other, false);
        if (!deactivated) allDeactivated = false;
      }
      if (allDeactivated) {
        setRuleConflicts((prev) =>
          prev.filter((c) => c.transaction.id !== conflict.transaction.id),
        );
      }
    } finally {
      setResolvingConflictTxId(null);
    }
  };

  // Delete
  const handleDelete = async () => {
    if (!deletingRule || !activeCompany?.id) return;
    setDeleting(true);
    try {
      const res = await fetch(`/api/bank-rules/${deletingRule.id}?companyId=${activeCompany.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
      });
      if (res.ok) {
        setDeleteDialogOpen(false);
        setDeletingRule(null);
        fetchRules();
      } else {
        toast.error(t('bankRules.errors.deleteFailed'));
      }
    } catch {
      toast.error(t('bankRules.errors.deleteFailed'));
    } finally {
      setDeleting(false);
    }
  };

  // Apply all rules
  const handleApplyAll = async (confirmed = false) => {
    if (!activeCompany?.id) return;
    setApplyState({ view: 'loading', data: null });
    try {
      const body: Record<string, unknown> = { companyId: activeCompany.id };
      if (confirmed) body.confirmed = true;
      const res = await fetch('/api/bank-rules/apply-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const data = await res.json();
        if (data.status === 'CONFIRMATION_REQUIRED') {
          setApplyState({ view: 'confirm', data });
        } else if (data.status === 'BLOCKED') {
          setApplyState({ view: 'blocked', data });
        } else {
          setApplyState({ view: 'result', data });
          setRuleConflicts(Array.isArray(data.conflicts) ? data.conflicts : []);
          fetchRules();
          setAppliedBatchesRefreshToken((n) => n + 1);
        }
      } else {
        setApplyState({ view: 'idle', data: null });
        toast.error(t('bankRules.errors.applyAllFailed'));
      }
    } catch {
      setApplyState({ view: 'idle', data: null });
      toast.error(t('bankRules.errors.applyAllFailed'));
    }
  };

  const handleConfirmApplyAll = () => handleApplyAll(true);
  const handleCancelApplyAll = () => {
    setApplyDialogOpen(false);
    setApplyState({ view: 'idle', data: null });
  };

  const [resolvingTxId, setResolvingTxId] = useState<string | null>(null);

  const handleResolveAmbiguity = async (transactionId: string, forcedRuleId: string) => {
    if (!activeCompany?.id) return;
    setResolvingTxId(transactionId);
    try {
      const res = await fetch('/api/bank-rules/apply-all', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          companyId: activeCompany.id,
          mode: 'single',
          transactionId,
          forcedRuleId,
        }),
      });
      if (res.ok) {
        toast.success(t('bankRules.ambiguityResolved'));
        setApplyDialogOpen(false);
        setApplyState({ view: 'idle', data: null });
        fetchRules();
        setAppliedBatchesRefreshToken((n) => n + 1);
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.message || t('bankRules.errors.resolveFailed'));
      }
    } catch {
      toast.error(t('bankRules.errors.resolveFailed'));
    } finally {
      setResolvingTxId(null);
    }
  };

  /* ─── Render ─── */
  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">{t('bankRules.title')}</h2>
          <p className="text-sm text-muted-foreground mt-1">{t('bankRules.rulesDescription')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {selectedInactive.length > 0 && (
            <Button type="button" size="sm" variant="outline" disabled={bulkChanging} onClick={() => openBulkStatus(true)} className="border-green-700/50 bg-green-500/10 text-green-800 hover:bg-green-500/20 hover:text-green-900 dark:border-green-400/50 dark:text-green-300 dark:hover:text-green-200">
              {t('bankRules.bulkActivate', { count: selectedInactive.length })}
            </Button>
          )}
          {selectedActive.length > 0 && (
            <Button type="button" size="sm" variant="outline" disabled={bulkChanging} onClick={() => openBulkStatus(false)} className="border-amber-700/50 bg-amber-500/10 text-amber-800 hover:bg-amber-500/20 hover:text-amber-900 dark:border-amber-400/50 dark:text-amber-300 dark:hover:text-amber-200">
              {t('bankRules.bulkDeactivate', { count: selectedActive.length })}
            </Button>
          )}
          {selectedIds.length > 0 && (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => setBulkDeleteDialogOpen(true)}
              className="gap-2"
            >
              <Trash2 className="size-4" />
              {t('bankRules.deleteSelected')} ({selectedIds.length})
            </Button>
          )}
          {selectedIds.length === 0 && (
            <Button
              type="button"
              size="sm"
              data-testid="analyze-statement-btn"
              disabled={!activeCompany}
              onClick={() => setAnalysisOpen(true)}
              className="gap-2 bg-orange-400 text-neutral-950 hover:bg-orange-300 dark:bg-orange-400 dark:hover:bg-orange-300"
            >
              <Sparkles className="size-4" aria-hidden="true" />
              {t('bankRules.analyzeStatement')}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            disabled={!activeCompany}
            onClick={() => {
              setApplyState({ view: 'idle', data: null });
              setApplyDialogOpen(true);
            }}
            className="gap-2"
          >
            <Play className="size-4" />
            {t('bankRules.applyAll')}
          </Button>
          <Button size="sm" onClick={handleCreate} className="gap-2">
            <Plus className="size-4" />
            {t('bankRules.newRule')}
          </Button>
        </div>
      </div>

      {analysisOpen && activeCompany ? (
        <BankStatementAnalysisPanel key={activeCompany.id} companyId={activeCompany.id} accounts={accounts} onClose={() => setAnalysisOpen(false)} onSuggestRule={handleSuggestedRule} />
      ) : (<>
      {/* Conflicts from the last apply-all run: the operator decides which rule
          stays active. It sits beside the rules table, never over it. */}
      <RuleConflictsPanel
        conflicts={ruleConflicts}
        onChooseRule={(conflict, keptRuleId) => {
          void handleChooseConflictRule(conflict, keptRuleId);
        }}
        resolvingTransactionId={resolvingConflictTxId}
      />

      {/* Rules Table */}
      <Card>
        <CardContent className="p-0">
          {loading ? (
            <div className="p-6 space-y-3">
              {[1, 2, 3].map((i) => (
                <Skeleton key={i} className="h-12 w-full rounded-md" />
              ))}
            </div>
          ) : rules.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <div className="flex size-14 items-center justify-center rounded-2xl bg-muted mb-4">
                <Zap className="size-7 text-muted-foreground" />
              </div>
              <p className="text-sm text-muted-foreground">{t('bankRules.noRules')}</p>
              <Button size="sm" onClick={handleCreate} className="mt-4 gap-2">
                <Plus className="size-4" />
                {t('bankRules.newRule')}
              </Button>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <Table className="min-w-max">
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10 pr-0">
                      <Checkbox
                        className="data-[state=unchecked]:border-muted-foreground/70"
                        checked={isAllSelected ? true : isSomeSelected ? 'indeterminate' : false}
                        onCheckedChange={handleSelectAll}
                        aria-label={t('bankRules.selectAllAria')}
                      />
                    </TableHead>
                    <TableHead className="min-w-[320px] whitespace-normal">
                      {t('bankRules.ruleName')}
                    </TableHead>
                    <TableHead className="min-w-[280px] whitespace-normal">
                      {t('bankRules.condition')}
                    </TableHead>
                    <TableHead className="min-w-[280px] whitespace-normal">
                      {t('bankRules.assignToAccount')}
                    </TableHead>
                    <TableHead className="whitespace-nowrap min-w-[130px]">
                      {t('common.status')}
                    </TableHead>
                    <TableHead className="text-center whitespace-nowrap min-w-[130px]">
                      {t('bankRules.autoMatches')}
                    </TableHead>
                    <TableHead className="text-right whitespace-nowrap min-w-[100px]">
                      {t('common.actions')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {sortedRules.map((rule) => (
                    <TableRow
                      key={rule.id}
                      className={`${!rule.isActive ? 'opacity-60' : ''} cursor-pointer`}
                      onDoubleClick={() => handleEdit(rule)}
                    >
                      <TableCell className="pr-0">
                        <Checkbox
                          className="data-[state=unchecked]:border-muted-foreground/70"
                          checked={selectedIds.includes(rule.id)}
                          onCheckedChange={(checked) => handleSelectRule(rule.id, checked)}
                          aria-label={t('bankRules.selectRuleAria').replace('{name}', rule.name)}
                        />
                      </TableCell>
                      <TableCell className="font-medium min-w-[320px] whitespace-normal">
                        {rule.name}
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground min-w-[280px] whitespace-normal">
                        {getConditionDisplay(rule, t)}
                      </TableCell>
                      <TableCell className="min-w-[280px] whitespace-normal">
                        <span className="flex items-center gap-2">
                          {rule.glAccount ? (
                            <>
                              <span className="font-mono text-xs text-primary-text">
                                {rule.glAccount.code}
                              </span>
                              <span className="text-sm">{rule.glAccount.name}</span>
                            </>
                          ) : (
                            <span className="text-xs text-muted-foreground italic">—</span>
                          )}
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-nowrap">
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={rule.isActive}
                            onCheckedChange={() => {
                              void handleToggleActive(rule);
                            }}
                            data-testid={`rule-active-switch-${rule.id}`}
                            aria-label={t('bankRules.toggleActiveAria').replace('{name}', rule.name)}
                          />
                          <span className="text-xs text-muted-foreground">
                            {rule.isActive ? t('common.active') : t('common.inactive')}
                          </span>
                        </div>
                      </TableCell>
                      <TableCell className="text-center">
                        <Badge variant="secondary" className="font-mono">
                          {rule._matchCount}
                        </Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8"
                            onClick={() => handleEdit(rule)}
                          >
                            <Pencil className="size-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-8 text-destructive hover:text-destructive"
                            onClick={() => {
                              setDeletingRule(rule);
                              setDeleteDialogOpen(true);
                            }}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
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

      {/* Applied batches: the place a user who just applied something looks
          for the action that undoes it. */}
      <AppliedBatchesPanel refreshToken={appliedBatchesRefreshToken} />
      </>)}

      {/* Create/Edit Modal */}
      <Dialog open={modalOpen} onOpenChange={setModalOpen}>
        <DialogContent className="grid-cols-[minmax(0,1fr)] p-4 sm:p-6 sm:max-w-[680px] max-h-[90vh] min-w-0 overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editingRule ? t('bankRules.editRule') : t('bankRules.newRule')}
            </DialogTitle>
            <DialogDescription>
              {ruleSuggestion ? t('bankRules.statementAnalysis.editSuggestedRule') : editingRule ? t('bankRules.editRuleDesc') : t('bankRules.newRuleDesc')}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-2">
            {ruleSuggestion && <div className="rounded-md border bg-muted/50 px-3 py-2 text-sm">
              <strong>{ruleSuggestion.bankAccount}</strong>
              {' · '}{t('bankRules.statementAnalysis.ruleSourceExamples', { count: ruleSuggestion.exampleCount })}
              {ruleSuggestion.role && <p className="text-muted-foreground">{t('bankRules.statementAnalysis.relationshipConfirmed')} {ruleSuggestion.role}</p>}
            </div>}
            {/* Name */}
            <div className="space-y-2">
              <Label htmlFor="rule-name">{t('bankRules.ruleName')}</Label>
              <Input
                id="rule-name"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                placeholder={t('bankRules.ruleNamePlaceholder')}
              />
            </div>

            {/* Condition Type + Value */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>{t('bankRules.conditionType')}</Label>
                <Select
                  value={form.conditionType}
                  onValueChange={(v) => setForm((f) => ({ ...f, conditionType: v }))}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {conditionTypes.map((ct) => (
                      <SelectItem key={ct} value={ct}>
                        {conditionTypeLabel(ct, t)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label>{t('bankRules.conditionValue')}</Label>
                <Input
                  value={form.conditionValue}
                  onChange={(e) => setForm((f) => ({ ...f, conditionValue: e.target.value }))}
                  placeholder={isAmountConditionType(form.conditionType) ? '1000' : 'WALMART'}
                />
              </div>
            </div>

            {additionalDescription && (
              <p className="text-sm [overflow-wrap:anywhere]">
                {t(additionalDescriptionOperator === 'ends_with' ? 'bankRules.statementAnalysis.ruleAlsoEndsWith' : 'bankRules.statementAnalysis.ruleAlsoContains')}{' '}
                <strong>{additionalDescription}</strong>
              </p>
            )}

            {amountValueInvalid && form.conditionValue.trim() !== '' && (
              <p role="alert" className="text-xs text-destructive">
                {t('bankRules.errors.amountValueMustBeNumber')}
              </p>
            )}

            {/* Direction */}
            <div className="space-y-2">
              <Label>{t('bankRules.direction')}</Label>
              <Select
                value={form.transactionDirection}
                onValueChange={(v) => setForm((f) => ({ ...f, transactionDirection: v }))}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {directions.map((d) => (
                    <SelectItem key={d} value={d}>
                      {t(
                        `bankRules.${
                          d === 'any' ? 'anyDirection' : d === 'debit' ? 'debit' : 'credit'
                        }`,
                      )}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* Destination accounts: only what the chosen direction needs. */}
            {form.transactionDirection === 'any' ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label>{t('bankRules.debitAccount')}</Label>
                  <AccountSelector
                    accounts={accounts}
                    value={effectiveAccounts.debit}
                    onChange={(id) => updateAccount('debit', id)}
                    placeholder={t('bankRules.debitAccount')}
                  />
                </div>
                <div className="space-y-2">
                  <Label>{t('bankRules.creditAccount')}</Label>
                  <AccountSelector
                    accounts={accounts}
                    value={effectiveAccounts.credit}
                    onChange={(id) => updateAccount('credit', id)}
                    placeholder={t('bankRules.creditAccount')}
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                <Label>
                  {t(
                    form.transactionDirection === 'debit'
                      ? 'bankRules.debitAccount'
                      : 'bankRules.creditAccount',
                  )}
                </Label>
                <AccountSelector
                  accounts={accounts}
                  showFullName={Boolean(ruleSuggestion)}
                  value={
                    form.transactionDirection === 'debit'
                      ? effectiveAccounts.debit
                      : effectiveAccounts.credit
                  }
                  onChange={(id) =>
                    updateAccount(form.transactionDirection === 'debit' ? 'debit' : 'credit', id)
                  }
                  placeholder={t(
                    form.transactionDirection === 'debit'
                      ? 'bankRules.debitAccount'
                      : 'bankRules.creditAccount',
                  )}
                />
              </div>
            )}
            {accountDirectionIssue && (
              <p role="alert" className="text-xs text-destructive">
                {accountDirectionIssue}
              </p>
            )}

            {/* Priority */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-2">
                <Label>{t('bankRules.priority')} (0-20)</Label>
                <Input
                  type="number"
                  min={0}
                  max={20}
                  value={form.priority}
                  onChange={(e) => {
                    const v = parseInt(e.target.value, 10);
                    if (!isNaN(v) && v >= 0 && v <= 20) {
                      setForm((f) => ({ ...f, priority: v }));
                    }
                  }}
                />
              </div>
              <div className="space-y-2">
                <Label>{t('common.status')}</Label>
                <div className="flex items-center gap-2 h-9">
                  <Switch
                    checked={form.isActive}
                    onCheckedChange={(v) => setForm((f) => ({ ...f, isActive: v }))}
                  />
                  <span className="text-sm text-muted-foreground">
                    {form.isActive ? t('common.active') : t('common.inactive')}
                  </span>
                </div>
              </div>
            </div>

            {/* Condition Preview — the real answer for this draft: the count is
                the primary content, the sentence stays as plain-language detail. */}
            <Card className="bg-muted/50 border-dashed">
              <CardContent className="p-3 space-y-2">
                <p className="text-xs text-muted-foreground">
                  {t('bankRules.conditionPreview')}
                </p>
                {conditionPreview && (
                  <div className="space-y-1.5" data-testid="rule-draft-preview">
                    <p
                      data-testid="rule-draft-preview-count"
                      className={cn(
                        'text-sm font-semibold',
                        conditionPreview.matchCount === 0 && 'text-muted-foreground',
                      )}
                    >
                      {conditionPreview.matchCount === 0
                        ? t('bankRules.previewNone')
                        : t('bankRules.previewMatches', { count: conditionPreview.matchCount })}
                    </p>
                    <p
                      data-testid="rule-draft-preview-window"
                      className="text-xs text-muted-foreground"
                    >
                      {conditionPreview.window.movements === 0
                        ? t('bankRules.previewWindowEmpty')
                        : t('bankRules.previewWindow', {
                            count: conditionPreview.window.movements,
                            from: conditionPreview.window.from?.slice(0, 10) ?? '',
                            to: conditionPreview.window.to?.slice(0, 10) ?? '',
                          })}
                    </p>
                    {conditionPreview.sample.length > 0 && (
                      <ul className="space-y-0.5 border-t border-border/60 pt-1.5">
                        {conditionPreview.sample.map((movement) => (
                          <li
                            key={movement.id}
                            className="flex items-center justify-between gap-2 text-xs text-muted-foreground"
                          >
                            <span className="min-w-0 whitespace-normal [overflow-wrap:anywhere]">{movement.description}</span>
                            <span className="font-mono shrink-0">{movement.amount}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{getConditionPreview(form, t)}</p>
              </CardContent>
            </Card>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setModalOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button
              onClick={handleSave}
              disabled={
                saving ||
                !form.name.trim() ||
                (Boolean(ruleSuggestion) && !form.conditionValue.trim()) ||
                !hasDestinationAccount ||
                amountValueInvalid ||
                Boolean(accountDirectionIssue)
              }
              className="gap-2"
            >
              {saving && <Loader2 className="size-4 animate-spin" />}
              {t('common.save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Confirmation */}
      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('bankRules.confirmDelete')}</AlertDialogTitle>
            <AlertDialogDescription>
              {deletingRule && (
                <>
                  {t('bankRules.deleteWarning')} &quot;{deletingRule.name}&quot;.
                  {t('bankRules.deleteWarning2')}
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDelete}
              disabled={deleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {deleting && <Loader2 className="size-4 animate-spin mr-2" />}
              {t('common.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={bulkStatus !== null} onOpenChange={open => { if (!open && !bulkChanging) setBulkStatus(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{bulkStatus && t(bulkStatus.target ? 'bankRules.bulkActivate' : 'bankRules.bulkDeactivate', { count: bulkStatus.rules.length })}</AlertDialogTitle>
            <AlertDialogDescription>{t('bankRules.bulkStatusConfirm')}</AlertDialogDescription>
          </AlertDialogHeader>
          {bulkStatus && (
            <ul className="max-h-36 list-disc space-y-1 overflow-y-auto pl-5 text-sm">
              {bulkStatus.rules.map(rule => <li key={rule.id}>{rule.name}</li>)}
            </ul>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={bulkChanging}>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction disabled={bulkChanging || bulkStatus?.companyId !== activeCompany?.id}
              onClick={(event: MouseEvent<HTMLButtonElement>) => { event.preventDefault(); void confirmBulkStatus(); }}>
              {bulkChanging && <Loader2 className="mr-2 size-4 animate-spin" />}
              {t('common.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Bulk Delete Confirmation */}
      <AlertDialog open={bulkDeleteDialogOpen} onOpenChange={setBulkDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('bankRules.confirmBulkDelete')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('bankRules.bulkDeleteWarning').replace('{count}', String(selectedIds.length))}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleBulkDelete}
              disabled={bulkDeleting}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {bulkDeleting && <Loader2 className="size-4 animate-spin mr-2" />}
              {t('common.delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Apply All Confirmation */}
      <Dialog
        open={applyDialogOpen}
        onOpenChange={(open) => {
          if (!open) setApplyState({ view: 'idle', data: null });
          setApplyDialogOpen(open);
        }}
      >
        <DialogContent className="sm:max-w-[500px]">
          {/* ── loading ── */}
          {applyState.view === 'loading' && (
            <div className="flex flex-col items-center justify-center py-8 gap-3">
              <Loader2 className="size-8 animate-spin text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t('bankRules.applying')}</p>
            </div>
          )}

          {/* ── confirm (CONFIRMATION_REQUIRED) ── */}
          {applyState.data?.status === 'CONFIRMATION_REQUIRED' && (
            <>
              <DialogHeader>
                <DialogTitle>{t('bankRules.confirmationRequired')}</DialogTitle>
                <DialogDescription>
                  {applyAllDescription(
                    applyState.data.decision.reasonCode,
                    applyState.data.decision.readinessStatus,
                  )}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-3 py-2">
                <Card className="bg-warning/15 border-warning/40">
                  <CardContent className="p-4 space-y-2">
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('bankRules.reason')}</span>
                      <span className="font-medium">
                        {applyAllReasonLabel(applyState.data.decision.reasonCode)}
                      </span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('bankRules.readiness')}</span>
                      <span className="font-medium">
                        {applyAllReadinessLabel(applyState.data.decision.readinessStatus)}
                      </span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('bankRules.transactionsToProcess')}</span>
                      <span className="font-medium">{applyState.data.context.transactionCount}</span>
                    </div>
                    <div className="flex justify-between text-sm">
                      <span className="text-muted-foreground">{t('bankRules.matchedRules')}</span>
                      <span className="font-medium">{applyState.data.context.matchedRuleCount}</span>
                    </div>
                  </CardContent>
                </Card>
                {/* S6: conflicts visible BEFORE applying */}
                {applyState.data.ambiguousTransactions && applyState.data.ambiguousTransactions.length > 0 && (
                  <div className="space-y-2">
                    <p className="text-sm font-medium text-warning">
                      {t('bankRules.ambiguousTxTitle')}
                    </p>
                    <div className="divide-y rounded-lg border border-warning/40">
                      {applyState.data.ambiguousTransactions.map((ambTx) => (
                        <div key={ambTx.transactionId} className="px-3 py-2 text-sm">
                          <p className="font-mono text-xs text-muted-foreground mb-2">
                            {t('bankRules.transaction')} #{ambTx.transactionId.slice(-6)}
                          </p>
                          {ambTx.candidates.map((cand) => (
                            <div key={cand.ruleId} className="flex items-center gap-2 py-1">
                              <span className="font-medium truncate">{cand.ruleName}</span>
                              <span className="text-xs text-muted-foreground">
                                {cand.confidenceLabel === 'high'
                                  ? t('bankRules.confidenceHigh')
                                  : cand.confidenceLabel === 'medium'
                                    ? t('bankRules.confidenceMedium')
                                    : t('bankRules.confidenceLow')}
                              </span>
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
              <DialogFooter>
                <Button variant="outline" onClick={handleCancelApplyAll}>
                  {t('common.cancel')}
                </Button>
                <Button onClick={handleConfirmApplyAll} className="gap-2">
                  <Zap className="size-4" />
                  {t('common.confirm')}
                </Button>
              </DialogFooter>
            </>
          )}

          {/* ── result (EXECUTED) ── */}
          {applyState.data?.status === 'EXECUTED' && (
            <div className="space-y-4">
              <DialogHeader>
                <DialogTitle>{t('bankRules.applyAllTitle')}</DialogTitle>
                <DialogDescription>{t('bankRules.applyAllDesc')}</DialogDescription>
              </DialogHeader>
              {applyState.data.policyWarning && (
                <Card className="bg-warning/15 border-warning/40">
                  <CardContent className="p-3 text-sm flex items-start gap-2">
                    <span className="text-warning">
                      {applyState.data.policyWarning.reasonCode}
                    </span>
                    <span className="text-warning">
                      {'—'} {t('bankRules.policyWarningSuffix')}
                    </span>
                  </CardContent>
                </Card>
              )}
              {applyState.data.matched === 0 ? (
                <Card className="bg-muted/50 border">
                  <CardContent className="p-4 text-center text-sm text-muted-foreground">
                    {rules.length === 0
                      ? t('bankRules.noRules')
                      : applyState.data.total === 0
                        ? t('bankRules.applyNoneNothingPending')
                        : t('bankRules.applyNoneNoMatch')}
                  </CardContent>
                </Card>
              ) : (
                <Card className="bg-success/15 border-success/40">
                  <CardContent className="p-4 text-center">
                    <p className="text-2xl font-bold text-success-text">
                      {applyState.data.matched}
                    </p>
                    <p className="text-sm text-success-text mt-1">
                      {t('bankRules.transactionsCategorized')}
                    </p>
                  </CardContent>
                </Card>
              )}
              {applyState.data.rulesApplied.length > 0 && (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-muted-foreground">
                    {t('bankRules.rulesApplied')}
                  </p>
                  <div className="divide-y rounded-lg border">
                    {applyState.data.rulesApplied.map((r) => {
                      const dist = r.confidenceDistribution;
                      const total = dist.high + dist.medium + dist.low;
                      return (
                        <div key={r.ruleId} className="flex items-center justify-between px-3 py-2 text-sm">
                          <span className="truncate font-medium max-w-[200px]">{r.ruleName}</span>
                          <span className="text-muted-foreground ml-2">{r.count} tx</span>
                          <div className="flex items-center gap-2 ml-auto">
                            {dist.high > 0 && (
                              <span className="inline-flex items-center rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success-text">
                                {t('bankRules.confidenceHigh')} {dist.high}
                              </span>
                            )}
                            {dist.medium > 0 && (
                              <span className="inline-flex items-center rounded-full bg-warning/15 px-2 py-0.5 text-xs font-medium text-warning">
                                {t('bankRules.confidenceMedium')} {dist.medium}
                              </span>
                            )}
                            {dist.low > 0 && (
                              <span className="inline-flex items-center rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300">
                                {t('bankRules.confidenceLow')} {dist.low}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
              {/* ── ambiguous transactions ── */}
              {applyState.data.ambiguousTransactions && applyState.data.ambiguousTransactions.length > 0 && (
                <div className="space-y-2">
                  <p className="text-sm font-medium text-warning">
                    {t('bankRules.ambiguousTxTitle')}
                  </p>
                  <div className="divide-y rounded-lg border border-warning/40">
                    {applyState.data.ambiguousTransactions.map((ambTx) => (
                      <div key={ambTx.transactionId} className="px-3 py-2 text-sm">
                        <p className="font-mono text-xs text-muted-foreground mb-2">
                          {t('bankRules.transaction')} #{ambTx.transactionId.slice(-6)}
                        </p>
                        {ambTx.candidates.map((cand) => (
                          <div key={cand.ruleId} className="flex items-start justify-between py-1 border-b last:border-0 border-dashed border-border">
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-medium truncate">{cand.ruleName}</span>
                                <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${
                                  cand.confidenceLabel === 'high'
                                    ? 'bg-success/15 text-success-text'
                                    : cand.confidenceLabel === 'medium'
                                      ? 'bg-warning/15 text-warning'
                                      : 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
                                }`}>
                                  {cand.confidenceLabel === 'high'
                                    ? t('bankRules.confidenceHigh')
                                    : cand.confidenceLabel === 'medium'
                                      ? t('bankRules.confidenceMedium')
                                      : t('bankRules.confidenceLow')}
                                </span>
                              </div>
                              {cand.evaluatedConditions.length > 0 && (
                                <div className="mt-1 space-y-0.5">
                                  {cand.evaluatedConditions.map((ec, i) => (
                                    <p key={i} className="text-xs text-muted-foreground pl-2">
                                      ✓ {ec.detail || ec.type}
                                    </p>
                                  ))}
                                </div>
                              )}
                            </div>
                            <Button
                              size="sm"
                              variant="outline"
                              className="ml-2 shrink-0"
                              disabled={resolvingTxId === ambTx.transactionId}
                              onClick={() => handleResolveAmbiguity(ambTx.transactionId, cand.ruleId)}
                            >
                              {resolvingTxId === ambTx.transactionId
                                ? <Loader2 className="size-3 animate-spin" />
                                : t('bankRules.applySelectedRule')}
                            </Button>
                          </div>
                        ))}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {applyState.data.warning && (
                <p className="text-sm text-muted-foreground">{applyState.data.warning}</p>
              )}
              <DialogFooter>
                <Button onClick={handleCancelApplyAll}>
                  {applyState.data.matched === 0 ? t('common.close') : t('common.confirm')}
                </Button>
              </DialogFooter>
            </div>
          )}

          {/* ── blocked ── */}
          {applyState.data?.status === 'BLOCKED' && (
            <>
              <DialogHeader>
                <DialogTitle>{t('bankRules.applyAllBlocked')}</DialogTitle>
                <DialogDescription>{t('bankRules.applyAllBlockedDesc')}</DialogDescription>
              </DialogHeader>
              <Card className="bg-red-50 border-red-200 dark:bg-red-900/20 dark:border-red-800">
                <CardContent className="p-4 space-y-2">
                  <div className="flex justify-between text-sm">
                    <span className="text-muted-foreground">{t('bankRules.reason')}</span>
                    <span className="font-medium text-red-700 dark:text-red-300">
                      {applyState.data.reasonCode}
                    </span>
                  </div>
                  <p className="text-sm text-red-600 dark:text-red-400">
                    {applyState.data.summary}
                  </p>
                </CardContent>
              </Card>
              <DialogFooter>
                <Button onClick={handleCancelApplyAll}>{t('common.close')}</Button>
              </DialogFooter>
            </>
          )}

          {/* ── idle (initial) ── */}
          {applyState.view === 'idle' && (
            <>
              <DialogHeader>
                <DialogTitle>{t('bankRules.applyAllTitle')}</DialogTitle>
                <DialogDescription>{t('bankRules.applyAllDesc')}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setApplyDialogOpen(false)}>
                  {t('common.cancel')}
                </Button>
                <Button onClick={() => handleApplyAll()} className="gap-2">
                  <Zap className="size-4" />
                  {t('bankRules.applyAll')}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* Fase 3: explicit activation confirmation. Activation affects future
          movements only; applying the rule to history stays a separate action. */}
      <AlertDialog
        open={activateConfirmOpen}
        onOpenChange={(open) => {
          if (!open) setActivateConfirmOpen(false);
        }}
      >
        <AlertDialogContent data-testid="activate-rule-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('accounts.activate')}</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="font-medium text-foreground">{activationSubject.name}</span>
              <span>
                {' — '}
                {activationSubject.condition}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2 text-sm">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">{t('bankRules.assignToAccount')}:</span>
              {activationSubject.account ? (
                <>
                  <span className="font-mono text-xs text-primary-text">
                    {activationSubject.account.code}
                  </span>
                  <span>{activationSubject.account.name}</span>
                </>
              ) : (
                <span className="text-xs text-muted-foreground italic">—</span>
              )}
            </div>
            {activationSubject.matchCount !== null && activationSubject.matchCount > 0 && (
              <p
                data-testid="activate-rule-confirm-matches"
                className="text-sm font-medium"
              >
                {t('bankRules.activateConfirmMatches')}{' '}
                <span data-testid="activate-rule-confirm-matches-count">
                  {activationSubject.matchCount}
                </span>
              </p>
            )}
            <p className="text-xs text-muted-foreground">{t('learning.ruleConsequence')}</p>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={handleCancelActivate}>{t('common.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmActivate}
              disabled={activating || saving}
              className="gap-2"
            >
              {activating && <Loader2 className="size-4 animate-spin" />}
              {t('accounts.activate')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
