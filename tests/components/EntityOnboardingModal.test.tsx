// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup, act, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EntityOnboardingModal } from '@/components/learning/EntityOnboardingModal';
import { ConversationalRuleBuilder } from '@/components/learning/ConversationalRuleBuilder';
import es from '@/i18n/locales/es';
import en from '@/i18n/locales/en';
import { useAuthStore } from '@/store/auth-store';

afterEach(() => cleanup());

// ─── Mock shadcn Select with native <select> for jsdom ────────────
vi.mock('@/components/ui/select', () => ({
  Select: ({ value, onValueChange, disabled, children }: any) => {
    let testId = 'mock-select';
    const options: { value: string; label: string }[] = [];
    React.Children.forEach(children, (child: any) => {
      if (!React.isValidElement(child)) return;
      if (child.props?.['data-testid']) {
        testId = child.props['data-testid'];
      }
      if (child.props?.children) {
        React.Children.forEach(child.props.children, (sub: any) => {
          if (!React.isValidElement(sub)) return;
          if (sub.props?.['data-testid']) {
            testId = sub.props['data-testid'];
          }
          if (sub.props?.value !== undefined) {
            options.push({ value: sub.props.value, label: String(sub.props.children ?? sub.props.value) });
          }
        });
      }
    });
    return (
      <select
        data-testid={testId}
        value={value ?? ''}
        onChange={(e) => onValueChange?.(e.target.value)}
        disabled={disabled}
      >
        <option value="">Select...</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>{o.label}</option>
        ))}
      </select>
    );
  },
  SelectTrigger: ({ className, children, ...props }: any) => (
    <div data-testid="mock-select-trigger" {...props}>{children}</div>
  ),
  SelectValue: ({ placeholder }: any) => (
    <span data-testid="mock-select-value">{placeholder}</span>
  ),
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectItem: ({ value, children }: any) => <>{children}</>,
  SelectGroup: ({ children }: any) => <>{children}</>,
  SelectLabel: () => null,
  SelectSeparator: () => null,
}));

// ─── Mocks ─────────────────────────────────────────────────────────

const tFn = vi.hoisted(() => vi.fn((key: string, params?: Record<string, any>) => {
  const map: Record<string, string> = {
    'learning.onboardingTitle': 'Classify Entities',

    'learning.title': 'Classify Entities',
    'learning.transactions': '{count} transactions',
    'learning.directionCredit': 'Mostly credits',
    'learning.directionDebit': 'Mostly debits',
    'learning.directionMixed': 'Mixed direction',
    'learning.splitTitle': 'This entity has both debits and credits. What do you want to do?',
    'learning.splitCredit': 'Only credits',
    'learning.splitDebit': 'Only debits',
    'learning.splitBoth': 'Both (keep as one)',
    'learning.rolePlaceholder': 'Select role...',
    'learning.selectRole': 'Select role...',
    'learning.describeRelationship': 'Describe the relationship',
    'learning.otroDescription': 'Describe what this entity is...',
    'learning.otroAnalyzing': 'Analyzing...',
    'learning.preClassify': 'Suggest role',
    'learning.newSuggestion': 'Get new suggestion',
    'learning.preClassifyPlural': 'Suggest roles',
    'learning.manualSelection': 'Manual selection',
    'learning.accept': 'Accept',
    'learning.saveClassificationSingular': 'Save classification',
    'learning.saveClassificationPlural': 'Save classifications',
    'learning.close': 'Close',
    'learning.batch.loading': 'Classifying entities...',
    'learning.classifyCount': 'Classify ({count})',
    'learning.saving': 'Saving...',
    'learning.fetchError': 'Error fetching candidates',
    'learning.loadError': 'Error loading data',
    'learning.directionOverride': 'Assign anyway',
    'learning.suggestionBanner.pending': 'Classifying...',
    'learning.suggestionBanner.title': 'Suggestion: {role}',
    'learning.suggestionBanner.confidence': 'Confidence: {percent}%',
    'learning.suggestionBanner.lowConfidence': 'Low confidence: {percent}%',
    'learning.suggestionBanner.accept': 'Assign',
    'learning.suggestionBanner.discard': 'Discard',
    'learning.suggestionBanner.edit': 'Edit role manually',
    'learning.suggestionBanner.error': 'Not available now. Pick manually.',
    'learning.suggestionBanner.retry': 'Retry',
    'learning.suggestionBanner.assigned': 'Role assigned: {role}',
    'learning.suggestionBanner.newRoleTitle': 'New role suggested',
    'learning.suggestionBanner.newRoleDesc': 'Suggested new role: {role}',
    'learning.suggestionBanner.newRoleUse': 'Use this role',
    'learning.suggestionBanner.newRoleCancel': 'Cancel',
    'learning.suggestionBanner.errorNotConfigured': 'AI not configured',
    'learning.suggestionBanner.errorRequestFailed': 'AI request failed',
    'learning.suggestionDismissed': 'Pick manually from dropdown',
    'learning.suggestionLowConfidence': 'Could not determine role, describe more',
    'learning.suggestionReady': '{role} ({account}). {explanation}',
    'learning.suggestionAssign': 'ASIGN',
    'learning.suggestionError': 'Not available now',
    'learning.automationToggle': 'Do you want to automate these transactions?',
    'learning.saveEntity': 'Save entity',
    'learning.saveEntityAndRule': 'Save entity and create rule',
    'learning.conflictError': 'This entity already has a rule for this intent with a different GL account.',
    'learning.noAccounts': 'No GL accounts available',
    'learning.loadingAccounts': 'Loading accounts...',
    'learning.accountsError': 'Failed to load GL accounts.',
    'learning.intentRequired': 'Intent is required when creating a rule.',
    'learning.glAccountRequired': 'GL Account is required when creating a rule.',
    'learning.intentSelectorPlaceholder': 'What does this movement represent?',
    'learning.glAccount': 'GL Account',
    'learning.rentReceipt': 'Rent received',
    'learning.customRoleLabel': 'Nombre del rol personalizado',
    'learning.customRoleOption': 'Personalizado...',
    'learning.customRolePlaceholder': 'Ej: FIDEICOMISO, PLATAFORMA, INVERSOR...',
    'learning.accountGuidance.title': 'Suggested account',
    'learning.accountGuidance.useSuggested': 'Use suggested account',
    'learning.accountGuidance.chooseExisting': 'Choose another account',
    'learning.accountGuidance.createChild': 'Create subaccount',
    'learning.accountGuidance.confirmCreate': 'Confirm subaccount creation',
    'learning.accountGuidance.childName': 'Subaccount name',
    'learning.accountGuidance.cancel': 'Cancel creation',
    'learning.accountGuidance.createError': 'Could not create subaccount.',
    'learning.accountGuidance.codeConflict': 'Account code already exists. Choose another name or refresh.',
    'learning.accountGuidance.clarification': 'Please clarify the movement',
    'learning.accountGuidance.clarificationPlaceholder': 'Explain what these payments represent',
    'learning.accountGuidance.caution': 'Review this proposal. Not all movements from one entity represent the same concept.',
    'learning.accountPlaceholder': 'Select an account...',
    'transactionIntent.OPERATING_EXPENSE': 'Operating Expense',
    'transactionIntent.LOAN_PAYMENT': 'Loan Payment',
    'transactionIntent.CREDIT_CARD_PAYMENT': 'Credit Card Payment',
    'transactionIntent.RENT_PAYMENT': 'Rent Payment',
    'transactionIntent.OWNER_CONTRIBUTION': 'Owner Contribution',
    'transactionIntent.CUSTOMER_PAYMENT': 'Customer Payment',
    'transactionIntent.TRANSFER': 'Transfer',
    'transactionIntent.TAX_PAYMENT': 'Tax Payment',
    'transactionIntent.OTHER': 'Other',
    'common.cancel': 'Cancel',
    'settings.aiConfigTab': 'AI Config',
  };
  let realValue: any = en;
  for (const part of key.split('.')) realValue = realValue?.[part];
  let value = map[key] ?? (typeof realValue === 'string' ? realValue : key);
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      value = value.replace(`{${k}}`, String(v));
    }
  }
  return value;
}));
const languageState = vi.hoisted(() => ({ language: 'en' }));
const spanishT = (key: string, params?: Record<string, string | number>) => {
  let value: any = es;
  for (const part of key.split('.')) value = value?.[part];
  return Object.entries(params ?? {}).reduce((text, [name, replacement]) => text.replace(`{${name}}`, String(replacement)), typeof value === 'string' ? value : key);
};
vi.mock('@/store/language-store', () => ({
  useLanguageStore: (selector: (s: any) => any = state => state) => selector({ t: languageState.language === 'es' ? spanishT : tFn, language: languageState.language }),
}));

const mockToast = vi.hoisted(() => ({
  info: vi.fn(),
  error: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  custom: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: mockToast }));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// ─── Test data ──────────────────────────────────────────────────────

const mixedCandidate = {
  id: 'can_1',
  resolvedEntityId: 'confirmed-mixed', identityStatus: 'KNOWN',
  canonicalName: 'MIXED ENTITY',
  occurrences: 10,
  directionProfile: { creditPct: 0.45, debitPct: 0.55 },
  sampleDescriptions: ['Payment received', 'Invoice paid'],
};

const debitCandidate = {
  id: 'can_2',
  resolvedEntityId: 'confirmed-debit', identityStatus: 'KNOWN',
  canonicalName: 'DEBIT ENTITY',
  occurrences: 5,
  directionProfile: { creditPct: 0.1, debitPct: 0.9 },
  sampleDescriptions: ['Expense payment'],
};

const creditCandidate = {
  id: 'can_3',
  resolvedEntityId: 'confirmed-credit', identityStatus: 'KNOWN',
  canonicalName: 'CREDIT ENTITY',
  occurrences: 3,
  directionProfile: { creditPct: 0.95, debitPct: 0.05 },
  sampleDescriptions: ['Customer payment'],
};

const mockFetch = vi.fn();

function setupFetch(
  candidates: any[] = [mixedCandidate, debitCandidate],
  options?: {
    suggestRoleResponse?: any;
    classifyResponse?: any;
    suggestRoleStatus?: number;
    suggestRoleErrorResponse?: { code?: string; error?: string; diagnostics?: Record<string, unknown> };
    classifyStatus?: number;
    accounts?: any[];
    accountStatus?: number;
  },
) {
  mockFetch.mockImplementation((url: string, req?: RequestInit) => {
    const u = typeof url === 'string' ? url : '';
    if (u.includes('/api/learning/smart-classify') && (!req || req.method === 'GET')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: candidates }),
      });
    }
    if (u.includes('/api/accounts') && req?.method === 'POST') {
      const status = options?.accountStatus ?? 201;
      return Promise.resolve({ ok: status === 201, status, json: async () => ({
        account: { id: 'new-child', ...JSON.parse(String(req.body)) },
      }) });
    }
    if (u.includes('/api/accounts')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ accounts: options?.accounts ?? [{ id: 'gl-1', code: '4010', name: 'Test Account' }] }),
      });
    }
    if (u.includes('/api/learning/suggest-role')) {
      const status = options?.suggestRoleStatus ?? 200;
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () =>
          Promise.resolve(
            status >= 200 && status < 300
              ? options?.suggestRoleResponse ?? {
                  suggestedRole: 'PROVEEDOR',
                  confidence: 0.92,
                  explanation: 'Matches supplier pattern',
                }
              : options?.suggestRoleErrorResponse ?? { error: 'AI service failed' },
          ),
      });
    }
    if (u.includes('/api/learning/classify-entity') && req?.method === 'POST') {
      const status = options?.classifyStatus ?? 200;
      return Promise.resolve({
        ok: status >= 200 && status < 300,
        status,
        json: () =>
          Promise.resolve(
            status >= 200 && status < 300
              ? options?.classifyResponse ?? { success: true, data: { role: 'PROVEEDOR' } }
              : status === 409
                ? { error: 'CONFLICT: Rule already exists with a different GL Account' }
                : { error: 'Classify error' },
          ),
      });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

// ─── Helper ──────────────────────────────────────────────────────────
// Verbose evidence (confirmed memory, provisional interpretation, per-group interpretations)
// lives behind one closed "Ver detalles" disclosure per card; open it where a test inspects it.
async function openReviewDetails() {
  const toggle = await screen.findByTestId('review-details-toggle');
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
  return toggle;
}

async function selectRole(user: ReturnType<typeof userEvent.setup>, entityIdx: number, role: string) {
  const manualBtns = screen.getAllByTestId('manual-select-btn');
  await user.click(manualBtns[entityIdx]);
  await waitFor(() => {
    expect(screen.getAllByTestId('role-select').length).toBeGreaterThan(entityIdx);
  });
  const selects = screen.getAllByTestId('role-select');
  await user.selectOptions(selects[entityIdx], role);
}

// ─── Tests ──────────────────────────────────────────────────────────

describe('EntityOnboardingModal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    languageState.language = 'en';
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('UX-RB-06C', () => {
    function context(id: string) {
      return { entityId: 'entity', entityName: 'Entity', group: { id, direction: 'credit' as const, bankAccountId: 'bank', description: 'rent', concept: null, complete: true, occurrences: 2, amountCents: 20, members: ['RENT', 'renewal'].map((description, i) => ({ transactionId: `${id}-${i}`, description, date: '2026-01-01', amountCents: 10 })) } };
    }
    const draft = (reviewed: ReturnType<typeof context>) => <ConversationalRuleBuilder companyId="demo" reviewed={reviewed} />;
    const preview = () => fireEvent.click(screen.getByRole('button', { name: 'Preview inspected group' }));
    it.each([
      ['contains', 'ACME PAY', [0, 1], [2]],
      ['equals', 'ACME PAY', [0], [1, 2]],
      ['equals', '*', [0, 1, 2], []],
    ] as const)('UX-RB-06E partitions %s %s using official semantics', (operator, value, included, excluded) => {
      const c = context('A');
      const descriptions = ['Acme   Pay', 'Acme Pay invoice', 'Other'];
      c.group.members = descriptions.map((description, i) => ({ ...c.group.members[0], description, transactionId: `A-${i}` }));
      c.group.occurrences = 3; c.group.amountCents = 30;
      const view = render(draft(c));
      fireEvent.change(screen.getByRole('combobox'), { target: { value: operator } });
      fireEvent.change(screen.getByDisplayValue('rent'), { target: { value } });
      preview();
      const rows = (key: string) => Array.from(screen.getByTestId(key).children, item => item.textContent);
      const row = (i: number) => `A-${i} · ${descriptions[i]}`;
      expect(rows('included')).toEqual(included.map(row));
      expect(rows('excluded')).toEqual(excluded.map(row));
      view.rerender(draft(context('B')));
      expect(screen.queryByTestId('included')).toBeNull();
      expect(mockFetch).not.toHaveBeenCalled();
    });
    it.each(['credit', 'debit'] as const)('UX-RB-06G builds only the previewed local %s body', async direction => {
      const { buildReviewedCandidate, previewKey } = await import('@/components/learning/reviewed-rule-candidate');
      const c = { ...context('A'), meaning: 'Rent payment', account: { id: 'gl', code: '100', name: 'Rent' } };
      const sign = direction === 'credit' ? 1 : -1;
      const reviewed = { ...c, group: { ...c.group, direction, amountCents: sign * 20, members: c.group.members.map(m => ({ ...m, amountCents: sign * 10 })) } };
      const condition = { field: 'description', operator: direction === 'credit' ? 'equals' : 'contains', value: ' ReNt ' };
      const key = previewKey('demo', reviewed, condition);
      expect(buildReviewedCandidate('demo', reviewed, condition, key)).toEqual({ ok: true, body: { name: 'Entity · Rent payment', conditions: [condition, { field: 'bankAccountId', operator: 'equals', value: 'bank' }], transactionDirection: direction, [`${direction}GlAccountId`]: 'gl', isActive: false } });
      for (const bad of [{ ...reviewed, entityId: '' }, { ...reviewed, meaning: undefined }, { ...reviewed, account: undefined }, { ...reviewed, group: { ...reviewed.group, bankAccountId: '*' } }, { ...reviewed, group: { ...reviewed.group, members: [reviewed.group.members[0], reviewed.group.members[0]] } }]) {
        expect(buildReviewedCandidate('demo', bad, condition, previewKey('demo', bad, condition)).ok).toBe(false);
      }
      expect(buildReviewedCandidate('other', reviewed, condition, key).ok).toBe(false);
      expect(buildReviewedCandidate('demo', reviewed, { ...condition, value: 'rent' }, key).ok).toBe(false);
      render(<ConversationalRuleBuilder companyId="demo" reviewed={reviewed} />);
      expect(screen.queryByText('Local draft ready: Entity · Rent payment')).toBeNull();
      preview(); expect(screen.getByText('Local draft ready: Entity · Rent payment')).toBeVisible();
      fireEvent.change(screen.getByDisplayValue('rent'), { target: { value: 'changed' } });
      expect(screen.queryByText('Local draft ready: Entity · Rent payment')).toBeNull(); expect(mockFetch).not.toHaveBeenCalled();
    });
    it.each(['receipt', 'http error', 'wrong receipt', 'double click', 'stale response'])('inactive rule closure: %s', async scenario => {
      vi.useRealTimers();
      const reviewed = { ...context('A'), meaning: 'Rent', account: { id: 'gl', code: '100', name: 'Rent account' } };
      const ui = (companyId: string) => <ConversationalRuleBuilder companyId={companyId} reviewed={reviewed} />;
      const view = render(ui('demo'));
      expect(screen.queryByRole('button', { name: 'Create inactive rule' })).toBeNull();
      preview();
      const button = screen.getByRole('button', { name: 'Create inactive rule' });
      let resolve!: (res: Response) => void;
      mockFetch.mockImplementationOnce(() => new Promise<Response>(r => { resolve = r; }));
      fireEvent.click(button); if (scenario === 'double click') fireEvent.click(button);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe('/api/bank-rules?companyId=demo'); expect(init.method).toBe('POST');
      const body = JSON.parse(init.body);
      expect(body).toEqual({ name: 'Entity · Rent', transactionDirection: 'credit', creditGlAccountId: 'gl', isActive: false, conditions: [{ field:'description', operator:'contains', value:'rent' }, { field:'bankAccountId', operator:'equals', value:'bank' }] });
      if (scenario === 'stale response') view.rerender(ui('other'));
      await act(async () => resolve(Response.json({ data: { ...body, companyId:'demo', id:'new', isActive: scenario === 'wrong receipt' } }, { status: scenario === 'http error' ? 403 : 201 })));
      if (scenario === 'stale response') expect(screen.queryByText('Inactive rule saved.')).toBeNull();
      else if (scenario.endsWith('error') || scenario === 'wrong receipt') { expect(button).toBeEnabled(); expect(screen.getByRole('alert')).toBeVisible(); expect(screen.getByDisplayValue('rent')).toBeVisible(); }
      else expect(screen.getByText('Inactive rule saved.')).toBeVisible();
    });
    it('inactive rule closure renders the Spanish confirmation and receipt', async () => {
      vi.useRealTimers(); languageState.language = 'es';
      try {
        const reviewed = { ...context('A'), entityName: 'Inmobiliaria Norte', meaning: 'Alquiler mensual', account: { id: 'gl', code: '100', name: 'Alquileres' } };
        render(<ConversationalRuleBuilder companyId="demo" reviewed={reviewed} />);
        fireEvent.click(screen.getByRole('button', { name: 'Verificar grupo inspeccionado' }));
        expect(screen.getByText('La regla quedará guardada, pero no clasificará movimientos hasta que la actives')).toBeVisible();
        mockFetch.mockImplementationOnce(async (_url, init) => Response.json({ data: { ...JSON.parse(init.body), companyId:'demo', id:'synthetic' } }, {status:201}));
        fireEvent.click(screen.getByRole('button', { name: 'Crear regla inactiva' }));
        expect(await screen.findByText('Regla inactiva guardada.')).toBeVisible();
      } finally { languageState.language = 'en'; }
    });
    it('partitions actual descriptions and invalidates on condition and context changes without requests', () => {
      const a = context('A'), b = context('B'); const view = render(draft(a));
      preview(); expect(screen.getByTestId('included')).toHaveTextContent('A-0 · RENT'); expect(screen.getByTestId('excluded')).toHaveTextContent('A-1 · renewal');
      fireEvent.change(screen.getByDisplayValue('rent'), { target: { value: 'ren' } }); expect(screen.queryByTestId('included')).toBeNull();
      preview(); expect(screen.getByTestId('included').children).toHaveLength(2);
      view.rerender(draft(b)); expect(screen.queryByTestId('included')).toBeNull(); expect(screen.queryByText(/A-0/)).toBeNull();
      preview(); expect(screen.getByTestId('included')).toHaveTextContent('B-0 · RENT'); expect(screen.getByTestId('excluded')).toHaveTextContent('B-1 · renewal');
      view.rerender(draft({ ...b, group: { ...b.group, description: 'changed' } })); expect(screen.queryByTestId('included')).toBeNull(); expect(mockFetch).not.toHaveBeenCalled();
    });
    it('uses only the inspected group when preparing from the modal', async () => {
      vi.useRealTimers(); setupFetch([{ ...mixedCandidate, movementGroups: [context('A').group, context('B').group] }]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      fireEvent.click(await screen.findByTestId('manual-select-btn'));
      fireEvent.click(screen.getByTestId('flip-to-back-btn'));
      fireEvent.click(screen.getAllByTestId('movement-group')[0]);
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));
      // Fase 2: preparing is offered only after the active group's classification is saved
      fireEvent.change(screen.getByTestId('role-select'), { target: { value: 'PROVEEDOR' } });
      fireEvent.click(screen.getByRole('button', { name: /Save entity/ }));
      const prepareBtn = await screen.findByRole('button', { name: 'Prepare rule' });
      mockFetch.mockClear(); fireEvent.click(prepareBtn); preview();
      expect(screen.getByTestId('included').textContent).toBe('A-0 · RENT');
      expect(screen.getByTestId('excluded').textContent).toBe('A-1 · renewal');
      expect(screen.queryByText(/B-[01]/)).toBeNull(); expect(mockFetch).not.toHaveBeenCalled();
    });
    it.each(['incomplete','count','duplicate','missing','description','direction'])('rejects %s evidence', reason => {
      const c = context('A'); const g = c.group;
      if (reason === 'incomplete') g.complete = false; if (reason === 'count') g.occurrences++; if (reason === 'duplicate') g.members[1].transactionId = 'A-0'; if (reason === 'missing') g.members[1].transactionId = ''; if (reason === 'description') g.members[1].description = ''; if (reason === 'direction') g.members[1].amountCents = -10;
      render(draft(c)); expect(screen.getByRole('button', { name: 'Preview inspected group' })).toBeDisabled(); expect(screen.queryByTestId('included')).toBeNull(); expect(mockFetch).not.toHaveBeenCalled();
    });
    it('UX-RB-06E keeps the standalone scan separate from group preview', async () => { vi.useRealTimers(); setupFetch(); render(<ConversationalRuleBuilder companyId="demo" />); await waitFor(() => expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/ai-rules/scan?companyId=demo'))).toBe(true)); expect(screen.queryByText('Preview inspected group')).toBeNull(); });
  });

  describe('UX-RB-06B', () => {
    async function prepare(account = false) {
      vi.useRealTimers();
      const groups = ['first', 'reviewed'].map(id => ({ id, bankAccountId: 'bank', direction: 'credit', description: id, complete: true, occurrences: 2, amountCents: 20, members: [1,2].map(i => ({ transactionId: `${id}-${i}`, date: '2026-01-01', description: id, amountCents: 10 })) }));
      setupFetch([{ ...mixedCandidate, movementGroups: groups }]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      fireEvent.click(await screen.findByTestId(account ? 'manual-select-btn' : 'pre-classify-btn'));
      fireEvent.click(screen.getByTestId('flip-to-back-btn'));
      fireEvent.click(screen.getAllByTestId('movement-group')[1]);
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));
      if (account) {
        fireEvent.change(screen.getByTestId('role-select'), { target: { value: 'PROVEEDOR' } });
        fireEvent.click(screen.getByTestId('create-rule-toggle'));
        fireEvent.change(screen.getByTestId('gl-account-select'), { target: { value: '4010' } });
      } else await screen.findByTestId('accept-suggestion-btn');
      // Fase 2: the active group's decision is saved first; only then is preparing offered
      if (account) {
        fireEvent.change(screen.getByTestId('intent-select'), { target: { value: 'RENT_PAYMENT' } });
        fireEvent.click(screen.getByRole('checkbox', { name: /Confirm meaning for this group/ }));
        fireEvent.click(screen.getByTestId('remember-meaning-btn-can_1'));
      } else {
        fireEvent.change(screen.getByTestId('group-intent-select'), { target: { value: 'RENT_PAYMENT' } });
        fireEvent.change(screen.getByTestId('guidance-account-select'), { target: { value: '4010' } });
        fireEvent.click(screen.getByTestId('accept-suggestion-btn'));
      }
      mockFetch.mockClear();
      fireEvent.click(await screen.findByRole('button', { name: 'Prepare rule' }));
      return screen.getByTestId('reviewed-rule');
    }
    it('preserves the exact reviewed group and both observed IDs', async () => { const draft = await prepare(); expect(draft).toHaveTextContent('reviewed-1'); expect(draft).toHaveTextContent('reviewed-2'); expect(draft).not.toHaveTextContent('first'); });
    it('offers nothing for inspected B until B has its own saved decision (no inheritance from A)', async () => {
      vi.useRealTimers();
      const groups = ['first', 'reviewed'].map(id => ({ id, bankAccountId: 'bank', direction: 'credit', description: id, complete: true, occurrences: 2, amountCents: 20, members: [1,2].map(i => ({ transactionId: `${id}-${i}`, date: '2026-01-01', description: id, amountCents: 10 })) }));
      setupFetch([{ ...mixedCandidate, movementGroups: groups }]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      fireEvent.click(await screen.findByTestId('manual-select-btn'));
      fireEvent.click(screen.getByTestId('flip-to-back-btn'));
      fireEvent.click(screen.getAllByTestId('movement-group')[0]);
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));
      fireEvent.change(screen.getByTestId('role-select'), { target: { value: 'PROVEEDOR' } });
      fireEvent.click(screen.getByTestId('create-rule-toggle'));
      fireEvent.change(screen.getByTestId('intent-select'), { target: { value: 'RENT_PAYMENT' } });
      fireEvent.change(screen.getByTestId('gl-account-select'), { target: { value: '4010' } });
      fireEvent.click(screen.getByRole('checkbox', { name: /Confirm meaning for this group/ }));
      fireEvent.click(screen.getByTestId('remember-meaning-btn-can_1'));
      await screen.findByTestId('prepare-rule-offer');
      // B has no saved decision of its own: no account, no concept and no offer are inherited from A
      fireEvent.click(screen.getByTestId('flip-to-back-btn'));
      fireEvent.click(screen.getAllByTestId('movement-group')[1]);
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));
      expect(screen.getByTestId('gl-account-select')).toHaveValue('');
      expect(screen.getByTestId('intent-select')).toHaveValue('');
      expect(screen.queryByRole('button', { name: 'Prepare rule' })).not.toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([u]) => /classify-entity|bank-rules|apply/.test(String(u)))).toHaveLength(0);
    });
    it('carries an explicitly chosen account', async () => expect(await prepare(true)).toHaveTextContent('4010'));
    it('uses reviewed direction rather than aggregate direction', async () => expect(await prepare()).toHaveTextContent('credit'));
    it('does not scan again', async () => { await prepare(); expect(mockFetch).not.toHaveBeenCalled(); });
    it('uses confirmed identity without another question', async () => expect(await prepare()).toHaveTextContent('MIXED ENTITY'));
    it('keeps provisional meaning pending', async () => expect(await prepare()).toHaveTextContent('Meaning: Pending'));
    it('edits conditions without writes or simulation', async () => { await prepare(); const input = screen.getByDisplayValue('reviewed'); fireEvent.change(input, { target: { value: 'changed' } }); expect(input).toHaveValue('changed'); expect(mockFetch).not.toHaveBeenCalled(); });
    it('standalone still requests its own scan', async () => { vi.useRealTimers(); setupFetch(); render(<ConversationalRuleBuilder companyId="demo" />); await waitFor(() => expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/ai-rules/scan?companyId=demo'))).toBe(true)); });
  });

  describe('UX-RB-05 identity decisions before relationship review', () => {
    it('keeps unresolved identity pending without suggestion or classification writes', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([{ ...debitCandidate, resolvedEntityId: undefined, identityStatus: undefined }]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByRole('button', { name: 'Leave pending' }));
      expect(screen.queryByTestId('manual-select-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('pre-classify-btn')).not.toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0);
    });

    it('confirms identity without relationship writes then offers relationship review under the canonical name', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([{ ...debitCandidate, resolvedEntityId: undefined, identityStatus: undefined }]);
      const previous = mockFetch.getMockImplementation()!;
      mockFetch.mockImplementation((url: string, options?: RequestInit) => String(url).includes('/confirm-identity')
        ? Promise.resolve({ ok: true, json: async () => ({ data: { id: 'canonical-1', canonicalName: 'Confirmed Example', identityStatus: 'KNOWN' } }) })
        : previous(url, options));
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByRole('button', { name: 'New entity' }));
      await user.click(screen.getByRole('button', { name: 'Confirm identity only' }));
      await screen.findByTestId('manual-select-btn');
      expect(screen.getByText('Confirmed Example')).toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(1);
      expect(mockFetch.mock.calls.filter(([url]) => String(url).includes('classify-entity'))).toHaveLength(0);
      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      const suggestionCall = mockFetch.mock.calls.find(([url]) => String(url).includes('suggest-role'))!;
      expect(JSON.parse(suggestionCall[1].body).entityName).toBe('Confirmed Example');
    });
  });

  it('UX-RB-05A: vista inicial, evidencia y decisión sin escrituras', async () => {
    vi.useRealTimers(); languageState.language = 'es';
    setupFetch([{ ...mixedCandidate, canonicalName: 'Entidad de prueba', occurrences: 2,
      movementGroups: [{ id: 'g', direction: 'debit', complete: true, description: 'REF LARGA', bankAccountId: 'b', occurrences: 2, amountCents: -12350,
        members: [-12345,-5].map((amountCents,i) => ({ transactionId: `ref-${i}`, date: `2026-01-0${i+1}`, description: `Original ${i}`, amountCents })) }] }]);
    render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
    const ask = await screen.findByTestId('pre-classify-btn');
    const card = screen.getByTestId('card-front-face');
    expect(card).toHaveTextContent('Entidad de prueba');
    expect(card).toHaveTextContent('Ver operaciones');
    expect(card).not.toHaveTextContent(/REF LARGA|Aquí no se modifican/);
    fireEvent.click(screen.getByTestId('flip-to-back-btn'));
    expect(screen.getByTestId('movement-group')).toBeVisible();
    expect(screen.getByTestId('movement-group')).toHaveTextContent('-123,50');
    fireEvent.click(screen.getByTestId('movement-group'));
    const evidence = screen.getByTestId('selected-movement-evidence');
    expect(evidence).toHaveTextContent(/ref-0.*2026-01-01.*-123,45/);
    expect(evidence).toHaveTextContent(/ref-1.*2026-01-02.*-0,05/);
    expect(evidence).toHaveTextContent('Original 1');
    expect(mockFetch.mock.calls.filter(([,r]) => r.method !== 'GET')).toHaveLength(0);
    fireEvent.click(screen.getByTestId('flip-to-front-btn'));
    fireEvent.click(screen.getByTestId('pre-classify-btn')); await screen.findByTestId('accept-suggestion-btn');
    expect(screen.getByText('Sugerencia provisional')).toBeVisible();
    expect(screen.getByTestId('create-rule-toggle')).not.toBeChecked();
    fireEvent.click(screen.getByTestId('create-rule-toggle'));
    expect(screen.getByTestId('accept-suggestion-btn')).toBeDisabled();
    expect(mockFetch.mock.calls.filter(([,r]) => r.method !== 'GET').map(([url]) => url)).toEqual(['/api/learning/suggest-role']);
  });

  describe('movement evidence within one identity', () => {
    it('selects nested evidence without duplicating the identity or requesting/saving a classification', async () => {
      const user = userEvent.setup();
      const group = { id: 'group-1', bankAccountId: 'bank-1', direction: 'credit', description: 'Original bank text', concept: null,
        occurrences: 1, amountCents: 10, complete: true, members: [{ transactionId: 't1', description: 'Original bank text', date: '2026-01-01', amountCents: 10 }] };
      setupFetch([{ ...debitCandidate, movementGroups: [group, { ...group, id: 'group-2', direction: 'debit', amountCents: -10 }] }]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      expect(await screen.findAllByTestId('pre-classify-btn')).toHaveLength(1);
      await user.click(screen.getByTestId('flip-to-back-btn'));
      await user.click(screen.getAllByTestId('movement-group')[1]);
      expect(screen.getByTestId('selected-movement-evidence')).toHaveTextContent('Concept awaiting review');
      await user.click(screen.getByTestId('flip-to-front-btn'));
      expect(screen.getAllByTestId('pre-classify-btn')).toHaveLength(1);
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role') || url.includes('/classify-entity'))).toHaveLength(0);
    });
  });

  describe('confirmed company relationship review', () => {
    it('threads the confirmed ID, labels disagreement and only saves the chosen fact on click', async () => {
      const user = userEvent.setup();
      setupFetch([debitCandidate], { suggestRoleResponse: {
        suggestedRole: 'PROVEEDOR', confidence: 0.99, explanation: 'Synthetic vendor proposal', relationshipConflict: true, autoAssign: false,
        confirmedRelationship: { entityId: 'confirmed-debit', canonicalName: 'DEBIT ENTITY', relationship: 'owner', role: 'SOCIO', validity: 'current' },
      } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      expect(await screen.findByTestId('confirmed-relationship-fact')).toHaveTextContent('Confirmed Company Knowledge fact');
      expect(screen.getByRole('alert')).toHaveTextContent('Relationships may coexist');
      expect(screen.getByTestId('accept-suggestion-btn')).toBeInTheDocument();
      const request = mockFetch.mock.calls.find(([url]) => url.includes('/suggest-role'))!;
      expect(JSON.parse(request[1].body).entityId).toBe('confirmed-debit');
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(0);
      await user.click(screen.getByRole('button', { name: 'Use confirmed relationship' }));
      await screen.findByText('Relationship saved; accounting pending.');
      const saves = mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'));
      expect(saves).toHaveLength(1);
      expect(JSON.parse(saves[0][1].body)).toMatchObject({ entityId: 'confirmed-debit', role: 'SOCIO', createRule: false });
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/company-knowledge/') || url.includes('/apply'))).toHaveLength(0);
    });
  });

  describe('UX-RB-03', () => {
    async function start() {
      setupFetch([debitCandidate]);
      const fallback = mockFetch.getMockImplementation()!;
      const pending: { signal: AbortSignal; finish: (text: string, ok?: boolean) => Promise<void> }[] = [];
      mockFetch.mockImplementation((url, req) => url.includes('/suggest-role')
        ? new Promise(resolve => pending.push({ signal: req.signal, finish: async (text, ok = true) => {
          await act(async () => resolve({ ok, json: async () => ({ suggestedRole: 'PROVEEDOR', confidence: 0.9, explanation: text }) }));
        } })) : fallback(url, req));
      const modal = (companyId: string) => <EntityOnboardingModal isOpen companyId={companyId} onClose={vi.fn()} />;
      const view = render(modal('context-a'));
      const ask = await screen.findByTestId('pre-classify-btn');
      return { pending, ask, switchCompany: () => view.rerender(modal('context-b')) };
    }

    it('keeps the newest result when it arrives first and an older request fails', async () => {
      const { ask, pending } = await start();
      act(() => { ask.click(); ask.click(); });
      await pending[1].finish('Newest proposal');
      await pending[0].finish('Old error', false);
      expect(screen.getByText('Newest proposal')).toBeVisible();
    });

    it('ignores an older success delivered despite abort', async () => {
      const { ask, pending } = await start();
      act(() => { ask.click(); ask.click(); });
      await pending[1].finish('Current proposal');
      await pending[0].finish('Stale proposal');
      expect(pending[0].signal.aborted).toBe(true);
      expect(screen.getByText('Current proposal')).toBeVisible();
      expect(screen.queryByText('Stale proposal')).toBeNull();
    });

    it('invalidates a company change even for a reused candidate ID', async () => {
      const { ask, pending, switchCompany } = await start();
      fireEvent.click(ask);
      switchCompany();
      fireEvent.click(await screen.findByTestId('pre-classify-btn'));
      await pending[0].finish('Old company proposal');
      expect(pending[0].signal.aborted).toBe(true);
      expect(screen.getByText('Classifying...')).toBeVisible();
      await pending[1].finish('Current company proposal');
      expect(screen.getByText('Current company proposal')).toBeVisible();
    });

    it('preserves a later manual role choice', async () => {
      const { ask, pending } = await start();
      const manual = screen.getByTestId('manual-select-btn');
      act(() => { ask.click(); manual.click(); });
      fireEvent.change(screen.getByTestId('role-select'), { target: { value: 'SOCIO' } });
      await pending[0].finish('Late proposal');
      expect(screen.getByTestId('role-select')).toHaveValue('SOCIO');
    });
  });

  describe('per-entity suggestion lifecycle', () => {
    it('distinguishes first and subsequent requests in the real translations', () => {
      expect(es.learning.preClassify).toBe('Obtener sugerencia');
      expect(es.learning.newSuggestion).toBe('Obtener nueva sugerencia');
      expect(en.learning.preClassify).toBe('Get suggestion');
      expect(en.learning.newSuggestion).toBe('Get new suggestion');
    });

    it('starts with a first-suggestion label and does not request or save anything on opening', async () => {
      const user = userEvent.setup();
      setupFetch([debitCandidate, creditCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      // Deck starts on the last card (2 of 2) and shows one card at a time
      expect(await screen.findByTestId('deck-counter')).toHaveTextContent('Card 2 of 2');
      expect(screen.getByTestId('pre-classify-btn')).toHaveTextContent('Suggest role');
      await user.click(screen.getByTestId('deck-prev-btn'));
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Card 1 of 2');
      expect(screen.getByTestId('pre-classify-btn')).toHaveTextContent('Suggest role');
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role') || url.includes('/classify-entity'))).toHaveLength(0);
    });

    it('keeps history per entity after discard and sends it on a real retry without saving', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate, creditCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      // Navigate to card 1 (DEBIT ENTITY) from starting card 2 (CREDIT ENTITY)
      await screen.findByTestId('deck-prev-btn');
      await user.click(screen.getByTestId('deck-prev-btn'));
      await user.click(screen.getByTestId('pre-classify-btn'));
      expect(await screen.findByText('Matches supplier pattern')).toBeInTheDocument();
      await user.click(screen.getByTestId('discard-suggestion-btn'));
      expect(screen.getByTestId('pre-classify-btn')).toHaveTextContent('Get new suggestion');
      // Card 2 still has first-suggestion label
      await user.click(screen.getByTestId('deck-next-btn'));
      expect(screen.getByTestId('pre-classify-btn')).toHaveTextContent('Suggest role');
      // Return to card 1 and retry with retained history
      await user.click(screen.getByTestId('deck-prev-btn'));
      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      const calls = mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role'));
      expect(calls).toHaveLength(2);
      expect(JSON.parse(calls[0][1].body)).toMatchObject({
        entityName: 'DEBIT ENTITY', description: 'DEBIT ENTITY', companyId: 'comp_1', manualRequest: true,
      });
      expect(JSON.parse(calls[0][1].body).previousSuggestion).toBeUndefined();
      expect(JSON.parse(calls[1][1].body)).toMatchObject({
        entityName: 'DEBIT ENTITY',
        previousSuggestion: { role: 'PROVEEDOR', explanation: 'Matches supplier pattern' },
      });
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(0);
    });

    it('offers a new suggestion directly and saves only after explicit acceptance', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await user.click(await screen.findByRole('button', { name: /Get new suggestion/i }));
      await screen.findByTestId('accept-suggestion-btn');
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role'))).toHaveLength(2);
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(0);
      await user.click(screen.getByTestId('accept-suggestion-btn'));
      await screen.findByText('Relationship saved; accounting pending.');
      const saves = mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'));
      expect(saves).toHaveLength(1);
      expect(JSON.parse(saves[0][1].body)).toEqual({
        companyId: 'comp_1', pattern: 'DEBIT ENTITY', userInput: 'DEBIT ENTITY', entityId: 'confirmed-debit', role: 'PROVEEDOR', createRule: false,
      });
    });

    it('can reevaluate a newly proposed role without assigning or creating it', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], { suggestRoleResponse: {
        suggestedRole: 'PLATAFORMA', confidence: 0.8, explanation: 'Platform payouts', isNewRole: true,
      } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await user.click(await screen.findByRole('button', { name: /Get new suggestion/i }));
      await screen.findByText('Platform payouts');
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role'))).toHaveLength(2);
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(0);
    });

    it('resets proposal history when the dialog closes', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate]);
      const { rerender } = render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      rerender(<EntityOnboardingModal isOpen={false} onClose={vi.fn()} companyId="comp_1" />);
      rerender(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      expect(await screen.findByTestId('pre-classify-btn')).toHaveTextContent('Suggest role');
      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      const calls = mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role'));
      expect(JSON.parse(calls[1][1].body).previousSuggestion).toBeUndefined();
    });

    it('keeps the actual entity name when manual relationship context is provided', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('DEBIT ENTITY');
      await selectRole(user, 0, 'OTRO');
      await user.type(screen.getByPlaceholderText('Describe what this entity is...'), 'Owner withdrawal');
      await user.click(screen.getByRole('button', { name: /Suggest role/i }));
      await screen.findByTestId('accept-suggestion-btn');
      const calls = mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role'));
      expect(JSON.parse(calls[0][1].body)).toMatchObject({ entityName: 'DEBIT ENTITY', description: 'Owner withdrawal' });
    });
  });

  describe('UX-RB-05 direction-scoped rule saves', () => {
    it.each(['debit', 'credit'])('requires explicit %s for a 90%% profile and resets on reopen', async (direction) => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], { classifyResponse: { success: true, ruleCreated: true } });
      const { rerender } = render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('DEBIT ENTITY');
      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByTestId('create-rule-toggle'));
      await user.selectOptions(screen.getByTestId('intent-select'), 'OPERATING_EXPENSE');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4010');
      const save = screen.getByRole('button', { name: /Save entity and create rule/i });
      expect(save).toBeDisabled();
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(0);
      await user.selectOptions(screen.getByTestId('rule-direction-select'), direction);
      // Choosing the opposite direction invalidates the previous account and concept.
      if (direction === 'credit') {
        expect(save).toBeDisabled();
        await user.selectOptions(screen.getByTestId('intent-select'), 'OPERATING_EXPENSE');
        await user.selectOptions(screen.getByTestId('gl-account-select'), '4010');
      }
      await user.click(save);
      await screen.findByText('Rule created; accounting pending.');
      const saves = mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'));
      expect(saves).toHaveLength(1);
      expect(JSON.parse(saves[0][1].body)).toMatchObject({ transactionDirection: direction, intent: 'OPERATING_EXPENSE', glAccountCode: '4010', createRule: true });
      expect(mockFetch.mock.calls.filter(([url]) => /apply|simulate/.test(url))).toHaveLength(0);
      rerender(<EntityOnboardingModal isOpen={false} onClose={vi.fn()} companyId="comp_1" />);
      rerender(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByTestId('manual-select-btn');
      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByTestId('create-rule-toggle'));
      expect(screen.getByTestId('rule-direction-select')).toHaveValue('');
    });
    it.each(['debit', 'credit'])('prefills only a wholly known %s profile', async (direction) => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([{ ...debitCandidate, directionProfile: { debitPct: direction === 'debit' ? 1 : 0, creditPct: direction === 'credit' ? 1 : 0 } }]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('DEBIT ENTITY');
      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByTestId('create-rule-toggle'));
      expect(screen.queryByTestId('rule-direction-select')).toBeNull();
      await user.selectOptions(screen.getByTestId('intent-select'), 'OPERATING_EXPENSE');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4010');
      await user.click(screen.getByRole('button', { name: /Save entity and create rule/i }));
      expect(JSON.parse(mockFetch.mock.calls.find(([url]) => url.includes('/classify-entity'))![1].body).transactionDirection).toBe(direction);
    });
    it('leaves unknown profile unselected with localized scope guidance', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      setupFetch([{ ...mixedCandidate, directionProfile: { creditPct: 0, debitPct: 0 } }]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('MIXED ENTITY');
      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByTestId('create-rule-toggle'));
      expect(screen.getByTestId('rule-direction-select')).toHaveValue('');
      expect(screen.getByText(es.learning.ruleDirectionScope)).toBeInTheDocument();
    });
  });

  describe('accounting remains pending', () => {
    it.each([
      { ruleCreated: false, requiresReview: true, warning: 'Review fictitious conflict' },
      { ruleCreated: false },
      { ruleCreated: true, warning: 'Review fictitious conflict' },
    ])('does not claim rule creation for an unconfirmed/review result: %j', async (result) => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([mixedCandidate], { classifyResponse: { success: true, ...result } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('MIXED ENTITY');
      await selectRole(user, 0, 'PROVEEDOR');
      expect(screen.getByText(en.learning.relationshipConsequence)).toBeInTheDocument();
      await user.click(screen.getByTestId('create-rule-toggle'));
      expect(screen.getByText(en.learning.ruleConsequence)).toBeInTheDocument();
      await user.selectOptions(screen.getByTestId('rule-direction-select'), 'debit');
      await user.selectOptions(screen.getByTestId('intent-select'), 'OPERATING_EXPENSE');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4010');
      await user.click(screen.getByRole('button', { name: /Save entity and create rule/i }));
      await screen.findByText('Relationship saved; rule needs review. Accounting pending.');
      expect(screen.queryByText('Rule created; accounting pending.')).not.toBeInTheDocument();
      if (result.warning) expect(screen.getByText(result.warning)).toBeInTheDocument();
      expect(mockToast.success).not.toHaveBeenCalled();
      expect(mockToast.warning).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('pending-count')).toHaveTextContent('1');
      expect(mockFetch.mock.calls.filter(([url, req]) => req?.method === 'POST').map(([url]) => url)).toEqual(['/api/learning/classify-entity']);
    });

    it.each([
      { ruleState: 'unchanged-active', ruleCreated: false, message: 'Relationship saved; accounting pending.' },
      { ruleState: 'unchanged-inactive', ruleCreated: false, message: 'Rule saved but inactive. You can activate it when you\'re ready to use it.' },
      { ruleState: 'created-inactive', ruleCreated: true, message: 'Rule created; accounting pending.' },
    ])('BR-03 reports the real rule state %j without asking for review', async (result) => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([mixedCandidate], { classifyResponse: { success: true, ruleState: result.ruleState, ruleCreated: result.ruleCreated } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('MIXED ENTITY');
      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByTestId('create-rule-toggle'));
      await user.selectOptions(screen.getByTestId('rule-direction-select'), 'debit');
      await user.selectOptions(screen.getByTestId('intent-select'), 'OPERATING_EXPENSE');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4010');
      await user.click(screen.getByRole('button', { name: /Save entity and create rule/i }));
      await screen.findByText(result.message);
      expect(result.message).toBe(result.ruleState === 'unchanged-inactive'
        ? en.learning.ruleSavedInactive
        : result.ruleState === 'unchanged-active' ? en.learning.relationshipSavedPending : en.learning.ruleSavedPending);
      expect(mockToast.warning).not.toHaveBeenCalled();
      expect(mockToast.success).toHaveBeenCalledTimes(1);
      expect(mockToast.success).toHaveBeenCalledWith(result.message);
    });

    it('offers deliberate rule creation after saving without automatic saves or application', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('DEBIT ENTITY');
      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByRole('button', { name: /Save entity/i }));
      await screen.findByText('Relationship saved; accounting pending.');
      await user.click(screen.getByRole('button', { name: 'Create rule' }));
      expect(screen.getByTestId('role-select')).toHaveValue('PROVEEDOR');
      expect(screen.getByTestId('create-rule-toggle')).toBeChecked();
      expect(screen.getByRole('button', { name: /Save entity and create rule/i })).toBeDisabled();
      expect(screen.getByTestId('pending-count')).toHaveTextContent('1');
      expect(mockFetch.mock.calls.filter(([url, req]) => req?.method === 'POST').map(([url]) => url)).toEqual(['/api/learning/classify-entity']);
    });

    it('retains a custom relationship when deliberately preparing a rule', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], { suggestRoleResponse: {
        suggestedRole: 'PLATAFORMA', confidence: 0.8, explanation: 'Fictitious platform', isNewRole: true,
      } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await user.click(await screen.findByRole('button', { name: 'Save classification' }));
      await screen.findByText('Relationship saved; accounting pending.');
      await user.click(screen.getByRole('button', { name: 'Create rule' }));
      expect(screen.getByPlaceholderText('Ej: FIDEICOMISO, PLATAFORMA, INVERSOR...')).toHaveValue('PLATAFORMA');
      expect(screen.getByTestId('create-rule-toggle')).toBeChecked();
      expect(screen.getByRole('button', { name: /Assign/i })).toBeDisabled();
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(1);
    });

    it('shows stored relationship as advisory context without confirming identity or saving on open', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([{ ...mixedCandidate, existingRelationship: { role: 'CLIENTE', source: 'ai' } }]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('Recorded relationship (name match, review identity): CLIENTE');
      await user.click(screen.getByTestId('manual-select-btn'));
      expect(screen.getByTestId('role-select')).toHaveValue('CLIENTE');
      expect(mockFetch.mock.calls.filter(([url, req]) => req?.method === 'POST')).toHaveLength(0);
    });

    it.each(['en', 'es'])('uses real %s consequences and eligible-movements empty copy', async (locale) => {
      vi.useRealTimers();
      languageState.language = locale;
      const copy = locale === 'es' ? es.learning : en.learning;
      expect(copy.relationshipConsequence).toBe(locale === 'es'
        ? 'Guardar relación conserva el vínculo. No crea una regla ni aplica cambios a movimientos.'
        : 'Saving a relationship records the link. It does not create a rule or apply changes to movements.');
      expect(copy.ruleConsequence).toBe(locale === 'es'
        ? 'Crear regla guarda una automatización para este concepto y cuenta. Aplicar a movimientos es un paso separado; aquí no se aplica.'
        : 'Creating a rule saves automation for this concept and account. Applying it to movements is a separate step; nothing is applied here.');
      setupFetch([]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText(locale === 'es' ? 'No hay movimientos elegibles pendientes.' : 'No eligible pending movements.');
      expect(screen.getByText(copy.noPendingEntities)).toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([url, req]) => req?.method === 'POST')).toHaveLength(0);
    });

    it('keeps manual selections and pending count on save failure', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], { classifyStatus: 500 });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await screen.findByText('DEBIT ENTITY');
      await selectRole(user, 0, 'CLIENTE');
      await user.click(screen.getByRole('button', { name: /Save entity/i }));
      await screen.findByText('Error loading data');
      expect(screen.getByTestId('role-select')).toHaveValue('CLIENTE');
      expect(screen.getByTestId('pending-count')).toHaveTextContent('1');
      expect(mockToast.success).not.toHaveBeenCalled();
    });
  });

  describe('account guidance for non-expert users', () => {
    const rentAccount = { id: 'rent', code: '4020', name: 'Ingresos por alquileres', accountType: 'revenue', normalBalance: 'credit', parentId: null, isActive: true };
    const sibling = { ...rentAccount, id: 'sibling', code: '4020-09', parentId: 'rent', name: 'Unidad B' };
    const guidance = {
      account: rentAccount, intent: 'RENT_PAYMENT', needsClarification: false,
      reason: 'Rental receipts belong to income.', question: null,
    };
    describe('UX-RB-01', () => {
      const other = { ...rentAccount, id: 'other', code: '4030' };
      const modal = (companyId: string) => <EntityOnboardingModal isOpen onClose={vi.fn()} companyId={companyId} />;
      const response = { suggestedRole: 'INQUILINO', explanation: 'Synthetic rent', accountGuidance: guidance };
      const ask = async () => fireEvent.click(await screen.findByTestId('pre-classify-btn'));
      const select = () => screen.findByTestId('guidance-account-select');
      const writes = () => mockFetch.mock.calls.filter(([url, req]) => req?.method !== 'GET' && !url.includes('/suggest-role'));
      beforeEach(() => {
        vi.useRealTimers();
        setupFetch([creditCandidate], { accounts: [rentAccount, other, sibling], suggestRoleResponse: response });
      });
      it('preselects valid existing guidance', async () => {
        render(modal('a')); await ask(); expect(await select()).toHaveValue('4020');
      });
      it('keeps a manual override after refresh', async () => {
        render(modal('a')); await ask(); fireEvent.change(await select(), { target: { value: '4030' } });
        fireEvent.click(screen.getByText('Get new suggestion')); expect(await select()).toHaveValue('4030');
      });
      it('leaves invalid guidance unselected', async () => {
        setupFetch([debitCandidate], { accounts: [rentAccount], suggestRoleResponse: response });
        render(modal('a')); await ask(); expect(await select()).toHaveValue('');
      });
      it('clears selection on movement and company changes', async () => {
        const view = render(modal('a')); await ask(); fireEvent.change(await select(), { target: { value: '4030' } });
        fireEvent.click(screen.getByTestId('create-rule-toggle'));
        fireEvent.change(screen.getByTestId('rule-direction-select'), { target: { value: 'debit' } });
        expect(await select()).toHaveValue('');
        view.rerender(modal('b')); await screen.findByTestId('pre-classify-btn'); expect(screen.queryByTestId('guidance-account-select')).toBeNull();
      });
      it('ignores late suggestion from previous company', async () => {
        const view = render(modal('a')); await screen.findByTestId('pre-classify-btn');
        let resolve!: (value: unknown) => void;
        mockFetch.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
        await ask(); view.rerender(modal('b')); await screen.findByTestId('pre-classify-btn');
        await act(async () => resolve({ ok: true, json: async () => response }));
        expect(screen.queryByTestId('guidance-account-select')).toBeNull();
      });
      it('does not create the proposed child before confirmation', async () => {
        render(modal('a')); await ask(); fireEvent.click(await screen.findByTestId('create-subaccount-btn'));
        fireEvent.change(screen.getByTestId('subaccount-name'), { target: { value: 'Synthetic' } });
        expect(writes()).toEqual([]);
      });
      it('saves the confirmed account', async () => {
        render(modal('a')); await ask(); fireEvent.change(await select(), { target: { value: '4030' } });
        fireEvent.click(screen.getByTestId('accept-suggestion-btn')); await screen.findByText('Relationship saved; accounting pending.');
        expect(writes()).toHaveLength(1); expect(JSON.parse(writes()[0][1].body).glAccountCode).toBe('4030');
      });
      it('does not write on display or suggestion', async () => {
        render(modal('a')); await ask(); await select(); expect(writes()).toEqual([]); expect(screen.getByTestId('create-rule-toggle')).not.toBeChecked();
      });
    });
    describe('UX-RB-02', () => {
      const liability = { id: 'loan', code: '2100', name: 'Loan payable', accountType: 'liability', normalBalance: 'credit', parentId: null, isActive: true };
      it.each([
        { scenario: 'payment reducing a credit-normal liability', accounts: [liability], ambiguous: false, expected: '2100' },
        { scenario: 'missing account', accounts: [], ambiguous: false, expected: '' },
        { scenario: 'inactive account', accounts: [{ ...liability, isActive: false }], ambiguous: false, expected: '' },
        { scenario: 'ambiguous guidance', accounts: [liability], ambiguous: true, expected: '' },
      ])('$scenario', async ({ accounts, ambiguous, expected }) => {
        vi.useRealTimers();
        setupFetch([{ ...debitCandidate, directionProfile: { debitPct: 1, creditPct: 0 }, sampleDescriptions: ['Loan principal payment'] }], {
          accounts, suggestRoleResponse: { suggestedRole: 'PRESTAMO', accountGuidance: {
            account: ambiguous ? null : liability, intent: ambiguous ? null : 'LOAN_PAYMENT', needsClarification: ambiguous,
            question: ambiguous ? 'Which loan?' : null, reason: '',
          } },
        });
        render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
        fireEvent.click(await screen.findByTestId('pre-classify-btn'));
        if (ambiguous) {
          expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
          fireEvent.change(await screen.findByTestId('guidance-clarification'), { target: { value: 'Loan principal' } });
          fireEvent.click(screen.getByTestId('continue-without-saving-btn'));
          // The AI still has a concrete question ('Which loan?'): the conversation
          // continues on the concept step; the account step stays hidden.
          expect(await screen.findByTestId('concept-front-question')).toHaveTextContent('Which loan?');
          expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
          expect(mockFetch.mock.calls.filter(([url, req]) => url.includes('/classify-entity'))).toHaveLength(0);
        } else {
          expect(await screen.findByTestId('guidance-account-select')).toHaveValue(expected);
        }
      });
    });
    it('UX-RB-04B does not promote an existing suggestion without chart evidence', async () => {
      vi.useRealTimers();
      setupFetch([creditCandidate], { accounts: [rentAccount], suggestRoleResponse: { suggestedRole: 'INQUILINO', explanation: 'Tenant payments.', accountGuidance: guidance } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      fireEvent.click(await screen.findByTestId('pre-classify-btn'));
      expect(await screen.findByTestId('guidance-account-select')).toHaveValue('4020');
      fireEvent.click(screen.getByTestId('create-subaccount-btn'));
      fireEvent.change(screen.getByRole('combobox', { name: /What does this represent/ }), { target: { value: 'revenue' } });
      expect(screen.getByText(/no clear grouping account/i)).toBeInTheDocument();
      expect(screen.queryByTestId('confirm-subaccount-btn')).toBeNull();
      fireEvent.click(screen.getByTestId('cancel-subaccount-btn'));
      expect(mockFetch.mock.calls.filter(([url, req]) => url.includes('/api/accounts') && req?.method === 'POST')).toHaveLength(0);
    });
    it.each([false, true])('UX-RB-04B resolves categories only when unique (ambiguous=%s)', async ambiguous => {
      vi.useRealTimers();
      languageState.language = 'es';
      const other = { ...rentAccount, id: 'other', code: '4030' };
      setupFetch([creditCandidate], { accounts: [rentAccount, sibling, ...(ambiguous ? [other, { ...sibling, id: 'other-child', code: '4031', parentId: 'other' }] : [])], suggestRoleResponse: { suggestedRole: 'INQUILINO', explanation: 'Clarify', accountGuidance: { ...guidance, account: null, needsClarification: false } } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      fireEvent.click(await screen.findByTestId('pre-classify-btn'));
      fireEvent.click(await screen.findByRole('button', { name: 'Separarlo en una subcuenta' }));
      fireEvent.change(screen.getByRole('combobox', { name: /Qué representa/ }), { target: { value: 'revenue' } });
      if (ambiguous) expect(screen.queryByTestId('confirm-subaccount-btn')).toBeNull();
      else expect(screen.getByText(/4020-01/)).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('cancel-subaccount-btn'));
      expect(mockFetch.mock.calls.filter(([url, req]) => url.includes('/api/accounts') && req?.method === 'POST')).toHaveLength(0);
    });
    function setupGuidance(accountStatus = 201) {
      setupFetch([creditCandidate], { accounts: [rentAccount, sibling], accountStatus, suggestRoleResponse: {
        suggestedRole: 'INQUILINO', confidence: 0.9, explanation: 'Tenant payments.', accountGuidance: guidance,
      } });
    }

    it('UX-RB-05 offers the suggested account and receipt concept without silently enabling automation', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupGuidance();
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await screen.findByText('Selected account: Ingresos por alquileres (4020)');
      expect(screen.queryByTestId('use-suggested-account')).toBeNull();
      expect(screen.getByTestId('guidance-account-select').closest('details')).not.toHaveAttribute('open');
      expect(screen.queryByText('Customer payment')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /apply to history|post entries/i })).toBeNull();
      expect(screen.getByText('Rent received')).toBeInTheDocument();
      expect(screen.getByTestId('create-rule-toggle')).not.toBeChecked();
      const requests = mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role'));
      expect(requests[0][1].headers).toMatchObject({ 'x-locale': 'en' });
      await user.click(screen.getByTestId('accept-suggestion-btn'));
      await screen.findByText('Relationship saved; accounting pending.');
      const saves = mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'));
      expect(JSON.parse(saves[0][1].body)).toMatchObject({ glAccountCode: '4020', intent: 'RENT_PAYMENT', createRule: false });
    });

    it('uses Spanish controls and sends the selected language to suggestion and assignment', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      setupFetch([creditCandidate], { accounts: [rentAccount], suggestRoleResponse: {
        suggestedRole: 'INQUILINO', confidence: 0.9, explanation: 'Son cobros de alquiler.',
        accountGuidance: { ...guidance, reason: 'Corresponden a ingresos, no a gastos.' },
      } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await screen.findByText('Son cobros de alquiler.');
      expect(screen.getByText('Cuenta seleccionada: Ingresos por alquileres (4020)')).toBeVisible();
      expect(screen.getByText('Cobro de alquiler')).toBeInTheDocument();
      await user.click(screen.getByTestId('accept-suggestion-btn'));
      await screen.findByText('Relación guardada; contabilidad pendiente.');
      for (const [, req] of mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role') || url.includes('/classify-entity'))) {
        expect(req.headers).toMatchObject({ 'x-locale': 'es' });
      }
    });

    it('UX-RB-05 lets the user choose another existing account without creating one', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([creditCandidate], { accounts: [rentAccount, { ...rentAccount, id: 'other-income', code: '4030', name: 'Other income' }], suggestRoleResponse: {
        suggestedRole: 'INQUILINO', confidence: 0.9, explanation: 'Tenant.', accountGuidance: guidance,
      } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await user.click(await screen.findByText('View details / Change account'));
      await user.selectOptions(await screen.findByTestId('guidance-account-select'), '4030');
      expect(screen.getByText('Selected account: Other income (4030)')).toBeVisible();
      await user.click(screen.getByTestId('accept-suggestion-btn'));
      await screen.findByText('Relationship saved; accounting pending.');
      const saves = mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'));
      expect(JSON.parse(saves[0][1].body)).toMatchObject({ glAccountCode: '4030', createRule: false });
      expect(mockFetch.mock.calls.filter(([url, req]) => url.includes('/api/accounts') && req?.method === 'POST')).toHaveLength(0);
    });

    it('UX-RB-05 sends the clarification for reevaluation instead of saving a guessed account', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([creditCandidate], { accounts: [rentAccount], suggestRoleResponse: {
        suggestedRole: 'INQUILINO', confidence: 0.6, explanation: 'Purpose unclear.',
        accountGuidance: { account: null, intent: null, needsClarification: true, reason: '', question: 'Rent or security deposit?' },
      } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await user.type(await screen.findByTestId('guidance-clarification'), 'Son cobros de alquiler de la unidad A');
      await user.click(screen.getByRole('button', { name: /Get new suggestion/i }));
      await waitFor(() => expect(mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role'))).toHaveLength(2));
      const requests = mockFetch.mock.calls.filter(([url]) => url.includes('/suggest-role'));
      expect(JSON.parse(requests[1][1].body)).toMatchObject({ entityName: creditCandidate.canonicalName, description: 'Son cobros de alquiler de la unidad A' });
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(0);
    });

    it('UX-RB-04B creates a child only after explicit confirmation, inheriting its actual parent type', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupGuidance();
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await user.click(await screen.findByTestId('create-subaccount-btn'));
      expect(screen.getByText(/4020-01/)).toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([url, req]) => url.includes('/api/accounts') && req?.method === 'POST')).toHaveLength(0);
      await user.clear(screen.getByTestId('subaccount-name'));
      await user.type(screen.getByTestId('subaccount-name'), ' unidad b ');
      expect(screen.getByTestId('confirm-subaccount-btn')).toBeDisabled();
      await user.clear(screen.getByTestId('subaccount-name'));
      await user.type(screen.getByTestId('subaccount-name'), 'Alquiler Unidad A');
      await user.click(screen.getByTestId('confirm-subaccount-btn'));
      await waitFor(() => expect(screen.getByTestId('guidance-account-select')).toHaveValue('4020-01'));
      const creates = mockFetch.mock.calls.filter(([url, req]) => url.includes('/api/accounts') && req?.method === 'POST');
      expect(creates).toHaveLength(1);
      expect(JSON.parse(creates[0][1].body)).toEqual({ code: '4020-01', name: 'Alquiler Unidad A', accountType: 'revenue', normalBalance: 'credit', parentId: 'rent' });
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(0);
    });

    it('does not save a classification when child creation fails', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupGuidance(409);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await user.click(await screen.findByTestId('create-subaccount-btn'));
      await user.clear(screen.getByTestId('subaccount-name'));
      await user.type(screen.getByTestId('subaccount-name'), 'Alquiler Unidad A');
      await user.click(screen.getByTestId('confirm-subaccount-btn'));
      await screen.findByRole('alert');
      expect(screen.getByTestId('guidance-account-select')).toHaveValue('4020');
      expect(mockFetch.mock.calls.filter(([url]) => url.includes('/classify-entity'))).toHaveLength(0);
    });
  });

  // ── F3: Split flow (absence check) ───────────────────────────────
  describe('F3 — Split mixed entities', () => {
    it('does NOT show split UI for directional entities', async () => {
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      expect(screen.queryByText('Only credits')).not.toBeInTheDocument();
      expect(screen.queryByText('Only debits')).not.toBeInTheDocument();
    });
  });

  // ── F2: Direction mismatch warning (absence check) ───────────────
  describe('F2 — Direction mismatch warning', () => {
    it('does NOT show direction override warning in the UI', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'CLIENTE');

      expect(screen.queryByText('Assign anyway')).not.toBeInTheDocument();
    });
  });

  // ── 3.1 — Button text derivation ──────────────────────────────────
  describe('3.1 — Button text derivation', () => {
    it('shows save button in manual mode for non-OTRO roles', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const assignBtn = screen.getByRole('button', { name: /Save entity/i });
      expect(assignBtn).toBeInTheDocument();
      expect(assignBtn).not.toBeDisabled();
    });

    it('shows textarea and suggest button when OTRO selected with description >= 5 chars', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await waitFor(() => {
        const suggestBtn = screen.getByRole('button', { name: /Suggest role/i });
        expect(suggestBtn).not.toBeDisabled();
      });
    });
  });

  it.each([
    [undefined, undefined, false], [null, undefined, false], ['alta', undefined, false],
    [95, undefined, false], [0, false, false], [0.95, false, false],
    [null, undefined, true], ['alta', undefined, true],
  ])('shows unavailable rather than fake zero for raw=%j available=%j new=%j', async (confidence, confidenceAvailable, isNewRole) => {
    vi.useRealTimers();
    const user = userEvent.setup();
    setupFetch([debitCandidate], { suggestRoleResponse: {
      suggestedRole: isNewRole ? 'CUSTOM_RELATION' : 'SOCIO',
      confidence, confidenceAvailable, isNewRole, explanation: 'Synthetic suggestion.',
    } });
    render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
    await screen.findByText('DEBIT ENTITY');
    await user.click(screen.getByTestId('pre-classify-btn'));
    expect(await screen.findByText('Confidence unavailable. Review the suggestion manually.')).toBeInTheDocument();
    expect(screen.queryByText(/(?:Low confidence|Confidence):.*%/i)).not.toBeInTheDocument();
    expect(mockFetch.mock.calls.filter(([url]) => String(url).includes('/classify-entity'))).toHaveLength(0);
  });

  it('localizes unavailable confidence in Spanish without inventing a percentage', async () => {
    vi.useRealTimers();
    languageState.language = 'es';
    const user = userEvent.setup();
    setupFetch([debitCandidate], { suggestRoleResponse: {
      suggestedRole: 'SOCIO', confidence: 0, confidenceAvailable: false, explanation: 'Synthetic suggestion.',
    } });
    render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
    await screen.findByText('DEBIT ENTITY');
    await user.click(screen.getByTestId('pre-classify-btn'));
    expect(await screen.findByText('Confianza no disponible. Revisá la sugerencia manualmente.')).toBeInTheDocument();
    expect(screen.queryByText(/Confianza.*0%/)).not.toBeInTheDocument();
    expect(mockFetch.mock.calls.filter(([url]) => String(url).includes('/classify-entity'))).toHaveLength(0);
  });

  it('keeps a genuine zero score visible as zero, without automatic assignment', async () => {
    vi.useRealTimers();
    const user = userEvent.setup();
    setupFetch([debitCandidate], { suggestRoleResponse: {
      suggestedRole: 'SOCIO', confidence: 0, explanation: 'Synthetic suggestion.',
    } });
    render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
    await screen.findByText('DEBIT ENTITY');
    await user.click(screen.getByTestId('pre-classify-btn'));
    expect(await screen.findByText('Low confidence: 0%')).toBeInTheDocument();
    expect(mockFetch.mock.calls.filter(([url]) => String(url).includes('/classify-entity'))).toHaveLength(0);
  });

  // ── 3.2 — Inline suggestion banner ─────────────────────────────────
  describe('3.2 — Inline suggestion banner', () => {
    it('shows success banner with suggestion after classification', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], {
        suggestRoleResponse: {
          suggestedRole: 'PROVEEDOR',
          confidence: 0.92,
          explanation: 'Supplier pattern match',
        },
      });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await user.click(screen.getByRole('button', { name: /Suggest role/i }));

      await waitFor(() => {
        expect(screen.getByText('Suggestion: Proveedor')).toBeInTheDocument();
      });
      expect(screen.getByText('Confidence: 92%')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Save classification' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /discard/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /edit role manually/i })).toBeInTheDocument();
    });

    it('shows low confidence indicator when confidence < 0.7', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate], {
        suggestRoleResponse: {
          suggestedRole: 'PROVEEDOR',
          confidence: 0.45,
          explanation: 'Unclear pattern',
        },
      });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await user.click(screen.getByRole('button', { name: /Suggest role/i }));

      await waitFor(() => {
        expect(screen.getByText('Low confidence: 45%')).toBeInTheDocument();
      });
    });

    it.each(['en', 'es'] as const)('explains AI failures accurately and opens AI settings (%s)', async (locale) => {
      vi.useRealTimers();
      languageState.language = locale;
      const user = userEvent.setup();
      const cases = [
        { code: 'AI_NOT_CONFIGURED', message: locale === 'es'
          ? 'Configurá la IA del sistema para obtener sugerencias.'
          : 'Configure the system AI to get suggestions.', action: locale === 'es' ? 'Configurar IA' : 'Configure AI' },
        { code: 'AI_REQUEST_FAILED', message: locale === 'es'
          ? 'La IA no pudo responder en este momento. Podés revisar su configuración o asignar la relación manualmente.'
          : 'AI could not respond right now. Review its settings or assign the relationship manually.', action: locale === 'es' ? 'Revisar configuración de IA' : 'Review AI settings' },
      ];
      for (const item of cases) {
        setupFetch([debitCandidate], { suggestRoleStatus: 502, suggestRoleErrorResponse: { code: item.code } });
        useAuthStore.setState({ currentView: 'bank-rules', settingsActiveTab: 'general' });
        const onClose = vi.fn();
        render(<EntityOnboardingModal isOpen onClose={onClose} companyId="comp_1" />);
        await user.click(await screen.findByTestId('pre-classify-btn'));
        expect(await screen.findByRole('alert')).toHaveTextContent(item.message);
        expect(screen.getAllByText(item.message)).toHaveLength(1);
        const misleading = locale === 'es' ? es.learning.suggestionBanner.error : tFn('learning.suggestionBanner.error');
        expect(screen.queryByText(misleading)).not.toBeInTheDocument();
        expect(screen.getByTestId('manual-select-btn')).toBeEnabled();
        await user.click(screen.getByRole('button', { name: item.action }));
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(useAuthStore.getState().currentView).toBe('settings');
        expect(useAuthStore.getState().settingsActiveTab).toBe('ai-config');
        expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/classify-entity'))).toBe(false);
        cleanup();
      }
    });

    it('offers settings and manual assignment after a network failure without asking for more entity details', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate]);
      const fetchNormally = mockFetch.getMockImplementation()!;
      mockFetch.mockImplementation((url: string, req?: RequestInit) => String(url).includes('/suggest-role')
        ? Promise.reject(new Error('Network unavailable')) : fetchNormally(url, req));
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      expect(await screen.findByRole('alert')).toHaveTextContent('AI could not respond right now.');
      expect(screen.getByRole('button', { name: 'Review AI settings' })).toBeEnabled();
      expect(screen.queryByText('Could not determine role, describe more')).not.toBeInTheDocument();
      await user.click(screen.getByTestId('manual-select-btn'));
      expect(screen.getByTestId('role-select')).toBeInTheDocument();
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/classify-entity'))).toBe(false);
    });

    it('shows error banner when API fails', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate], { suggestRoleStatus: 502 });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await user.click(screen.getByRole('button', { name: /Suggest role/i }));

      await waitFor(() => {
        const msgs = screen.getAllByText('AI could not respond right now. Review its settings or assign the relationship manually.');
        expect(msgs.length).toBeGreaterThanOrEqual(1);
      });
    });

    it('shows success state after user accepts suggestion', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], {
        suggestRoleResponse: {
          suggestedRole: 'PROVEEDOR',
          confidence: 0.92,
          explanation: 'Supplier pattern match',
        },
      });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await user.click(screen.getByRole('button', { name: /Suggest role/i }));

      await waitFor(() => {
        expect(screen.getByText('Suggestion: Proveedor')).toBeInTheDocument();
      });
      await user.click(screen.getByRole('button', { name: 'Save classification' }));

      await screen.findByText('Relationship saved; accounting pending.');
      expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      expect(screen.queryByText('No pending entities')).not.toBeInTheDocument();
    });

    it('FR-6: clicking "Edit role manually" allows selecting a different role', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], {
        suggestRoleResponse: {
          suggestedRole: 'PROVEEDOR',
          confidence: 0.92,
          explanation: 'Supplier pattern match',
        },
      });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await user.click(screen.getByRole('button', { name: /Suggest role/i }));

      await waitFor(() => {
        expect(screen.getByText('Suggestion: Proveedor')).toBeInTheDocument();
      });

      await user.click(screen.getByRole('button', { name: /edit role manually/i }));

      await user.selectOptions(screen.getAllByTestId('role-select')[0], 'CLIENTE');

      await waitFor(() => {
        expect(screen.queryByText('Suggestion: Proveedor')).not.toBeInTheDocument();
      });
      expect(screen.getAllByTestId('role-select')[0]).toHaveValue('CLIENTE');
    });
  });

  // ── 4.6 — Discard suggestion ──────────────────────────────────────
  describe('4.6 — Discard suggestion', () => {
    it('hides banner and entity returns to pending mode after discard', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], {
        suggestRoleResponse: {
          suggestedRole: 'PROVEEDOR',
          confidence: 0.92,
          explanation: 'Supplier pattern',
        },
      });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await user.click(screen.getByRole('button', { name: /Suggest role/i }));

      await waitFor(() => {
        expect(screen.getByText('Suggestion: Proveedor')).toBeInTheDocument();
      });

      await user.click(screen.getByRole('button', { name: /discard/i }));

      await waitFor(() => {
        expect(screen.queryByText('Suggestion: Proveedor')).not.toBeInTheDocument();
      });

      expect(screen.getByTestId('manual-select-btn')).toBeInTheDocument();
      expect(screen.getByTestId('pre-classify-btn')).toBeInTheDocument();
    });
  });

  // ── S6-02: Automation toggle ─────────────────────────────────────
  describe('S6-02 — Entity Onboarding UI automation', () => {
    function getToggle(name: string): HTMLInputElement {
      const toggles = screen.getAllByTestId('create-rule-toggle');
      const idx = [...screen.getAllByTestId('create-rule-toggle')].findIndex(
        (t) => t.closest('.border')?.textContent?.includes(name),
      );
      return screen.getAllByTestId<HTMLInputElement>('create-rule-toggle')[idx >= 0 ? idx : 0];
    }

    it('toggle is off by default', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      expect(toggle).not.toBeChecked();
    });

    it('OFF hides intent and GL account selectors', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      expect(screen.queryByTestId('intent-select')).not.toBeInTheDocument();
      expect(screen.queryByTestId('gl-account-select')).not.toBeInTheDocument();
    });

    it('OFF sends createRule:false', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByRole('button', { name: /Save entity/i }));

      await waitFor(() => {
        const call = mockFetch.mock.calls.find(
          (c: any) => c[0].includes('classify-entity'),
        );
        expect(call).toBeDefined();
        const body = JSON.parse(call[1].body);
        expect(body.createRule).toBe(false);
      });
    });

    it('ON shows intent and GL account selectors', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      await user.click(toggle);

      await waitFor(() => {
        expect(screen.getByTestId('intent-select')).toBeInTheDocument();
      });
      expect(screen.getByTestId('gl-account-select')).toBeInTheDocument();
    });

    it('ON blocks submit if intent or GL account is missing', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      await user.click(toggle);

      const saveBtn = screen.getByRole('button', { name: /Save entity and create rule/i });
      expect(saveBtn).toBeDisabled();
    });

    it('ON sends createRule:true with intent and GL account', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      await user.click(toggle);

      const intentSelect = screen.getByTestId('intent-select');
      await user.selectOptions(intentSelect, 'OPERATING_EXPENSE');

      await user.selectOptions(screen.getByTestId('rule-direction-select'), 'debit');
      const glSelect = screen.getByTestId('gl-account-select');
      await user.selectOptions(glSelect, '4010');

      await user.click(screen.getByRole('button', { name: /Save entity and create rule/i }));

      await waitFor(() => {
        const call = mockFetch.mock.calls.find(
          (c: any) => c[0].includes('classify-entity'),
        );
        expect(call).toBeDefined();
        const body = JSON.parse(call[1].body);
        expect(body.createRule).toBe(true);
        expect(body.intent).toBe('OPERATING_EXPENSE');
        expect(body.glAccountCode).toBe('4010');
      });
    });

    it('role and intent remain independent (no coupling)', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      await user.click(toggle);

      await user.selectOptions(screen.getByTestId('rule-direction-select'), 'debit');
      await user.selectOptions(screen.getByTestId('intent-select'), 'LOAN_PAYMENT');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4010');

      await user.click(screen.getByRole('button', { name: /Save entity and create rule/i }));

      await waitFor(() => {
        const call = mockFetch.mock.calls.find(
          (c: any) => c[0].includes('classify-entity'),
        );
        expect(call).toBeDefined();
        const body = JSON.parse(call[1].body);
        // Role stays PROVEEDOR, not overwritten by LOAN_PAYMENT intent
        expect(body.role).toBe('PROVEEDOR');
        expect(body.intent).toBe('LOAN_PAYMENT');
      });
    });

    it('GASTO_OPERATIVO and INGRESO are not in the role selector', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const roleSelect = screen.getAllByTestId('role-select')[0];
      const options = Array.from(roleSelect.querySelectorAll('option')).map((o: any) => o.value);
      expect(options).not.toContain('GASTO_OPERATIVO');
      expect(options).not.toContain('INGRESO');
      expect(options).not.toContain('IGNORADA');
    });

    it('409 conflict is shown without closing the modal', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate], { classifyStatus: 409 });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      await user.click(toggle);
      await user.selectOptions(screen.getByTestId('rule-direction-select'), 'debit');
      await user.selectOptions(screen.getByTestId('intent-select'), 'OPERATING_EXPENSE');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4010');

      await user.click(screen.getByRole('button', { name: /Save entity and create rule/i }));

      await waitFor(() => {
        expect(screen.getByText('This entity already has a rule for this intent with a different GL account.')).toBeInTheDocument();
        expect(screen.queryByText(/CONFLICT:/i)).not.toBeInTheDocument();
      });

      // Modal is still open — we can still interact
      expect(screen.getByTestId('create-rule-toggle')).toBeInTheDocument();
    });

    it('success OFF saves entity only', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      await user.click(screen.getByRole('button', { name: /Save entity/i }));

      await screen.findByText('Relationship saved; accounting pending.');
    });

    it('success ON saves entity and creates rule', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate], { classifyResponse: { success: true, ruleCreated: true } });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'PROVEEDOR');

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      await user.click(toggle);
      await user.selectOptions(screen.getByTestId('rule-direction-select'), 'debit');
      await user.selectOptions(screen.getByTestId('intent-select'), 'OPERATING_EXPENSE');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4010');

      await user.click(screen.getByRole('button', { name: /Save entity and create rule/i }));

      await screen.findByText('Rule created; accounting pending.');
      expect(screen.getByTestId('deck-empty-state')).toBeInTheDocument();
      expect(screen.queryByTestId('pending-count')).not.toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([url]) => /apply|simulate/.test(url))).toHaveLength(0);
    });

    it('FR-7: existing-role suggestion button is disabled when toggle ON without intent/account', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], {
        suggestRoleResponse: {
          suggestedRole: 'PROVEEDOR',
          confidence: 0.92,
          explanation: 'Supplier pattern match',
        },
      });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await user.click(screen.getByRole('button', { name: /Suggest role/i }));

      await waitFor(() => {
        expect(screen.getByText('Suggestion: Proveedor')).toBeInTheDocument();
      });

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      await user.click(toggle);

      const acceptBtn = screen.getByRole('button', { name: 'Save classification and rule draft (inactive)' });
      expect(acceptBtn).toBeDisabled();
    });

    it('FR-7: new-role suggestion button is disabled when toggle ON without intent/account', async () => {
      vi.useRealTimers();
      const user = userEvent.setup();
      setupFetch([debitCandidate], {
        suggestRoleResponse: {
          suggestedRole: 'PROVEEDOR',
          confidence: 0.92,
          explanation: 'Supplier pattern match',
          isNewRole: true,
        },
      });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });

      await selectRole(user, 0, 'OTRO');

      const textarea = await screen.findByPlaceholderText('Describe what this entity is...');
      await user.type(textarea, 'pays invoices monthly');

      await user.click(screen.getByRole('button', { name: /Suggest role/i }));

      await waitFor(() => {
        expect(screen.getByText(/Suggested new role/i)).toBeInTheDocument();
      });

      const toggle = screen.getByTestId<HTMLInputElement>('create-rule-toggle');
      await user.click(toggle);

      const useBtn = screen.getByRole('button', { name: 'Save classification and rule draft (inactive)' });
      expect(useBtn).toBeDisabled();
    });
  });

  describe('E1 — saved relationships retain pending candidates and reset on reopen', () => {
    it('after saving a candidate it remains pending, no duplicate HTTP save, and reopen resets', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      const { rerender } = render(
        <EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />,
      );

      // 1) candidate visible before saving
      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });
      expect(screen.getAllByTestId('manual-select-btn')).toHaveLength(1);

      // 2) successful save
      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByRole('button', { name: /Save entity/i }));
      await screen.findByText('Relationship saved; accounting pending.');
      expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      expect(screen.getByTestId('pending-count')).toHaveTextContent('1');

      // 3) no repeated save affordance until a deliberate new action
      expect(screen.queryByTestId('manual-select-btn')).not.toBeInTheDocument();

      // 4) the same candidate was POSTed exactly once (no duplicate HTTP save)
      const classifyCalls = mockFetch.mock.calls.filter(
        ([u, r]) =>
          typeof u === 'string' &&
          u.includes('/api/learning/classify-entity') &&
          (r as RequestInit | undefined)?.method === 'POST',
      );
      expect(classifyCalls).toHaveLength(1);

      // 5) close and reopen reloads eligible pending candidates
      rerender(<EntityOnboardingModal isOpen={false} onClose={vi.fn()} companyId="comp_1" />);
      rerender(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });
      expect(screen.getAllByTestId('manual-select-btn')).toHaveLength(1);
    });

    it('duplicate guard: continuing the flow after a successful save does not re-POST the entity', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch([debitCandidate]);
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await waitFor(() => {
        expect(screen.getByText('DEBIT ENTITY')).toBeInTheDocument();
      });
      await selectRole(user, 0, 'PROVEEDOR');
      await user.click(screen.getByRole('button', { name: /Save entity/i }));
      await screen.findByText('Relationship saved; accounting pending.');
      expect(screen.queryByRole('button', { name: /Save entity/i })).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Edit relationship' }));
      expect(screen.getByTestId('role-select')).toHaveValue('PROVEEDOR');
      expect(screen.getByTestId('create-rule-toggle')).not.toBeChecked();
      await user.click(screen.getByRole('button', { name: 'Cancel' }));
      await screen.findByText('Relationship saved; accounting pending.');

      const classifyCalls = mockFetch.mock.calls.filter(
        ([u, r]) =>
          typeof u === 'string' &&
          u.includes('/api/learning/classify-entity') &&
          (r as RequestInit | undefined)?.method === 'POST',
      );
      expect(classifyCalls).toHaveLength(1);
    });
  });

  describe('BR-04 Phase 3C — per-group remembered meaning (A–K)', () => {
    const accountsFixture = [
      { id: 'gl_loan', code: '2040', name: 'Auto Loan', isActive: true },
      { id: 'gl_ins', code: '6050', name: 'Insurance Expense', isActive: true },
    ];
    const loanGroupId = JSON.stringify(['ent_toyota', 'ba_main', 'debit', 'PAYMENT TO TOYOTA LOAN']);
    const insGroupId = JSON.stringify(['ent_toyota', 'ba_main', 'debit', 'PAYMENT TO TOYOTA INSURANCE']);
    const otherGroupId = JSON.stringify(['ent_toyota', 'ba_main', 'debit', 'PAYMENT TO TOYOTA PARTS']);

    const baseLoanGroup = {
      id: loanGroupId,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'PAYMENT TO TOYOTA LOAN',
      concept: null,
      occurrences: 1,
      amountCents: -45000,
      complete: true,
      members: [{ transactionId: 'tx_loan_1', description: 'PAYMENT TO TOYOTA LOAN', date: '2025-04-10', amountCents: -45000 }],
    };

    const baseInsGroup = {
      id: insGroupId,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'PAYMENT TO TOYOTA INSURANCE',
      concept: null,
      occurrences: 1,
      amountCents: -21000,
      complete: true,
      members: [{ transactionId: 'tx_ins_1', description: 'PAYMENT TO TOYOTA INSURANCE', date: '2025-04-11', amountCents: -21000 }],
    };

    const baseOtherGroup = {
      id: otherGroupId,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'PAYMENT TO TOYOTA PARTS',
      concept: null,
      occurrences: 1,
      amountCents: -8500,
      complete: true,
      members: [{ transactionId: 'tx_parts_1', description: 'PAYMENT TO TOYOTA PARTS', date: '2025-04-12', amountCents: -8500 }],
    };

    const loanMeaning = {
      itemId: 'mem_loan',
      behaviorId: 'bhv_v1_loan',
      intent: 'LOAN_PAYMENT',
      direction: 'debit',
      scope: { level: 'bank_account', bankAccountId: 'ba_main' },
      criteria: [{ field: 'description', operator: 'contains', value: 'LOAN' }],
      glAccountId: 'gl_loan',
      evidence: { transactionIds: ['tx_prev_loan'], observedDescriptions: ['PAYMENT TO TOYOTA LOAN MAR'] },
      authorization: { kind: 'human_meaning_confirmation', confirmedBy: 'user_admin', confirmedAt: '2025-03-15T10:00:00Z' },
      confidence: 'certain',
    };

    const insMeaning = {
      itemId: 'mem_ins',
      behaviorId: 'bhv_v1_ins',
      intent: 'OPERATING_EXPENSE',
      direction: 'debit',
      scope: { level: 'company', bankAccountId: null },
      criteria: [{ field: 'description', operator: 'contains', value: 'INSURANCE' }],
      glAccountId: 'gl_ins',
      evidence: { transactionIds: ['tx_prev_ins'], observedDescriptions: ['PAYMENT TO TOYOTA INSURANCE MAR'] },
      authorization: { kind: 'human_meaning_confirmation', confirmedBy: 'user_admin', confirmedAt: '2025-03-16T10:00:00Z' },
      confidence: 'certain',
    };

    it('A, G, H, I: renders two distinct FOUND_CONFIRMED groups independently (ignoring aggregate MULTIPLE_CANDIDATES) with zero write calls', async () => {
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'Toyota',
            occurrences: 2,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN', 'PAYMENT TO TOYOTA INSURANCE'],
            // One group still awaits a meaning decision (NOT_FOUND): the card must remain
            // in the deck, while the two confirmed groups keep their independent panels.
            movementGroups: [baseLoanGroup, baseInsGroup, baseOtherGroup],
            identityMeaning: {
              identity: { status: 'CONFIRMED', entityId: 'ent_toyota', source: 'user' },
              meaning: { status: 'PENDING', glAccountId: null, direction: null, confidence: null, itemId: null },
            },
            behaviorMeaning: { status: 'MULTIPLE_CANDIDATES', candidates: [loanMeaning, insMeaning] },
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'FOUND_CONFIRMED', meaning: loanMeaning },
              [insGroupId]: { status: 'FOUND_CONFIRMED', meaning: insMeaning },
              [otherGroupId]: { status: 'NOT_FOUND' },
            },
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await openReviewDetails();
      const panels = await screen.findAllByTestId('group-behavior-meaning');
      expect(panels).toHaveLength(2);

      const loanPanel = panels.find((el) => el.getAttribute('data-group-id') === loanGroupId)!;
      const insPanel = panels.find((el) => el.getAttribute('data-group-id') === insGroupId)!;
      expect(loanPanel).toBeTruthy();
      expect(insPanel).toBeTruthy();

      expect(loanPanel).toHaveAttribute('data-status', 'FOUND_CONFIRMED');
      expect(within(loanPanel).getByText(/2040 — Auto Loan/)).toBeInTheDocument();
      expect(within(loanPanel).getByText(/PAYMENT TO TOYOTA LOAN MAR/)).toBeInTheDocument();
      expect(within(loanPanel).getByText(/Not posted or applied automatically/i)).toBeInTheDocument();
      expect(within(loanPanel).queryByText(/6050 — Insurance Expense/)).not.toBeInTheDocument();

      expect(insPanel).toHaveAttribute('data-status', 'FOUND_CONFIRMED');
      expect(within(insPanel).getByText(/6050 — Insurance Expense/)).toBeInTheDocument();
      expect(within(insPanel).getByText(/PAYMENT TO TOYOTA INSURANCE MAR/)).toBeInTheDocument();
      expect(within(insPanel).queryByText(/2040 — Auto Loan/)).not.toBeInTheDocument();

      expect(mockFetch.mock.calls.filter(([, req]) => req?.method && req.method !== 'GET')).toHaveLength(0);
      expect(screen.queryByRole('button', { name: /apply|activar|contabilizar/i })).not.toBeInTheDocument();
    });

    it('B & G: confirmed group + group without knowledge (NOT_FOUND or omitted) never shares confirmation', async () => {
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'Toyota',
            occurrences: 2,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN', 'PAYMENT TO TOYOTA PARTS'],
            movementGroups: [baseLoanGroup, baseOtherGroup],
            behaviorMeaning: { status: 'FOUND_CONFIRMED', meaning: loanMeaning },
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'FOUND_CONFIRMED', meaning: loanMeaning },
            },
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await openReviewDetails();
      const panels = await screen.findAllByTestId('group-behavior-meaning');
      expect(panels).toHaveLength(1);
      expect(panels[0]).toHaveAttribute('data-group-id', loanGroupId);
      expect(panels[0]).toHaveAttribute('data-status', 'FOUND_CONFIRMED');

      const pendingPanels = screen.getAllByTestId('group-behavior-pending');
      expect(pendingPanels.some((el) => el.getAttribute('data-group-id') === otherGroupId)).toBe(true);
    });

    it('C: single group with MULTIPLE_CANDIDATES displays options without selecting one automatically', async () => {
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'Toyota',
            occurrences: 1,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN'],
            movementGroups: [baseLoanGroup],
            behaviorMeaning: { status: 'MULTIPLE_CANDIDATES', candidates: [loanMeaning, insMeaning] },
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'MULTIPLE_CANDIDATES', candidates: [loanMeaning, insMeaning] },
            },
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await openReviewDetails();
      const panel = await screen.findByTestId('group-behavior-meaning');
      expect(panel).toHaveAttribute('data-status', 'MULTIPLE_CANDIDATES');
      expect(within(panel).getByText(/2040 — Auto Loan/)).toBeInTheDocument();
      expect(within(panel).getByText(/6050 — Insurance Expense/)).toBeInTheDocument();
      expect(within(panel).queryByText(/Confirmed meaning for this group/i)).not.toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([, req]) => req?.method && req.method !== 'GET')).toHaveLength(0);
    });

    it('D: FOUND_TENTATIVE renders as provisional knowledge without human confirmation wording', async () => {
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'Toyota',
            occurrences: 1,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN'],
            movementGroups: [baseLoanGroup],
            behaviorMeaning: { status: 'FOUND_TENTATIVE', meaning: { ...loanMeaning, confidence: 'tentative' } },
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'FOUND_TENTATIVE', meaning: { ...loanMeaning, confidence: 'tentative' } },
            },
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await openReviewDetails();
      const panel = await screen.findByTestId('group-behavior-meaning');
      expect(panel).toHaveAttribute('data-status', 'FOUND_TENTATIVE');
      expect(within(panel).getByText(/Provisional knowledge for this group/i)).toBeInTheDocument();
      expect(within(panel).getByText(/2040 — Auto Loan/)).toBeInTheDocument();
      expect(within(panel).queryByText(/Confirmed meaning for this group/i)).not.toBeInTheDocument();
      expect(within(panel).queryByText(/confirmed by a person/i)).not.toBeInTheDocument();
    });

    it('E: CONFLICT displays warning requiring review and renders NO winning GL account', async () => {
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'Toyota',
            occurrences: 1,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN'],
            movementGroups: [baseLoanGroup],
            behaviorMeaning: { status: 'CONFLICT', conflictingItemIds: ['mem_1', 'mem_2'], reason: 'Conflicting records' },
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'CONFLICT', conflictingItemIds: ['mem_1', 'mem_2'], reason: 'Conflicting records' },
            },
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await openReviewDetails();
      const panel = await screen.findByTestId('group-behavior-meaning');
      expect(panel).toHaveAttribute('data-status', 'CONFLICT');
      expect(within(panel).getByText(/Knowledge conflict requiring review/i)).toBeInTheDocument();
      expect(within(panel).queryByText(/2040 — Auto Loan/)).not.toBeInTheDocument();
      expect(within(panel).queryByText(/6050 — Insurance Expense/)).not.toBeInTheDocument();
    });

    it('F: NOT_FOUND preserves previous pending experience with no remembered meaning panels', async () => {
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'Toyota',
            occurrences: 1,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN'],
            movementGroups: [baseLoanGroup],
            behaviorMeaning: { status: 'NOT_FOUND' },
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'NOT_FOUND' },
            },
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await screen.findByText('Toyota');
      expect(screen.queryByTestId('group-behavior-meaning')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-behavior-pending')).not.toBeInTheDocument();
      expect(screen.getByTestId('pre-classify-btn')).toBeInTheDocument();
      expect(screen.getByTestId('manual-select-btn')).toBeInTheDocument();
    });

    it('J & I: BR-03 keeps createRule toggle unchecked by default and saves inactive rules without activating them', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'Toyota',
            occurrences: 1,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN'],
            // A pending sibling group keeps the card in the deck (the server would
            // otherwise resolve this all-confirmed candidate out of the review flow)
            // while the loan group keeps its FOUND_CONFIRMED panel under test.
            movementGroups: [baseLoanGroup, baseOtherGroup],
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'FOUND_CONFIRMED', meaning: loanMeaning },
              [otherGroupId]: { status: 'NOT_FOUND' },
            },
          },
        ],
        {
          accounts: accountsFixture,
          classifyResponse: {
            role: 'PROVEEDOR',
            ruleCreated: true,
            ruleState: 'created-inactive',
            requiresReview: false,
          },
        },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);
      await openReviewDetails();
      expect(mockFetch.mock.calls.filter(([, req]) => req?.method === 'POST')).toHaveLength(0);

      await selectRole(user, 0, 'PROVEEDOR');
      const toggle = screen.getByTestId('create-rule-toggle') as HTMLInputElement;
      expect(toggle.checked).toBe(false);

      await user.click(toggle);
      await user.selectOptions(screen.getByTestId('intent-select'), 'LOAN_PAYMENT');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '2040');
      await user.click(screen.getByRole('button', { name: /Save entity and create rule/i }));

      await waitFor(() => {
        const postCall = mockFetch.mock.calls.find(
          ([u, req]) => String(u).includes('/api/learning/classify-entity') && req?.method === 'POST',
        );
        expect(postCall).toBeTruthy();
        expect(JSON.parse(String(postCall![1]?.body))).toMatchObject({
          entityId: 'ent_toyota',
          pattern: 'Toyota',
          role: 'PROVEEDOR',
          createRule: true,
          intent: 'LOAN_PAYMENT',
          glAccountCode: '2040',
        });
      });
      expect(await screen.findByText(/Rule created; accounting pending/i)).toBeInTheDocument();
    });

    it('K: renders complete ES translations from src/i18n/locales/es.ts without raw keys and validates ES/EN parity', async () => {
      const keys = [
        'behaviorMemoryConfirmedTitle',
        'behaviorMemoryConfirmedHint',
        'behaviorMemoryTentativeTitle',
        'behaviorMemoryTentativeHint',
        'behaviorMemoryMultipleTitle',
        'behaviorMemoryMultipleHint',
        'behaviorMemoryConflictTitle',
        'behaviorMemoryConflictHint',
        'behaviorMemoryPendingLabel',
        'behaviorMemoryAccount',
        'behaviorMemoryIntent',
        'behaviorMemoryScope',
        'behaviorMemoryScopeCompany',
        'behaviorMemoryScopeBankAccount',
        'behaviorMemoryCriteria',
        'behaviorMemoryEvidence',
        'reviewDetails',
      ] as const;
      for (const key of keys) {
        expect(typeof (es.learning as Record<string, unknown>)[key]).toBe('string');
        expect(typeof (en.learning as Record<string, unknown>)[key]).toBe('string');
      }

      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'Toyota',
            occurrences: 3,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN', 'PAYMENT TO TOYOTA INSURANCE'],
            movementGroups: [baseLoanGroup, baseInsGroup, baseOtherGroup],
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'FOUND_CONFIRMED', meaning: loanMeaning },
              [insGroupId]: { status: 'FOUND_TENTATIVE', meaning: { ...insMeaning, confidence: 'tentative' } },
              [otherGroupId]: { status: 'CONFLICT', conflictingItemIds: ['m1', 'm2'], reason: 'conflict' },
            },
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="comp_1" />);

      await openReviewDetails();
      const panels = await screen.findAllByTestId('group-behavior-meaning');
      expect(panels).toHaveLength(3);
      expect(screen.getByText(/Significado confirmado para este grupo/i)).toBeInTheDocument();
      expect(screen.getByText(/Conocimiento provisional para este grupo/i)).toBeInTheDocument();
      expect(screen.getByText(/Conflicto de conocimiento que requiere revisión/i)).toBeInTheDocument();
      expect(screen.queryByText(/learning\.behaviorMemory/)).not.toBeInTheDocument();
    });
  });

  describe('Unified movement review, remember-meaning & free rule toggle (B–G, J)', () => {
    const accountsFixture = [
      { id: 'gl_loan', code: '2040', name: 'Auto Loan', isActive: true },
    ];
    const loanGroupId = JSON.stringify(['ent_toyota', 'ba_main', 'debit', 'PAYMENT TO TOYOTA LOAN']);
    const otherGroupId = JSON.stringify(['ent_toyota', 'ba_main', 'debit', 'PAYMENT TO TOYOTA PARTS']);

    const completeLoanGroup = {
      id: loanGroupId,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'PAYMENT TO TOYOTA LOAN',
      concept: null,
      occurrences: 2,
      amountCents: -90000,
      complete: true,
      members: [
        { transactionId: 'tx_loan_1', description: 'PAYMENT TO TOYOTA LOAN', date: '2025-04-10', amountCents: -45000 },
        { transactionId: 'tx_loan_2', description: 'PAYMENT TO TOYOTA LOAN', date: '2025-04-17', amountCents: -45000 },
      ],
    };

    const secondCompleteGroup = {
      id: otherGroupId,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'PAYMENT TO TOYOTA PARTS',
      concept: null,
      occurrences: 2,
      amountCents: -17000,
      complete: true,
      members: [
        { transactionId: 'tx_parts_1', description: 'PAYMENT TO TOYOTA PARTS', date: '2025-04-12', amountCents: -8500 },
        { transactionId: 'tx_parts_2', description: 'PAYMENT TO TOYOTA PARTS', date: '2025-04-19', amountCents: -8500 },
      ],
    };

    it('B & C: confirms and persists meaning via POST /api/company-knowledge/confirm-meaning without creating rules or journal entries', async () => {
      vi.useRealTimers();
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'TOYOTA MOTOR',
            occurrences: 4,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN'],
            movementGroups: [completeLoanGroup],
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      fireEvent.click(await screen.findByTestId('manual-select-btn'));
      fireEvent.change(screen.getByTestId('role-select'), { target: { value: 'PROVEEDOR' } });
      fireEvent.click(screen.getByTestId('flip-to-back-btn'));
      fireEvent.click(screen.getAllByTestId('movement-group')[0]);
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));
      fireEvent.click(screen.getByTestId('create-rule-toggle'));
      fireEvent.change(screen.getByTestId('intent-select'), { target: { value: 'LOAN_PAYMENT' } });
      fireEvent.change(screen.getByTestId('gl-account-select'), { target: { value: '2040' } });

      // Missing confirmation checkbox -> button disabled and guidance hint visible
      const rememberBtn = screen.getByTestId('remember-meaning-btn-ent_toyota');
      expect(rememberBtn).toBeDisabled();
      expect(screen.getByTestId('remember-meaning-hint-ent_toyota')).toHaveTextContent(
        en.learning.meaningMissingRequirements,
      );

      // Checking meaning enables the button
      fireEvent.click(screen.getByRole('checkbox', { name: /Confirm meaning for this group/ }));
      expect(rememberBtn).toBeEnabled();

      mockFetch.mockClear();
      fireEvent.click(rememberBtn);

      await waitFor(() => {
        const confirmCalls = mockFetch.mock.calls.filter(([url]) =>
          String(url).includes('/api/company-knowledge/confirm-meaning'),
        );
        expect(confirmCalls).toHaveLength(1);
      });

      const [, init] = mockFetch.mock.calls.find(([url]) =>
        String(url).includes('/api/company-knowledge/confirm-meaning'),
      )!;
      expect(init?.method).toBe('POST');
      expect((init?.headers as Record<string, string>)['x-company-id']).toBe('demo');

      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        entityId: 'ent_toyota',
        direction: 'debit',
        intent: 'LOAN_PAYMENT',
        scope: { level: 'bank_account', bankAccountId: 'ba_main' },
        criteria: [{ field: 'description', operator: 'equals', value: 'PAYMENT TO TOYOTA LOAN' }],
        glAccountId: 'gl_loan',
        evidence: {
          transactionIds: ['tx_loan_1', 'tx_loan_2'],
          observedDescriptions: ['PAYMENT TO TOYOTA LOAN'],
          movementGroupId: loanGroupId,
        },
      });

      await waitFor(() => {
        expect(mockToast.success).toHaveBeenCalledWith(en.learning.meaningRememberedSuccess);
      });

      // Zero side effects on rules, classify-entity, or transactions
      const forbiddenCalls = mockFetch.mock.calls.filter(([url]) => {
        const s = String(url);
        return (
          s.includes('/api/learning/rules') ||
          s.includes('/api/bank-rules') ||
          s.includes('/api/learning/classify-entity') ||
          s.includes('/api/transactions')
        );
      });
      expect(forbiddenCalls).toHaveLength(0);
    });

    it('D, F, G: preserves selected reviewed group when returning from prepared rule builder without activating rules', async () => {
      vi.useRealTimers();
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'TOYOTA MOTOR',
            occurrences: 4,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN', 'PAYMENT TO TOYOTA PARTS'],
            movementGroups: [completeLoanGroup, secondCompleteGroup],
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      fireEvent.click(await screen.findByTestId('manual-select-btn'));
      fireEvent.click(screen.getByTestId('flip-to-back-btn'));
      const groups = screen.getAllByTestId('movement-group');
      fireEvent.click(groups[1]);
      expect(screen.getByTestId('selected-movement-evidence')).toHaveTextContent('tx_parts_1');
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));

      // Fase 2: the reviewed group's decision is saved first, then "Preparar regla" is offered
      fireEvent.change(screen.getByTestId('role-select'), { target: { value: 'PROVEEDOR' } });
      fireEvent.click(screen.getByTestId('create-rule-toggle'));
      fireEvent.change(screen.getByTestId('intent-select'), { target: { value: 'LOAN_PAYMENT' } });
      fireEvent.change(screen.getByTestId('gl-account-select'), { target: { value: '2040' } });
      fireEvent.click(screen.getByRole('checkbox', { name: /Confirm meaning for this group/ }));
      fireEvent.click(screen.getByTestId('remember-meaning-btn-ent_toyota'));
      fireEvent.click(await screen.findByRole('button', { name: 'Prepare rule' }));
      expect(screen.getByTestId('reviewed-rule')).toHaveAttribute('data-group-id', otherGroupId);
      expect(screen.queryByTestId('free-rule-builder-panel')).not.toBeInTheDocument();

      fireEvent.click(screen.getByTestId('back-from-prepared-rule-btn'));
      expect(screen.queryByTestId('reviewed-rule')).not.toBeInTheDocument();
      expect(screen.getByTestId('front-active-group-bar')).toHaveTextContent('PAYMENT TO TOYOTA PARTS');

      const writeRuleCalls = mockFetch.mock.calls.filter(([url, req]) => {
        const s = String(url);
        return (s.includes('/api/bank-rules') || s.includes('apply-all')) && req?.method === 'PUT';
      });
      expect(writeRuleCalls).toHaveLength(0);
    });

    it('E: toggles single free-text ConversationalRuleBuilder even with empty candidates and returns cleanly', async () => {
      vi.useRealTimers();
      setupFetch([]);

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      await waitFor(() => {
        expect(screen.getByTestId('open-free-rule-builder-btn')).toBeInTheDocument();
      });

      expect(screen.queryByTestId('free-rule-builder-panel')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('open-free-rule-builder-btn'));

      await waitFor(() => {
        expect(screen.getAllByTestId('free-rule-builder-panel')).toHaveLength(1);
      });
      expect(screen.queryByTestId('reviewed-rule')).not.toBeInTheDocument();
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/ai-rules/scan?companyId=demo'))).toBe(true);

      fireEvent.click(screen.getByTestId('back-to-review-movements-btn'));
      expect(screen.queryByTestId('free-rule-builder-panel')).not.toBeInTheDocument();
      expect(screen.getByTestId('open-free-rule-builder-btn')).toBeInTheDocument();
    });

    it('J: maintains complete ES/EN i18n parity for all unified review keys', () => {
      expect(typeof es.learning.reviewMovementsTitle).toBe('string');
      expect(typeof en.learning.reviewMovementsTitle).toBe('string');
      expect(es.learning.reviewMovementsTitle).not.toBe('');
      expect(en.learning.reviewMovementsTitle).not.toBe('');
      expect(es.learning.reviewMovementsTitle).not.toBe(en.learning.reviewMovementsTitle);

      const learningKeys = [
        'reviewMovementsTitle',
        'reviewMovementsDesc',
        'freeRuleModeAction',
        'backToReviewMovements',
        'rememberMeaningAction',
        'rememberingMeaning',
        'meaningRememberedSuccess',
        'meaningRememberFailed',
        'meaningMissingRequirements',
      ] as const;

      for (const k of learningKeys) {
        expect(typeof es.learning[k]).toBe('string');
        expect(typeof en.learning[k]).toBe('string');
        expect(es.learning[k].trim()).not.toBe('');
        expect(en.learning[k].trim()).not.toBe('');
        expect(es.learning[k]).not.toBe(en.learning[k]);
      }
    });
  });

  describe('OpenRouter reasoning-limit and model-rejection recovery in modal', () => {
    const accountsFixture = [
      { id: 'gl_loan', code: '2040', name: 'Auto Loan', isActive: true },
    ];
    const loanGroupId = JSON.stringify(['ent_toyota', 'ba_main', 'debit', 'PAYMENT TO TOYOTA LOAN']);
    const completeLoanGroup = {
      id: loanGroupId,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'PAYMENT TO TOYOTA LOAN',
      concept: null,
      occurrences: 1,
      amountCents: -45000,
      complete: true,
      members: [
        { transactionId: 'tx_loan_1', description: 'PAYMENT TO TOYOTA LOAN', date: '2025-04-10', amountCents: -45000 },
      ],
    };
    const confirmedMeaning = {
      itemId: 'mem_loan',
      behaviorId: 'bhv_v1_loan',
      intent: 'LOAN_PAYMENT',
      direction: 'debit',
      scope: { level: 'bank_account', bankAccountId: 'ba_main' },
      criteria: [{ field: 'description', operator: 'contains', value: 'LOAN' }],
      glAccountId: 'gl_loan',
      evidence: { transactionIds: ['tx_prev'], observedDescriptions: ['PAYMENT TO TOYOTA LOAN'] },
      confidence: 'certain',
    };

    const pendingPartsGroup = {
      id: JSON.stringify(['ent_toyota', 'ba_main', 'debit', 'PAYMENT TO TOYOTA PARTS']),
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'PAYMENT TO TOYOTA PARTS',
      concept: null,
      occurrences: 1,
      amountCents: -8500,
      complete: true,
      members: [{ transactionId: 'tx_parts_1', description: 'PAYMENT TO TOYOTA PARTS', date: '2025-04-12', amountCents: -8500 }],
    };

    it('shows effective model on reasoning exhaustion, preserves movements/identity/knowledge, and allows manual continuation', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_toyota',
            resolvedEntityId: 'ent_toyota',
            identityStatus: 'KNOWN',
            canonicalName: 'TOYOTA MOTOR',
            occurrences: 2,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['PAYMENT TO TOYOTA LOAN'],
            // A pending sibling group keeps the card in the deck (the server would
            // otherwise resolve this all-confirmed candidate out of the review flow)
            // while the confirmed loan meaning under test still renders.
            movementGroups: [completeLoanGroup, pendingPartsGroup],
            behaviorMeaningByGroupId: {
              [loanGroupId]: { status: 'FOUND_CONFIRMED', meaning: confirmedMeaning },
              [pendingPartsGroup.id]: { status: 'NOT_FOUND' },
            },
          },
        ],
        {
          accounts: accountsFixture,
          suggestRoleStatus: 502,
          suggestRoleErrorResponse: {
            code: 'AI_OUTPUT_LIMIT_REACHED',
            error: 'The model consumed its output budget on internal reasoning without returning a usable suggestion.',
            diagnostics: {
              model: 'liquid/lfm-3-1.7b:free',
              finishReason: 'length',
              completionTokens: 1024,
              reasoningTokens: 1024,
              reasoningExhausted: true,
            },
          },
        },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      // Inspect movements and select group before requesting AI suggestion
      fireEvent.click(await screen.findByTestId('flip-to-back-btn'));
      fireEvent.click(screen.getAllByTestId('movement-group')[0]);
      expect(screen.getByTestId('selected-movement-evidence')).toHaveTextContent('tx_loan_1');
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));
      await openReviewDetails();
      expect(screen.getByTestId('group-behavior-meaning')).toBeInTheDocument();

      mockFetch.mockClear();
      fireEvent.click(screen.getByTestId('pre-classify-btn'));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('liquid/lfm-3-1.7b:free');
      expect(alert).toHaveTextContent(/razonamiento/i);

      // Single suggest-role request, zero automatic retries or confirmations
      const suggestCalls = mockFetch.mock.calls.filter(([url]) => String(url).includes('/api/learning/suggest-role'));
      expect(suggestCalls).toHaveLength(1);
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/classify-entity'))).toBe(false);
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/confirm-identity'))).toBe(false);

      // Preserves identity, selected group, and remembered meaning
      expect(screen.getByText('TOYOTA MOTOR')).toBeInTheDocument();
      expect(screen.getByTestId('group-behavior-meaning')).toBeInTheDocument();

      // User can continue manually without losing state
      fireEvent.click(screen.getByTestId('manual-select-btn'));
      expect(screen.getByTestId('role-select')).toBeInTheDocument();
    });

    it('reports rejected/unavailable OpenRouter model clearly without automatic confirmation', async () => {
      vi.useRealTimers();
      languageState.language = 'en';
      setupFetch([debitCandidate], {
        suggestRoleStatus: 502,
        suggestRoleErrorResponse: {
          code: 'AI_PROVIDER_REQUEST_REJECTED',
          error: 'OpenRouter could not fulfill the request with the configured model or parameters.',
          diagnostics: { model: 'liquid/missing:free', finishReason: null },
        },
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      mockFetch.mockClear();
      fireEvent.click(await screen.findByTestId('pre-classify-btn'));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('liquid/missing:free');
      expect(alert).toHaveTextContent(/OpenRouter/i);
      expect(screen.getByRole('button', { name: 'Review AI settings' })).toBeEnabled();
      expect(screen.getByTestId('manual-select-btn')).toBeEnabled();
      expect(mockFetch.mock.calls.filter(([url]) => String(url).includes('/api/learning/suggest-role'))).toHaveLength(1);
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/classify-entity'))).toBe(false);
    });
  });

  describe('Per-group movement interpretation in modal (Casos A–F)', () => {
    const accountsFixture = [
      { id: 'gl_loan', code: '2040', name: 'Obligaciones', isActive: true },
    ];
    const recurringGroupId = JSON.stringify(['ent_synth', 'ba_main', 'debit', 'ACH MONTHLY TRANSFER']);
    const otherGroupId = JSON.stringify(['ent_synth', 'ba_main', 'debit', 'POS SERVICE CHARGE']);

    const recurringGroup = {
      id: recurringGroupId,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'ACH MONTHLY TRANSFER',
      concept: null,
      occurrences: 4,
      amountCents: -200000,
      complete: true,
      members: [
        { transactionId: 'tx-m1', description: 'ACH MONTHLY TRANSFER', date: '2025-01-10', amountCents: -50000 },
        { transactionId: 'tx-m2', description: 'ACH MONTHLY TRANSFER', date: '2025-02-10', amountCents: -50000 },
        { transactionId: 'tx-m3', description: 'ACH MONTHLY TRANSFER', date: '2025-03-10', amountCents: -50000 },
        { transactionId: 'tx-m4', description: 'ACH MONTHLY TRANSFER', date: '2025-04-10', amountCents: -50000 },
      ],
    };

    const irregularGroup = {
      id: otherGroupId,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description: 'POS SERVICE CHARGE',
      concept: null,
      occurrences: 2,
      amountCents: -23000,
      complete: true,
      members: [
        { transactionId: 'tx-p1', description: 'POS SERVICE CHARGE', date: '2025-02-03', amountCents: -8000 },
        { transactionId: 'tx-p2', description: 'POS SERVICE CHARGE', date: '2025-06-19', amountCents: -15000 },
      ],
    };

    it('Casos A, B, C, D, F: sends movementGroups + confirmedGroupMeanings and renders separate per-group interpretations with zero financial writes', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_synth',
            resolvedEntityId: 'ent_synth',
            identityStatus: 'KNOWN',
            canonicalName: 'SYNTHETIC PARTNER',
            occurrences: 6,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['ACH MONTHLY TRANSFER', 'POS SERVICE CHARGE'],
            movementGroups: [recurringGroup, irregularGroup],
            behaviorMeaningByGroupId: {
              [recurringGroupId]: {
                status: 'FOUND_CONFIRMED',
                meaning: {
                  itemId: 'mem_rec',
                  behaviorId: 'bhv_rec',
                  intent: 'LOAN_PAYMENT',
                  direction: 'debit',
                  scope: { level: 'bank_account', bankAccountId: 'ba_main' },
                  criteria: [{ field: 'description', operator: 'equals', value: 'ACH MONTHLY TRANSFER' }],
                  glAccountId: 'gl_loan',
                  evidence: { transactionIds: ['tx-prev'], observedDescriptions: ['ACH MONTHLY TRANSFER'] },
                  confidence: 'certain',
                },
              },
              [otherGroupId]: { status: 'NOT_FOUND' },
            },
          },
        ],
        {
          accounts: accountsFixture,
          suggestRoleResponse: {
            suggestedRole: 'PROVEEDOR',
            confidence: 0.85,
            explanation: 'Se analizaron dos comportamientos diferenciados.',
            groupInterpretations: [
              {
                groupId: recurringGroupId,
                source: 'confirmed_knowledge',
                whatItRepresents: 'Significado ya confirmado para este grupo: LOAN_PAYMENT (2040 — Obligaciones).',
                evidence: 'Se observan 4 movimientos salientes (débito), aproximadamente mensuales.',
                uncertainty: 'No requiere volver a confirmar este grupo salvo que cambie el comportamiento.',
                confirmationQuestion: null,
                suggestedAccountCode: null,
                deterministicSummary: 'Se observan 4 movimientos salientes (débito), aproximadamente mensuales.',
              },
              {
                groupId: otherGroupId,
                source: 'ai',
                whatItRepresents: 'Cargos esporádicos distintos al pago mensual.',
                evidence: '2 débitos en fechas irregulares con importes variables (80.00 y 150.00).',
                uncertainty: 'No hay evidencia suficiente para confirmar el concepto contable.',
                confirmationQuestion: '¿Qué representan estos cargos puntuales?',
                suggestedAccountCode: null,
                deterministicSummary: 'Se observan 2 movimientos salientes (débito) en fechas irregulares.',
              },
            ],
          },
        },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      await screen.findByText('SYNTHETIC PARTNER');
      mockFetch.mockClear();
      fireEvent.click(screen.getByTestId('pre-classify-btn'));

      await openReviewDetails();
      const items = await screen.findAllByTestId('group-interpretation-item');
      expect(items).toHaveLength(2);

      // Verify suggest-role received movementGroups and confirmedGroupMeanings
      const suggestCall = mockFetch.mock.calls.find(([url]) => String(url).includes('/api/learning/suggest-role'));
      expect(suggestCall).toBeTruthy();
      const sentBody = JSON.parse(String(suggestCall![1]?.body));
      expect(sentBody.movementGroups).toHaveLength(2);
      expect(sentBody.confirmedGroupMeanings[recurringGroupId]).toMatchObject({
        intent: 'LOAN_PAYMENT',
        glAccountId: 'gl_loan',
      });
      expect(sentBody.confirmedGroupMeanings[otherGroupId]).toBeUndefined();

      // Verify UI displays A/B/C/D per group independently
      expect(items[0]).toHaveAttribute('data-source', 'confirmed_knowledge');
      expect(items[0]).toHaveTextContent('Conocimiento confirmado');
      expect(items[0]).toHaveTextContent('LOAN_PAYMENT');

      expect(items[1]).toHaveAttribute('data-source', 'ai');
      expect(items[1]).toHaveTextContent('Cargos esporádicos distintos al pago mensual.');
      expect(items[1]).toHaveTextContent('2 débitos en fechas irregulares');
      expect(items[1]).toHaveTextContent('No hay evidencia suficiente');
      expect(items[1]).toHaveTextContent('¿Qué representan estos cargos puntuales?');

      // Caso F: zero write calls on rules, knowledge confirmation, classification, or transactions
      const forbiddenWrites = mockFetch.mock.calls.filter(([url]) => {
        const s = String(url);
        return (
          s.includes('/api/bank-rules') ||
          s.includes('/api/learning/rules') ||
          s.includes('/api/learning/classify-entity') ||
          s.includes('/api/company-knowledge/confirm-') ||
          s.includes('/api/transactions')
        );
      });
      expect(forbiddenWrites).toHaveLength(0);
    });

    it('Caso E: when AI fails, shows deterministic group observations distinct from insufficient evidence and preserves manual review', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_synth',
            resolvedEntityId: 'ent_synth',
            identityStatus: 'KNOWN',
            canonicalName: 'SYNTHETIC PARTNER',
            occurrences: 6,
            directionProfile: { creditPct: 0, debitPct: 1 },
            sampleDescriptions: ['ACH MONTHLY TRANSFER', 'POS SERVICE CHARGE'],
            movementGroups: [recurringGroup, irregularGroup],
          },
        ],
        {
          accounts: accountsFixture,
          suggestRoleStatus: 502,
          suggestRoleErrorResponse: {
            code: 'AI_OUTPUT_LIMIT_REACHED',
            diagnostics: {
              model: 'liquid/lfm-3-1.7b:free',
              finishReason: 'length',
              completionTokens: 1024,
              reasoningTokens: 1024,
              reasoningExhausted: true,
            },
          },
        },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      await screen.findByText('SYNTHETIC PARTNER');
      fireEvent.click(screen.getByTestId('pre-classify-btn'));

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent('liquid/lfm-3-1.7b:free');

      await openReviewDetails();
      const panel = screen.getByTestId('group-interpretations');
      expect(panel).toHaveTextContent('Observaciones deterministas por grupo (IA no disponible)');
      const items = screen.getAllByTestId('group-interpretation-item');
      expect(items).toHaveLength(2);
      expect(items[0]).toHaveAttribute('data-source', 'deterministic_only');
      expect(items[0]).toHaveTextContent('aproximadamente mensuales');
      expect(items[0]).toHaveTextContent('No se pudo consultar la IA');
      expect(items[1]).toHaveAttribute('data-source', 'deterministic_only');
      expect(items[1]).toHaveTextContent('fechas sin periodicidad regular');

      // Manual flow remains available
      fireEvent.click(screen.getByTestId('manual-select-btn'));
      expect(screen.getByTestId('role-select')).toBeInTheDocument();
    });
  });

  describe('Read-only movementPatterns summary and "Ver análisis completo"', () => {
    const accountsFixture = [
      { id: 'gl_rent', code: '4020', name: 'Ingresos', isActive: true },
    ];
    const g1Id = JSON.stringify(['ent_pat', 'ba_1', 'credit', 'ZELLE PAYMENT ENTITY PAT; Conf# A10001']);
    const g2Id = JSON.stringify(['ent_pat', 'ba_1', 'credit', 'ZELLE PAYMENT ENTITY PAT; Conf# A10002']);
    const gAtypId = JSON.stringify(['ent_pat', 'ba_1', 'credit', 'ZELLE PAYMENT ENTITY PAT; Conf# A10003']);

    const patternGroups = [
      {
        id: g1Id,
        bankAccountId: 'ba_1',
        direction: 'credit' as const,
        description: 'ZELLE PAYMENT ENTITY PAT; Conf# A10001',
        concept: null,
        occurrences: 1,
        amountCents: 110000,
        complete: true,
        members: [{ transactionId: 'tx-p1', description: 'ZELLE PAYMENT ENTITY PAT; Conf# A10001', date: '2025-01-10', amountCents: 110000 }],
      },
      {
        id: g2Id,
        bankAccountId: 'ba_1',
        direction: 'credit' as const,
        description: 'ZELLE PAYMENT ENTITY PAT; Conf# A10002',
        concept: null,
        occurrences: 1,
        amountCents: 110000,
        complete: true,
        members: [{ transactionId: 'tx-p2', description: 'ZELLE PAYMENT ENTITY PAT; Conf# A10002', date: '2025-02-10', amountCents: 110000 }],
      },
      {
        id: gAtypId,
        bankAccountId: 'ba_1',
        direction: 'credit' as const,
        description: 'ZELLE PAYMENT ENTITY PAT; Conf# A10003',
        concept: null,
        occurrences: 1,
        amountCents: 50000,
        complete: true,
        members: [{ transactionId: 'tx-p3', description: 'ZELLE PAYMENT ENTITY PAT; Conf# A10003', date: '2025-03-10', amountCents: 50000 }],
      },
    ];

    it('renders brief summary (what, why, separated) collapsed by default, hides pending prep & role% in initial view, and expands full breakdown on "Ver análisis completo"', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_pat',
            resolvedEntityId: 'ent_pat',
            identityStatus: 'KNOWN',
            canonicalName: 'SYNTHETIC PAT',
            occurrences: 3,
            directionProfile: { creditPct: 1, debitPct: 0 },
            sampleDescriptions: patternGroups.map((g) => g.description),
            movementGroups: patternGroups,
            movementPatterns: {
              patterns: [
                {
                  patternId: 'pattern:pat-1',
                  groupIds: [g1Id, g2Id],
                  confirmsMeaning: false,
                  propagatesConfirmedKnowledge: false,
                  confirmedGroupIds: [],
                  unconfirmedGroupIds: [g1Id, g2Id],
                  evidence: {
                    sharedBoundary: {
                      entityId: 'ent_pat',
                      bankAccountId: 'ba_1',
                      direction: 'credit',
                      currency: 'USD',
                    },
                    structuralTemplate: 'ZELLE PAYMENT ENTITY PAT; <BANK_REF>',
                    strippedReferenceTokens: ['Conf# A10001', 'Conf# A10002'],
                    totalOccurrences: 2,
                    cadence: 'irregular',
                    medianIntervalDays: 31,
                    dateRange: { first: '2025-01-10', last: '2025-02-10' },
                    amountRangeCents: { min: 110000, max: 110000, uniform: true, similar: true },
                    reasons: ['Matched verified boundary.'],
                  },
                },
              ],
              unmatchedGroups: [
                {
                  groupId: gAtypId,
                  reason: 'atypical_amount',
                  hasConfirmedMeaning: false,
                  detail: 'Amount diverges.',
                },
              ],
            },
          },
        ],
        {
          accounts: accountsFixture,
          suggestRoleResponse: {
            suggestedRole: 'INQUILINO',
            confidence: 0.78,
            explanation: 'Posibles pagos periódicos compatibles con cobros de alquiler; requiere confirmación.',
            groupInterpretations: [
              {
                groupId: g1Id,
                source: 'ai',
                whatItRepresents: 'Cobro individual 1',
                evidence: 'Evidencia 1',
                uncertainty: 'Incertidumbre 1',
                confirmationQuestion: null,
                suggestedAccountCode: null,
                deterministicSummary: 'Resumen 1',
              },
            ],
          },
        },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      // 1) Compact view: verbose evidence sits behind one closed "Ver detalles" disclosure
      const detailsToggle = await screen.findByTestId('review-details-toggle');
      expect(detailsToggle).toHaveTextContent('Ver detalles');
      expect(detailsToggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('movement-patterns-summary')).not.toBeInTheDocument();
      expect(screen.queryByText(/Qué parece representar/)).not.toBeInTheDocument();

      fireEvent.click(detailsToggle);
      const summary = screen.getByTestId('movement-patterns-summary');
      expect(summary).toHaveTextContent('Resumen de patrones sugeridos');
      expect(summary).toHaveTextContent('Qué parece representar:');
      expect(summary).toHaveTextContent('Por qué:');
      expect(summary).toHaveTextContent('2 referencias bancarias');
      expect(screen.getByTestId('movement-patterns-unmatched')).toHaveTextContent('Movimientos separados (1):');
      expect(screen.getByTestId('movement-patterns-unmatched')).toHaveTextContent('1 importe atípico');

      // Closed by default: front face shows "Ver operaciones" and hides movement groups and prep fields
      expect(screen.getByTestId('flip-to-back-btn')).toHaveTextContent('Ver operaciones');
      expect(screen.queryByTestId('full-analysis-content')).not.toBeInTheDocument();
      expect(screen.queryByTestId('movement-group')).not.toBeInTheDocument();
      expect(screen.queryByText(/Grupo para preparar/i)).not.toBeInTheDocument();

      // 2) After AI suggestion, front face still hides "78%", role assertion, repeated group cards, and pending prep fields
      fireEvent.click(screen.getByTestId('pre-classify-btn'));
      await waitFor(() => {
        expect(screen.getByTestId('movement-patterns-summary')).toHaveTextContent(
          'Posibles pagos periódicos compatibles con cobros de alquiler; requiere confirmación.',
        );
      });
      expect(screen.queryByText(/78%/)).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-interpretations')).not.toBeInTheDocument();
      expect(screen.queryByText(/Grupo para preparar/i)).not.toBeInTheDocument();

      // 3) Flipping to back ("Ver operaciones") reveals supporting operations vs excluded operations, per-group interpretations, and role/confidence details
      fireEvent.click(screen.getByTestId('flip-to-back-btn'));

      expect(await screen.findByTestId('full-analysis-content')).toBeInTheDocument();
      expect(screen.getByTestId('back-supporting-operations')).toBeInTheDocument();
      expect(screen.getByTestId('back-excluded-operations')).toBeInTheDocument();
      expect(screen.getAllByTestId('movement-group')).toHaveLength(3);
      expect(screen.getByTestId('group-interpretations')).toBeInTheDocument();
      expect(screen.getByText(/78%/)).toBeInTheDocument();

      // Selecting a group on the back and flipping back to front reveals preparation buttons (permissions unchanged)
      fireEvent.click(screen.getAllByTestId('movement-group')[0]);
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));
      expect(screen.getByText(/Grupo para preparar/i)).toBeInTheDocument();
      expect(screen.getByTestId('remember-meaning-btn-ent_pat')).toBeInTheDocument();
    });

    it('on AI failure with patterns, keeps brief summary and short error with retry/manual options without dumping repeated cards in initial view', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_pat',
            resolvedEntityId: 'ent_pat',
            identityStatus: 'KNOWN',
            canonicalName: 'SYNTHETIC PAT',
            occurrences: 3,
            directionProfile: { creditPct: 1, debitPct: 0 },
            sampleDescriptions: patternGroups.map((g) => g.description),
            movementGroups: patternGroups,
            movementPatterns: {
              patterns: [
                {
                  patternId: 'pattern:pat-1',
                  groupIds: [g1Id, g2Id],
                  confirmsMeaning: false,
                  propagatesConfirmedKnowledge: false,
                  confirmedGroupIds: [],
                  unconfirmedGroupIds: [g1Id, g2Id],
                  evidence: {
                    sharedBoundary: {
                      entityId: 'ent_pat',
                      bankAccountId: 'ba_1',
                      direction: 'credit',
                      currency: 'USD',
                    },
                    structuralTemplate: 'ZELLE PAYMENT ENTITY PAT; <BANK_REF>',
                    strippedReferenceTokens: ['Conf# A10001', 'Conf# A10002'],
                    totalOccurrences: 2,
                    cadence: 'irregular',
                    medianIntervalDays: 31,
                    dateRange: { first: '2025-01-10', last: '2025-02-10' },
                    amountRangeCents: { min: 110000, max: 110000, uniform: true, similar: true },
                    reasons: ['Matched verified boundary.'],
                  },
                },
              ],
              unmatchedGroups: [
                {
                  groupId: gAtypId,
                  reason: 'atypical_amount',
                  hasConfirmedMeaning: false,
                  detail: 'Amount diverges.',
                },
              ],
            },
          },
        ],
        {
          accounts: accountsFixture,
          suggestRoleStatus: 502,
          suggestRoleErrorResponse: {
            code: 'AI_OUTPUT_LIMIT_REACHED',
            diagnostics: { model: 'liquid/lfm-3-1.7b:free', finishReason: 'length', reasoningExhausted: true },
          },
        },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      await screen.findByTestId('review-details-toggle');
      expect(screen.queryByTestId('movement-patterns-summary')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('pre-classify-btn'));

      expect(await screen.findByRole('alert')).toHaveTextContent('liquid/lfm-3-1.7b:free');
      // Verbose evidence stays collapsed; repeated per-group cards stay hidden behind the disclosure
      expect(screen.queryByTestId('movement-patterns-summary')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-interpretations')).not.toBeInTheDocument();
      expect(screen.getByTestId('manual-select-btn')).toBeEnabled();
      expect(screen.getByTestId('flip-to-back-btn')).toHaveTextContent('Ver operaciones');

      fireEvent.click(screen.getByTestId('review-details-toggle'));
      expect(screen.getByTestId('movement-patterns-summary')).toBeInTheDocument();
    });

    it('leaves the current view unchanged when there are no suggested patterns', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_nopat',
            resolvedEntityId: 'ent_nopat',
            identityStatus: 'KNOWN',
            canonicalName: 'SYNTHETIC NOPAT',
            occurrences: 1,
            directionProfile: { creditPct: 1, debitPct: 0 },
            sampleDescriptions: [patternGroups[0]!.description],
            movementGroups: [patternGroups[0]!],
            movementPatterns: {
              patterns: [],
              unmatchedGroups: [
                {
                  groupId: g1Id,
                  reason: 'isolated_group',
                  hasConfirmedMeaning: false,
                  detail: 'Isolated.',
                },
              ],
            },
          },
        ],
        { accounts: accountsFixture },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      await screen.findByText('SYNTHETIC NOPAT');
      expect(screen.queryByTestId('movement-patterns-summary')).not.toBeInTheDocument();
      expect(screen.getByTestId('flip-to-back-btn')).toHaveTextContent('Ver operaciones');
      expect(screen.queryByTestId('deck-stack-edges')).not.toBeInTheDocument();
    });

    it('UX-RB-06B acceptance: preserves real GL account ID across "Ver análisis completo" toggle and carries it to prepared rule without premature writes', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const customAccounts = [
        { id: 'gl-real-4020', code: '4020', name: 'Ingresos por Alquiler', isActive: true },
        { id: 'gl-real-6050', code: '6050', name: 'Otros Gastos', isActive: true },
      ];
      setupFetch(
        [
          {
            id: 'ent_pat',
            resolvedEntityId: 'ent_pat',
            identityStatus: 'KNOWN',
            canonicalName: 'SYNTHETIC PAT',
            occurrences: 3,
            directionProfile: { creditPct: 1, debitPct: 0 },
            sampleDescriptions: patternGroups.map((g) => g.description),
            movementGroups: patternGroups,
            movementPatterns: {
              patterns: [
                {
                  patternId: 'pattern:pat-1',
                  groupIds: [g1Id, g2Id],
                  confirmsMeaning: false,
                  propagatesConfirmedKnowledge: false,
                  confirmedGroupIds: [],
                  unconfirmedGroupIds: [g1Id, g2Id],
                  evidence: {
                    sharedBoundary: {
                      entityId: 'ent_pat',
                      bankAccountId: 'ba_1',
                      direction: 'credit',
                      currency: 'USD',
                    },
                    structuralTemplate: 'ZELLE PAYMENT ENTITY PAT; <BANK_REF>',
                    strippedReferenceTokens: ['Conf# A10001', 'Conf# A10002'],
                    totalOccurrences: 2,
                    cadence: 'irregular',
                    medianIntervalDays: 31,
                    dateRange: { first: '2025-01-10', last: '2025-02-10' },
                    amountRangeCents: { min: 110000, max: 110000, uniform: true, similar: true },
                    reasons: ['Matched verified boundary.'],
                  },
                },
              ],
              unmatchedGroups: [
                {
                  groupId: gAtypId,
                  reason: 'atypical_amount',
                  hasConfirmedMeaning: false,
                  detail: 'Amount diverges.',
                },
              ],
            },
          },
        ],
        { accounts: customAccounts },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      // Flip to back ("Ver operaciones"), select first group, and return to front
      fireEvent.click(await screen.findByTestId('flip-to-back-btn'));
      fireEvent.click((await screen.findAllByTestId('movement-group'))[0]);
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));

      // Enter manual mode, select intent + account 4020 (id: gl-real-4020), and confirm concept for this group
      fireEvent.click(screen.getByTestId('manual-select-btn'));
      fireEvent.change(screen.getByTestId('role-select'), { target: { value: 'INQUILINO' } });
      fireEvent.click(screen.getByTestId('create-rule-toggle'));
      fireEvent.change(screen.getByTestId('intent-select'), { target: { value: 'RENT_PAYMENT' } });
      fireEvent.change(screen.getByTestId('gl-account-select'), { target: { value: '4020' } });
      fireEvent.click(screen.getByRole('checkbox', { name: /Confirmar concepto para este grupo/ }));

      mockFetch.mockClear();

      // Flip to back and return to front — selection must survive untouched with ZERO writes
      fireEvent.click(screen.getByTestId('flip-to-back-btn'));
      expect(screen.getByTestId('card-back-face')).toBeInTheDocument();
      fireEvent.click(screen.getByTestId('flip-to-front-btn'));

      expect(screen.getByText(/Cuenta para preparar: 4020/)).toBeInTheDocument();

      // Selecting account & toggling analysis performed ZERO writes
      expect(mockFetch).not.toHaveBeenCalled();

      // Fase 2: the active group's decision is saved first (existing confirm-meaning path),
      // and only a successful save turns "Preparar regla" into an option.
      fireEvent.click(screen.getByTestId('remember-meaning-btn-ent_pat'));
      await waitFor(() =>
        expect(
          mockFetch.mock.calls.some(([url]) => String(url).includes('/api/company-knowledge/confirm-meaning')),
        ).toBe(true),
      );
      mockFetch.mockClear();

      // Advance to prepared rule step — must preserve real ID, code, and name
      fireEvent.click(screen.getByRole('button', { name: 'Preparar regla' }));
      const reviewed = screen.getByTestId('reviewed-rule');
      expect(reviewed).toHaveAttribute('data-account-id', 'gl-real-4020');
      expect(reviewed).toHaveTextContent('4020 — Ingresos por Alquiler');
      expect(mockFetch).not.toHaveBeenCalled();

      // Preview inspected group and verify real account ID reaches authorized inactive rule creation payload
      fireEvent.click(screen.getByRole('button', { name: 'Verificar grupo inspeccionado' }));
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 'rule-new', isActive: false }), { status: 201 }),
      );
      fireEvent.click(screen.getByRole('button', { name: 'Crear regla inactiva' }));

      await waitFor(() => {
        const postCalls = mockFetch.mock.calls.filter(
          ([url, init]) => String(url).includes('/api/bank-rules') && init?.method === 'POST',
        );
        expect(postCalls).toHaveLength(1);
        const payload = JSON.parse(String(postCalls[0]![1]?.body));
        expect(payload.creditGlAccountId).toBe('gl-real-4020');
        expect(payload.isActive).toBe(false);
      });
    });

    it('renders patternInterpretations from API next to the matching pattern without copying to separated movements', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_pat',
            resolvedEntityId: 'ent_pat',
            identityStatus: 'KNOWN',
            canonicalName: 'SYNTHETIC PAT',
            occurrences: 3,
            directionProfile: { creditPct: 1, debitPct: 0 },
            sampleDescriptions: patternGroups.map((g) => g.description),
            movementGroups: patternGroups,
            movementPatterns: {
              patterns: [
                {
                  patternId: 'pattern:pat-1',
                  groupIds: [g1Id, g2Id],
                  confirmsMeaning: false,
                  propagatesConfirmedKnowledge: false,
                  confirmedGroupIds: [],
                  unconfirmedGroupIds: [g1Id, g2Id],
                  evidence: {
                    sharedBoundary: {
                      entityId: 'ent_pat',
                      bankAccountId: 'ba_1',
                      direction: 'credit',
                      currency: 'USD',
                    },
                    structuralTemplate: 'ZELLE PAYMENT ENTITY PAT; <BANK_REF>',
                    strippedReferenceTokens: ['Conf# A10001', 'Conf# A10002'],
                    totalOccurrences: 2,
                    cadence: 'irregular',
                    medianIntervalDays: 31,
                    dateRange: { first: '2025-01-10', last: '2025-02-10' },
                    amountRangeCents: { min: 110000, max: 110000, uniform: true, similar: true },
                    reasons: ['Matched verified boundary.'],
                  },
                },
              ],
              unmatchedGroups: [
                {
                  groupId: gAtypId,
                  reason: 'atypical_amount',
                  hasConfirmedMeaning: false,
                  detail: 'Amount diverges.',
                },
              ],
            },
          },
        ],
        {
          accounts: accountsFixture,
          suggestRoleResponse: {
            suggestedRole: 'CLIENTE',
            confidence: 0.65,
            explanation: 'Explicación global secundaria.',
            patternInterpretations: [
              {
                patternId: 'pattern:pat-1',
                groupIds: [g1Id, g2Id],
                source: 'ai',
                confirmsMeaning: false,
                whatItRepresents: 'Entradas repetidas de 1,100.00; la dirección sola no confirma ingreso contable.',
                evidence: '2 créditos uniformes de 1,100.00 con referencias bancarias distintas.',
                uncertainty: 'Podría ser cobro, transferencia propia, préstamo o reintegro.',
                confirmationQuestion: '¿Qué concepto contable representan estas entradas repetidas?',
              },
            ],
          },
        },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await screen.findByTestId('review-details-toggle');
      expect(screen.queryByTestId('movement-patterns-summary')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('pre-classify-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('concept-front-explanation')).toHaveTextContent(
          'Entradas repetidas de 1,100.00; la dirección sola no confirma ingreso contable.',
        );
      });
      // Question appears exactly once on the simplified front face
      expect(
        screen.getAllByText('¿Qué concepto contable representan estas entradas repetidas?'),
      ).toHaveLength(1);
      expect(screen.getByTestId('continue-without-saving-btn')).toHaveTextContent('Sugerir cuenta');

      // Separated movements stay explicitly separate and never inherit the pattern explanation
      const unmatched = screen.getByTestId('concept-front-unmatched');
      expect(unmatched).toHaveTextContent('Hay 1 movimiento que no forma parte de este patrón.');
      expect(unmatched).not.toHaveTextContent('Entradas repetidas de 1,100.00');
    });

    it('preserves existing pattern summary when API returns no patternInterpretations', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      setupFetch(
        [
          {
            id: 'ent_pat',
            resolvedEntityId: 'ent_pat',
            identityStatus: 'KNOWN',
            canonicalName: 'SYNTHETIC PAT',
            occurrences: 3,
            directionProfile: { creditPct: 1, debitPct: 0 },
            sampleDescriptions: patternGroups.map((g) => g.description),
            movementGroups: patternGroups,
            movementPatterns: {
              patterns: [
                {
                  patternId: 'pattern:pat-1',
                  groupIds: [g1Id, g2Id],
                  confirmsMeaning: false,
                  propagatesConfirmedKnowledge: false,
                  confirmedGroupIds: [],
                  unconfirmedGroupIds: [g1Id, g2Id],
                  evidence: {
                    sharedBoundary: {
                      entityId: 'ent_pat',
                      bankAccountId: 'ba_1',
                      direction: 'credit',
                      currency: 'USD',
                    },
                    structuralTemplate: 'ZELLE PAYMENT ENTITY PAT; <BANK_REF>',
                    strippedReferenceTokens: ['Conf# A10001', 'Conf# A10002'],
                    totalOccurrences: 2,
                    cadence: 'irregular',
                    medianIntervalDays: 31,
                    dateRange: { first: '2025-01-10', last: '2025-02-10' },
                    amountRangeCents: { min: 110000, max: 110000, uniform: true, similar: true },
                    reasons: ['Matched verified boundary.'],
                  },
                },
              ],
              unmatchedGroups: [
                {
                  groupId: gAtypId,
                  reason: 'atypical_amount',
                  hasConfirmedMeaning: false,
                  detail: 'Amount diverges.',
                },
              ],
            },
          },
        ],
        {
          accounts: accountsFixture,
          suggestRoleResponse: {
            suggestedRole: 'CLIENTE',
            confidence: 0.65,
            explanation: '',
          },
        },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await screen.findByTestId('review-details-toggle');
      fireEvent.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      expect(screen.queryByTestId('movement-pattern-item')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('review-details-toggle'));

      await waitFor(() => {
        const patternCard = screen.getByTestId('movement-pattern-item');
        expect(patternCard).toHaveTextContent('Posibles cobros o entradas repetidas');
        expect(patternCard).toHaveTextContent('2 referencias bancarias');
      });
    });

    it('keeps only the active entity open after a suggestion, collapses siblings without losing state, and gates account/save behind clarification with zero writes on continue', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const entityA = {
        id: 'ent_pat_a',
        resolvedEntityId: 'ent_pat_a',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'ENTIDAD A',
        occurrences: 3,
        directionProfile: { creditPct: 1, debitPct: 0 },
        sampleDescriptions: patternGroups.map((g) => g.description),
        movementGroups: patternGroups,
        movementPatterns: {
          patterns: [
            {
              patternId: 'pattern:pat-a',
              groupIds: [g1Id, g2Id],
              confirmsMeaning: false as const,
              propagatesConfirmedKnowledge: false as const,
              confirmedGroupIds: [],
              unconfirmedGroupIds: [g1Id, g2Id],
              evidence: {
                sharedBoundary: {
                  entityId: 'ent_pat_a',
                  bankAccountId: 'ba_1',
                  direction: 'credit' as const,
                  currency: 'USD',
                },
                structuralTemplate: 'ZELLE PAYMENT ENTITY PAT; <BANK_REF>',
                strippedReferenceTokens: ['Conf# A10001', 'Conf# A10002'],
                totalOccurrences: 2,
                cadence: 'irregular' as const,
                medianIntervalDays: 31,
                dateRange: { first: '2025-01-10', last: '2025-02-10' },
                amountRangeCents: { min: 110000, max: 110000, uniform: true, similar: true },
                reasons: ['Matched verified boundary.'],
              },
            },
          ],
          unmatchedGroups: [
            {
              groupId: gAtypId,
              reason: 'atypical_amount' as const,
              hasConfirmedMeaning: false,
              detail: 'Amount diverges.',
            },
          ],
        },
      };

      const entityB = {
        id: 'ent_pat_b',
        resolvedEntityId: 'ent_pat_b',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'ENTIDAD B',
        occurrences: 2,
        directionProfile: { creditPct: 0, debitPct: 1 },
        sampleDescriptions: ['PAGO SERVICIO B'],
      };

      setupFetch([entityA, entityB], {
        accounts: accountsFixture,
        suggestRoleResponse: {
          suggestedRole: 'CLIENTE',
          confidence: 0.5,
          explanation: 'No se puede determinar el motivo.',
          accountGuidance: {
            account: null,
            intent: null,
            needsClarification: true,
            reason: '',
            question: '¿A qué corresponden estos pagos?',
          },
          patternInterpretations: [
            {
              patternId: 'pattern:pat-a',
              groupIds: [g1Id, g2Id],
              source: 'deterministic_only',
              confirmsMeaning: false,
              whatItRepresents: 'Recibiste 2 pagos por el mismo importe. No podemos determinar el motivo.',
              evidence: '2 movimientos relacionados con el mismo patrón estructural.',
              uncertainty: 'No podemos determinar el motivo ni el concepto contable solo a partir de estos movimientos.',
              confirmationQuestion: '¿A qué corresponden estos pagos?',
            },
          ],
        },
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      // Deck starts on the last card (ENTIDAD B = Tarjeta 2 de 2); Siguiente disabled, Anterior enabled, stack edges visible
      expect(await screen.findByTestId('deck-counter')).toHaveTextContent('Tarjeta 2 de 2');
      expect(screen.getByText('ENTIDAD B')).toBeInTheDocument();
      expect(screen.queryByText('ENTIDAD A')).not.toBeInTheDocument();
      expect(screen.getByTestId('deck-next-btn')).toBeDisabled();
      expect(screen.getByTestId('deck-prev-btn')).toBeEnabled();
      expect(screen.getByTestId('deck-stack-edges')).toBeInTheDocument();

      // Navigate to ENTIDAD A (Tarjeta 1 de 2)
      await user.click(screen.getByTestId('deck-prev-btn'));
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 2');
      expect(screen.getByText('ENTIDAD A')).toBeInTheDocument();
      expect(screen.getByTestId('deck-prev-btn')).toBeDisabled();
      expect(screen.getByTestId('deck-next-btn')).toBeEnabled();

      // Request suggestion for ENTIDAD A
      await user.click(screen.getByTestId('pre-classify-btn'));

      // 1) Simplified front clarification step: one explanation, one question (never duplicated), "Sugerir cuenta" primary action, account/save hidden
      const clarificationStep = await screen.findByTestId('concept-clarification-step');
      expect(screen.getAllByText('¿A qué corresponden estos pagos?')).toHaveLength(1);
      expect(screen.queryByTestId('movement-patterns-summary')).not.toBeInTheDocument();
      expect(screen.getByTestId('concept-front-explanation')).toHaveTextContent(
        'Recibiste 2 pagos por el mismo importe. No podemos determinar el motivo.',
      );
      expect(screen.getByTestId('concept-front-unmatched')).toHaveTextContent(
        'Hay 1 movimiento que no forma parte de este patrón.',
      );
      expect(clarificationStep).toHaveTextContent('¿A qué corresponden estos pagos?');
      expect(screen.getByTestId('continue-without-saving-btn')).toHaveTextContent('Sugerir cuenta');
      expect(screen.getByTestId('continue-without-saving-btn')).toBeDisabled();
      expect(screen.getByTestId('leave-pending-btn')).toBeEnabled();
      expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
      expect(screen.queryByTestId('accept-suggestion-btn')).not.toBeInTheDocument();
      expect(screen.queryByTestId('create-rule-toggle')).not.toBeInTheDocument();
      expect(screen.getByTestId('flip-to-back-btn')).toHaveTextContent('Ver operaciones');

      // Type clarification on ENTIDAD A, flip to back to verify supporting vs excluded operations, and return to front
      await user.type(screen.getByTestId('guidance-clarification'), 'Alquiler de oficina');
      expect(screen.getByTestId('continue-without-saving-btn')).toBeEnabled();

      mockFetch.mockClear();
      await user.click(screen.getByTestId('flip-to-back-btn'));
      expect(screen.getByTestId('card-back-face')).toBeInTheDocument();
      expect(screen.getByTestId('back-supporting-operations')).toHaveTextContent('Conf# A10001');
      expect(screen.getByTestId('back-supporting-operations')).not.toHaveTextContent('Conf# A10003');
      expect(screen.getByTestId('back-excluded-operations')).toHaveTextContent('Conf# A10003');
      await user.click(screen.getByTestId('flip-to-front-btn'));
      expect(screen.getByTestId('guidance-clarification')).toHaveValue('Alquiler de oficina');
      expect(mockFetch).not.toHaveBeenCalled();

      // 2) Navigate to ENTIDAD B and back to ENTIDAD A — cards never mix and selections are preserved with zero writes
      await user.click(screen.getByTestId('deck-next-btn'));
      expect(screen.getByText('ENTIDAD B')).toBeInTheDocument();
      expect(screen.queryByTestId('concept-clarification-step')).not.toBeInTheDocument();

      await user.click(screen.getByTestId('deck-prev-btn'));
      expect(screen.getByText('ENTIDAD A')).toBeInTheDocument();
      expect(screen.getByTestId('guidance-clarification')).toHaveValue('Alquiler de oficina');
      expect(mockFetch).not.toHaveBeenCalled();

      // 3) "Sugerir cuenta" uses the clarification via suggest-role (read-only) to suggest an account with ZERO writes and does not reduce the counter
      mockFetch.mockImplementationOnce(async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          suggestedRole: 'INQUILINO',
          confidence: 0.85,
          explanation: 'Alquiler de oficina.',
          isNewRole: false,
          roleSource: 'BASE_ROLE',
          accountGuidance: {
            account: { id: 'acc-rent', code: '4020', name: 'Ingresos por alquiler', accountType: 'revenue', normalBalance: 'credit', parentId: null },
            intent: 'RENT_PAYMENT',
            reason: 'Alquiler de oficina confirmado por tu aclaración.',
            needsClarification: false,
            question: null,
          },
        }),
      }));
      await user.click(screen.getByTestId('continue-without-saving-btn'));
      expect(await screen.findByTestId('guidance-account-select')).toBeInTheDocument();
      expect(screen.getByTestId('accept-suggestion-btn')).toBeInTheDocument();
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 2');
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(String(mockFetch.mock.calls[0]?.[0])).toContain('/api/learning/suggest-role');
      expect(mockFetch.mock.calls.filter(([u]) => /classify-entity|confirm-meaning|bank-rules|\/api\/accounts|apply/.test(String(u)))).toHaveLength(0);

      // 4) Leaving pending returns to pending without choosing an account, reducing counter, or writing
      mockFetch.mockClear();
      await user.click(screen.getByTestId('discard-suggestion-btn'));
      expect(screen.getByTestId('pre-classify-btn')).toBeInTheDocument();
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 2');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('retires a card only on confirmed full resolution (recalculating index/total to empty state) and keeps partial/failed saves in the deck', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const c1 = {
        id: 'ent_1',
        resolvedEntityId: 'ent_1',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'ENTIDAD UNO',
        occurrences: 2,
        directionProfile: { creditPct: 1, debitPct: 0 },
        sampleDescriptions: ['COBRO UNO'],
      };
      const c2 = {
        id: 'ent_2',
        resolvedEntityId: 'ent_2',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'ENTIDAD DOS',
        occurrences: 2,
        directionProfile: { creditPct: 1, debitPct: 0 },
        sampleDescriptions: ['COBRO DOS'],
      };
      const c3 = {
        id: 'ent_3',
        resolvedEntityId: 'ent_3',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'ENTIDAD TRES',
        occurrences: 2,
        directionProfile: { creditPct: 1, debitPct: 0 },
        sampleDescriptions: ['COBRO TRES'],
      };

      const rentAcc = { id: 'gl_rent', code: '4020', name: 'Ingresos por Alquiler', accountType: 'revenue', normalBalance: 'credit', isActive: true };
      setupFetch([c1, c2, c3], {
        accounts: [rentAcc],
        classifyResponse: { success: true, ruleCreated: true },
        suggestRoleResponse: {
          suggestedRole: 'INQUILINO',
          confidence: 0.9,
          explanation: 'Cobro de alquiler.',
          accountGuidance: {
            account: rentAcc,
            intent: 'RENT_PAYMENT',
            needsClarification: false,
            reason: 'Corresponde a ingresos por alquiler.',
            question: null,
          },
        },
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      // Starts at last card: Tarjeta 3 de 3 (ENTIDAD TRES)
      expect(await screen.findByTestId('deck-counter')).toHaveTextContent('Tarjeta 3 de 3');
      expect(screen.getByText('ENTIDAD TRES')).toBeInTheDocument();

      // Move to Tarjeta 2 de 3 (ENTIDAD DOS) and resolve it cleanly -> former 3 becomes Tarjeta 2 de 2
      await user.click(screen.getByTestId('deck-prev-btn'));
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 2 de 3');
      expect(screen.getByText('ENTIDAD DOS')).toBeInTheDocument();
      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      await user.click(screen.getByTestId('accept-suggestion-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 2 de 2');
        expect(screen.getByText('ENTIDAD TRES')).toBeInTheDocument();
      });

      // Resolve ENTIDAD TRES (last card) -> clamps to Tarjeta 1 de 1 (ENTIDAD UNO) with NO decorative stack edges
      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      await user.click(screen.getByTestId('accept-suggestion-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');
        expect(screen.getByText('ENTIDAD UNO')).toBeInTheDocument();
        expect(screen.queryByTestId('deck-stack-edges')).not.toBeInTheDocument();
      });

      // Partial save (manual role without account/meaning) must NOT retire ENTIDAD UNO and must show "Revisión parcial"
      await user.click(screen.getByTestId('manual-select-btn'));
      await user.selectOptions(screen.getByTestId('role-select'), 'INQUILINO');
      await user.click(screen.getByRole('button', { name: /Guardar relación/i }));

      await waitFor(() => {
        expect(screen.getByTestId('partial-review-badge')).toHaveTextContent('Revisión parcial');
        expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');
      });

      // Complete ENTIDAD UNO with account + meaning -> deck becomes empty ("No quedan entidades pendientes")
      await user.click(screen.getByRole('button', { name: /Crear regla/i }));
      await user.selectOptions(screen.getByTestId('intent-select'), 'RENT_PAYMENT');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4020');
      await user.click(screen.getByRole('button', { name: /Guardar relación y crear regla/i }));

      await waitFor(() => {
        expect(screen.getByTestId('deck-empty-state')).toHaveTextContent('No quedan entidades pendientes');
      });
    });

    it('keeps a multi-group card in "Revisión parcial" when only one group is confirmed or when save fails', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const twoGroupEntity = {
        id: 'ent_multi',
        resolvedEntityId: 'ent_multi',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'ENTIDAD MULTIGRUPO',
        occurrences: 2,
        directionProfile: { creditPct: 1, debitPct: 0 },
        sampleDescriptions: [patternGroups[0]!.description, patternGroups[2]!.description],
        movementGroups: [patternGroups[0]!, patternGroups[2]!],
      };

      setupFetch([twoGroupEntity], {
        accounts: accountsFixture,
        classifyStatus: 500,
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      expect(await screen.findByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');

      // 1) Failed save (HTTP 500) keeps card in deck with counter unchanged
      await user.click(screen.getByTestId('manual-select-btn'));
      await user.selectOptions(screen.getByTestId('role-select'), 'INQUILINO');
      await user.click(screen.getByRole('button', { name: /Guardar relación/i }));
      await screen.findByRole('alert');
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');

      // 2) Confirming ONLY group 1 (meaning + valid account) leaves group 2 pending -> stays in deck with "Revisión parcial"
      await user.click(screen.getByTestId('flip-to-back-btn'));
      await user.click(screen.getAllByTestId('movement-group')[0]!);
      await user.click(screen.getByTestId('flip-to-front-btn'));
      await user.click(screen.getByTestId('create-rule-toggle'));
      await user.selectOptions(screen.getByTestId('intent-select'), 'RENT_PAYMENT');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4020');
      await user.click(screen.getByRole('checkbox', { name: /Confirmar concepto para este grupo/i }));
      await user.click(screen.getByTestId('remember-meaning-btn-ent_multi'));

      await waitFor(() => {
        expect(screen.getByTestId('partial-review-badge')).toHaveTextContent('Revisión parcial');
        expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');
      });

      // 3) Confirming group 2 (now ALL groups have confirmed meaning + valid active account) retires the card
      await user.click(screen.getByTestId('flip-to-back-btn'));
      await user.click(screen.getAllByTestId('movement-group')[1]!);
      await user.click(screen.getByTestId('flip-to-front-btn'));
      await user.selectOptions(screen.getByTestId('intent-select'), 'RENT_PAYMENT');
      await user.selectOptions(screen.getByTestId('gl-account-select'), '4020');
      await user.click(screen.getByRole('checkbox', { name: /Confirmar concepto para este grupo/i }));
      await user.click(screen.getByTestId('remember-meaning-btn-ent_multi'));

      await waitFor(() => {
        expect(screen.getByTestId('deck-empty-state')).toHaveTextContent('No quedan entidades pendientes');
      });
    });

    it('renders all operations for a pending-identity entity (>3 rows) on the scrollable back face as "Operaciones de la entidad" without confirming identity or losing state on "Volver"', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const sevenSamples = Array.from({ length: 7 }, (_, i) => `OPERACION SINTETICA #${i + 1}`);
      const pendingEntity = {
        id: 'ent_pending_full',
        canonicalName: 'ENTIDAD PENDIENTE COMPLETA',
        occurrences: 7,
        directionProfile: { creditPct: 0, debitPct: 1 },
        sampleDescriptions: sevenSamples,
      };

      setupFetch([pendingEntity], { accounts: accountsFixture });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      expect(await screen.findByText('ENTIDAD PENDIENTE COMPLETA')).toBeInTheDocument();
      expect(screen.getByText(/7 transacciones/)).toBeInTheDocument();
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');

      mockFetch.mockClear();
      await user.click(screen.getByTestId('flip-to-back-btn'));

      // Back face shows "Operaciones de la entidad", honest full count, and all 7 rows up to the last one
      expect(screen.getByTestId('card-back-face')).toBeInTheDocument();
      expect(screen.getByTestId('back-entity-operations')).toHaveTextContent('Operaciones de la entidad');
      expect(screen.queryByTestId('back-supporting-operations')).not.toBeInTheDocument();
      expect(screen.getByTestId('back-operations-count')).toHaveTextContent('Mostrando 7 de 7');
      const rows = screen.getAllByTestId('back-sample-operation');
      expect(rows).toHaveLength(7);
      expect(rows[6]).toHaveTextContent('OPERACION SINTETICA #7');
      expect(screen.getByTestId('flip-to-front-btn')).toBeVisible();

      // Returning via "Volver" keeps pending identity untouched and performs ZERO writes
      await user.click(screen.getByTestId('flip-to-front-btn'));
      expect(screen.getByTestId('card-front-face')).toBeInTheDocument();
      expect(screen.getByText('ENTIDAD PENDIENTE COMPLETA')).toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([, r]) => r?.method && r.method !== 'GET')).toHaveLength(0);
    });

    it('shows honest "Mostrando X de N" count when a pending-identity entity only receives a partial sample, without inventing rows or writing', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const partialEntity = {
        id: 'ent_pending_partial',
        canonicalName: 'ENTIDAD MUESTRA PARCIAL',
        occurrences: 11,
        directionProfile: { creditPct: 0, debitPct: 1 },
        sampleDescriptions: ['MUESTRA SINTETICA 1', 'MUESTRA SINTETICA 2', 'MUESTRA SINTETICA 3'],
      };

      setupFetch([partialEntity], { accounts: accountsFixture });
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      expect(await screen.findByText('ENTIDAD MUESTRA PARCIAL')).toBeInTheDocument();
      mockFetch.mockClear();

      await user.click(screen.getByTestId('flip-to-back-btn'));

      expect(screen.getByTestId('back-entity-operations')).toHaveTextContent('Operaciones de la entidad');
      expect(await screen.findByTestId('back-operations-count')).toHaveTextContent('Mostrando 3 de 11');
      expect(screen.getAllByTestId('back-sample-operation')).toHaveLength(3);
      expect(screen.getByTestId('flip-to-front-btn')).toBeVisible();

      await user.click(screen.getByTestId('flip-to-front-btn'));
      expect(screen.getByTestId('card-front-face')).toBeInTheDocument();
      expect(mockFetch.mock.calls.filter(([, r]) => r?.method && r.method !== 'GET')).toHaveLength(0);
    });

    it('loads the full dated operations list on demand for a pending entity (17 rows, duplicate descriptions, missing date, ordered by date, zero writes)', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const pendingEntity = {
        id: 'ent_pending_17',
        canonicalName: 'ENTIDAD SINTETICA LARGA',
        occurrences: 17,
        directionProfile: { creditPct: 0, debitPct: 1 },
        sampleDescriptions: ['PAGO SINTETICO REPETIDO', 'PAGO SINTETICO 2', 'PAGO SINTETICO 3'],
      };

      // Build 17 synthetic operations out of order: includes two with identical description on different dates + one with missing date
      const syntheticOperations = [
        {
          transactionId: 'tx-16',
          date: '2025-12-15T00:00:00.000Z',
          description: 'ULTIMO PAGO SINTETICO #16',
          amountCents: -45000,
          direction: 'debit',
          bankAccountId: 'ba_main',
          reference: 'REF-16',
          currency: 'USD',
        },
        {
          transactionId: 'tx-undated',
          date: null,
          description: 'PAGO SIN FECHA',
          amountCents: -45000,
          direction: 'debit',
          bankAccountId: 'ba_main',
          reference: null,
          currency: 'USD',
        },
        {
          transactionId: 'tx-dup-2',
          date: '2025-02-10T00:00:00.000Z',
          description: 'PAGO SINTETICO REPETIDO',
          amountCents: -45000,
          direction: 'debit',
          bankAccountId: 'ba_main',
          reference: 'REF-02',
          currency: 'USD',
        },
        {
          transactionId: 'tx-dup-1',
          date: '2025-01-10T00:00:00.000Z',
          description: 'PAGO SINTETICO REPETIDO',
          amountCents: -45000,
          direction: 'debit',
          bankAccountId: 'ba_main',
          reference: 'REF-01',
          currency: 'USD',
        },
        ...Array.from({ length: 13 }, (_, idx) => {
          const n = idx + 3;
          const month = String(Math.min(11, Math.floor((n - 1) / 2) + 2)).padStart(2, '0');
          const day = String(((n * 2) % 25) + 1).padStart(2, '0');
          return {
            transactionId: `tx-${String(n).padStart(2, '0')}`,
            date: `2025-${month}-${day}T00:00:00.000Z`,
            description: `PAGO SINTETICO #${n}`,
            amountCents: -45000,
            direction: 'debit',
            bankAccountId: 'ba_main',
            reference: `REF-${String(n).padStart(2, '0')}`,
            currency: 'USD',
          };
        }),
      ];

      mockFetch.mockImplementation(async (url: string) => {
        if (url.includes('/api/learning/smart-classify') && url.includes('candidateId=ent_pending_17')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              candidateId: 'ent_pending_17',
              totalCount: 17,
              operations: syntheticOperations,
            }),
          };
        }
        if (url.includes('/api/learning/smart-classify')) {
          return { ok: true, status: 200, json: async () => ({ data: [pendingEntity] }) };
        }
        if (url.includes('/api/accounts')) {
          return { ok: true, status: 200, json: async () => ({ accounts: accountsFixture }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      expect(await screen.findByText('ENTIDAD SINTETICA LARGA')).toBeInTheDocument();
      expect(screen.getByText(/17 transacciones/)).toBeInTheDocument();

      mockFetch.mockClear();
      await user.click(screen.getByTestId('flip-to-back-btn'));

      // All 17 real operations render one per row, ordered by date, with counter "Mostrando 17 de 17" and "Volver" visible
      await waitFor(() => {
        expect(screen.getByTestId('back-operations-count')).toHaveTextContent('Mostrando 17 de 17');
      });
      const rows = screen.getAllByTestId('back-operation-row');
      expect(rows).toHaveLength(17);

      // First two rows are the two duplicate-description operations on Jan 10 and Feb 10 (not deduplicated!)
      expect(rows[0]).toHaveAttribute('data-transaction-id', 'tx-dup-1');
      expect(rows[0]).toHaveTextContent('PAGO SINTETICO REPETIDO');
      expect(rows[1]).toHaveAttribute('data-transaction-id', 'tx-dup-2');
      expect(rows[1]).toHaveTextContent('PAGO SINTETICO REPETIDO');

      // Row 16 (index 15) is the latest dated row (Dec 15, 2025) and row 17 (index 16) has "Fecha no disponible"
      expect(rows[15]).toHaveAttribute('data-transaction-id', 'tx-16');
      expect(rows[15]).toHaveTextContent('ULTIMO PAGO SINTETICO #16');
      expect(rows[15]).toHaveTextContent(/2025/);
      expect(rows[16]).toHaveAttribute('data-transaction-id', 'tx-undated');
      expect(rows[16]).toHaveTextContent('Fecha no disponible');
      expect(screen.getByTestId('flip-to-front-btn')).toBeVisible();

      // Only one read-only GET for candidateId, ZERO writes
      expect(mockFetch.mock.calls.filter(([, r]) => r?.method && r.method !== 'GET')).toHaveLength(0);
      expect(
        mockFetch.mock.calls.filter(([u]) => String(u).includes('candidateId=ent_pending_17')),
      ).toHaveLength(1);

      // Returning via "Volver" preserves pending state and re-opening uses cached list without another fetch
      await user.click(screen.getByTestId('flip-to-front-btn'));
      expect(screen.getByTestId('card-front-face')).toBeInTheDocument();
      await user.click(screen.getByTestId('flip-to-back-btn'));
      expect(screen.getAllByTestId('back-operation-row')).toHaveLength(17);
      expect(
        mockFetch.mock.calls.filter(([u]) => String(u).includes('candidateId=ent_pending_17')),
      ).toHaveLength(1);
    });

    it('shows a provisional identity/activity suggestion BEFORE confirming identity, allows free ES/EN correction, and performs zero writes', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const pendingEntity = {
        id: 'ent_pending_prov',
        canonicalName: 'SYNTHETIC AUTO FINAN',
        occurrences: 6,
        directionProfile: { creditPct: 0, debitPct: 1 },
        sampleDescriptions: ['PAYMENT SYNTHETIC AUTO FINAN 1', 'PAYMENT SYNTHETIC AUTO FINAN 2', 'PAYMENT SYNTHETIC AUTO FINAN 3'],
      };

      mockFetch.mockImplementation(async (url: string) => {
        if (url.includes('/api/learning/suggest-role')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              suggestedRole: 'PRESTAMO',
              confidence: 0.72,
              explanation: 'Pagos compatibles con financiación vehicular.',
              provisionalIdentity: {
                source: 'ai',
                confirmsIdentity: false,
                whatItAppearsToBe: 'Parece ser una financiera de préstamo vehicular.',
                why: 'Pista observada en 6 de 6 operaciones salientes.',
                nameRole: 'payee',
                sufficientEvidence: true,
                analyzedOperationsCount: 6,
                clues: [{ clue: 'financiación vehicular / préstamo', matchingOperations: 6, totalOperations: 6 }],
              },
            }),
          };
        }
        if (url.includes('/api/learning/smart-classify')) {
          return { ok: true, status: 200, json: async () => ({ data: [pendingEntity] }) };
        }
        if (url.includes('/api/accounts')) {
          return { ok: true, status: 200, json: async () => ({ accounts: accountsFixture }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);

      // Identity is still pending; provisional analysis button is available before confirming identity
      expect(await screen.findByText('SYNTHETIC AUTO FINAN')).toBeInTheDocument();
      expect(screen.getByTestId('provisional-identity-panel')).toBeInTheDocument();
      expect(screen.getByText(/Primero confirmá quién es/i)).toBeInTheDocument();

      mockFetch.mockClear();
      await user.click(screen.getByTestId('analyze-pending-entity-btn'));

      // Shows provisional what + why in one sentence, free-text correction input, and keeps identity unconfirmed
      const suggestionBox = await screen.findByTestId('provisional-identity-suggestion');
      expect(suggestionBox).toHaveTextContent('Parece ser una financiera de préstamo vehicular.');
      expect(suggestionBox).toHaveTextContent('Pista observada en 6 de 6 operaciones salientes.');
      expect(screen.getByText(/Primero confirmá quién es/i)).toBeInTheDocument();

      // User can confirm or correct freely in Spanish or English without a closed list
      const input = screen.getByTestId('provisional-identity-input');
      await user.type(input, 'Préstamo del camión de reparto / delivery truck loan');
      expect(input).toHaveValue('Préstamo del camión de reparto / delivery truck loan');

      // Only one read-only POST to /suggest-role with candidateId + pendingIdentityAnalysis; ZERO write calls
      const suggestCalls = mockFetch.mock.calls.filter(([u]) => String(u).includes('/api/learning/suggest-role'));
      expect(suggestCalls).toHaveLength(1);
      expect(JSON.parse(String(suggestCalls[0]![1]?.body))).toMatchObject({
        candidateId: 'ent_pending_prov',
        pendingIdentityAnalysis: true,
      });
      const writeCalls = mockFetch.mock.calls.filter(([u]) => {
        const s = String(u);
        return (
          s.includes('/confirm-identity') ||
          s.includes('/classify-entity') ||
          s.includes('/confirm-meaning') ||
          s.includes('/bank-rules') ||
          s.includes('/api/accounts')
        );
      });
      expect(writeCalls).toHaveLength(0);
    });

    it('lets a user confirm a credit card payment without marking it as a loan, creates a subaccount under the selected parent (not Liabilities) with prefilled editable name, and saves without creating a rule', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const liabilitiesRoot = {
        id: 'acc-liab-2000',
        code: '2000',
        name: 'Liabilities',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: null,
        isActive: true,
      };
      const cardsPayable = {
        id: 'acc-cc-2020',
        code: '2020',
        name: 'Tarjetas por pagar',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: 'acc-liab-2000',
        isActive: true,
      };
      const cardCandidate = {
        id: 'ent_card_synth',
        resolvedEntityId: 'ent_card_synth',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'TARJETA CORPORATIVA SINTETICA',
        occurrences: 4,
        directionProfile: { creditPct: 0, debitPct: 1 },
        sampleDescriptions: ['PAGO TARJETA CORPORATIVA SINTETICA'],
      };

      setupFetch([cardCandidate], {
        accounts: [liabilitiesRoot, cardsPayable],
        suggestRoleResponse: {
          suggestedRole: 'TARJETA_CREDITO',
          confidence: 0.9,
          explanation: 'Pagos periódicos al saldo de la tarjeta corporativa.',
          accountGuidance: {
            account: cardsPayable,
            intent: 'LOAN_PAYMENT',
            needsClarification: false,
            reason: 'Reduce el saldo por pagar de la tarjeta.',
            question: null,
          },
        },
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));

      // 1) Shows clear explanation and selected main account; does NOT show "Pago de Préstamo" or "Grupo para preparar: Pendiente"
      expect(await screen.findByText('Cuenta seleccionada: Tarjetas por pagar (2020)')).toBeInTheDocument();
      expect(screen.queryByText('Pago de Préstamo')).not.toBeInTheDocument();
      expect(screen.queryByText(/Grupo para preparar/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Cuenta para preparar/i)).not.toBeInTheDocument();

      // User can confirm/correct in their own words without choosing a closed menu intent
      await user.type(screen.getByTestId('classification-note-input'), 'Pagos del saldo mensual de la tarjeta');

      // 2) Choosing "Separarlo en una subcuenta" anchors under "Tarjetas por pagar" (2020-01), NOT "Liabilities" (2000-01), with prefilled editable name
      mockFetch.mockClear();
      await user.click(screen.getByTestId('create-subaccount-btn'));
      expect(screen.getByTestId('subaccount-parent-label')).toHaveTextContent('Subcuenta bajo: Tarjetas por pagar');
      expect(screen.getByTestId('subaccount-name')).toHaveValue('TARJETA CORPORATIVA SINTETICA');
      expect(screen.getByText(/2020-01/)).toBeInTheDocument();
      expect(screen.queryByText(/2000-01/)).not.toBeInTheDocument();
      expect(mockFetch).not.toHaveBeenCalled();

      // Edit prefilled name and confirm subaccount creation
      await user.clear(screen.getByTestId('subaccount-name'));
      await user.type(screen.getByTestId('subaccount-name'), 'Tarjeta Corporativa Principal');
      await user.click(screen.getByTestId('confirm-subaccount-btn'));

      await waitFor(() => {
        const accountCreates = mockFetch.mock.calls.filter(
          ([u, req]) => String(u).includes('/api/accounts') && req?.method === 'POST',
        );
        expect(accountCreates).toHaveLength(1);
        expect(JSON.parse(String(accountCreates[0]![1]?.body))).toEqual({
          code: '2020-01',
          name: 'Tarjeta Corporativa Principal',
          accountType: 'liability',
          normalBalance: 'credit',
          parentId: 'acc-cc-2020',
        });
      });

      // 3) Automation is unchecked by default with honest draft-rule copy; primary button "Guardar clasificación" saves without creating a rule or marking as loan
      expect(screen.getByTestId('create-rule-toggle')).not.toBeChecked();
      expect(screen.getByText('Guardar borrador de regla inactiva (aún no se aplica sola)')).toBeInTheDocument();
      expect(screen.queryByText('Clasificar movimientos similares la próxima vez')).not.toBeInTheDocument();
      expect(screen.getByTestId('accept-suggestion-btn')).toHaveTextContent('Guardar clasificación');

      await user.click(screen.getByTestId('accept-suggestion-btn'));
      await waitFor(() => {
        const saves = mockFetch.mock.calls.filter(([u]) => String(u).includes('/classify-entity'));
        expect(saves).toHaveLength(1);
        const body = JSON.parse(String(saves[0]![1]?.body));
        expect(body).toMatchObject({
          role: 'TARJETA_CREDITO',
          createRule: false,
          glAccountCode: '2020-01',
          userDescription: 'Pagos del saldo mensual de la tarjeta',
        });
        expect(body.intent).toBeUndefined();
      });
      expect(mockFetch.mock.calls.filter(([u]) => /apply|bank-rules/.test(String(u)))).toHaveLength(0);
    });

    it('offers existing subaccounts of the selected parent and only saves automation when explicitly checked', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const liabilitiesRoot = {
        id: 'acc-liab-2000',
        code: '2000',
        name: 'Liabilities',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: null,
        isActive: true,
      };
      const cardsPayable = {
        id: 'acc-cc-2020',
        code: '2020',
        name: 'Tarjetas por pagar',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: 'acc-liab-2000',
        isActive: true,
      };
      const existingCardSub = {
        id: 'acc-cc-2020-01',
        code: '2020-01',
        name: 'Tarjeta Empresa A',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: 'acc-cc-2020',
        isActive: true,
      };
      const cardCandidate = {
        id: 'ent_card_auto',
        resolvedEntityId: 'ent_card_auto',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'TARJETA EMPRESA A',
        occurrences: 3,
        directionProfile: { creditPct: 0, debitPct: 1 },
        sampleDescriptions: ['PAGO TARJETA EMPRESA A'],
      };

      setupFetch([cardCandidate], {
        accounts: [liabilitiesRoot, cardsPayable, existingCardSub],
        classifyResponse: { success: true, ruleCreated: true },
        suggestRoleResponse: {
          suggestedRole: 'TARJETA_CREDITO',
          confidence: 0.9,
          explanation: 'Pagos de saldo de tarjeta.',
          accountGuidance: {
            account: cardsPayable,
            intent: 'LOAN_PAYMENT',
            needsClarification: false,
            reason: 'Reduce el saldo por pagar.',
            question: null,
          },
        },
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));
      await screen.findByText('Cuenta seleccionada: Tarjetas por pagar (2020)');

      // Existing subaccount under Tarjetas por pagar can be selected in 1 click with ZERO writes
      mockFetch.mockClear();
      await user.click(screen.getByTestId('create-subaccount-btn'));
      expect(screen.getByTestId('existing-subaccounts-list')).toHaveTextContent('Tarjeta Empresa A');
      await user.click(screen.getByTestId('existing-subaccount-option'));
      expect(screen.getByText('Cuenta seleccionada: Tarjeta Empresa A (2020-01)')).toBeInTheDocument();
      expect(mockFetch).not.toHaveBeenCalled();

      // Only when explicitly opting into rule draft does createRule become true
      expect(screen.getByTestId('create-rule-toggle')).not.toBeChecked();
      await user.click(screen.getByTestId('create-rule-toggle'));
      expect(screen.getByTestId('accept-suggestion-btn')).toHaveTextContent('Guardar clasificación y borrador de regla (inactiva)');
      await user.selectOptions(screen.getByTestId('intent-select'), 'OTHER');
      await user.click(screen.getByTestId('accept-suggestion-btn'));

      await waitFor(() => {
        const saves = mockFetch.mock.calls.filter(([u]) => String(u).includes('/classify-entity'));
        expect(saves).toHaveLength(1);
        expect(JSON.parse(String(saves[0]![1]?.body))).toMatchObject({
          createRule: true,
          glAccountCode: '2020-01',
          intent: 'OTHER',
        });
      });
      expect(mockFetch.mock.calls.filter(([u]) => /apply/.test(String(u)))).toHaveLength(0);
    });

    it('saves group-scoped meaning and account via confirm-meaning on the front face, preserves across reload while leaving the second group pending, and retires only when all groups are confirmed', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();

      const liabilitiesRoot = {
        id: 'acc-liab-2000',
        code: '2000',
        name: 'Liabilities',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: null,
        isActive: true,
      };
      const cardsPayable = {
        id: 'acc-cc-2020',
        code: '2020',
        name: 'Tarjetas por pagar',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: 'acc-liab-2000',
        isActive: true,
      };
      const cardSub = {
        id: 'acc-cc-2020-01',
        code: '2020-01',
        name: 'Tarjeta Corporativa Principal',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: 'acc-cc-2020',
        isActive: true,
      };
      const feeExpense = {
        id: 'acc-exp-6010',
        code: '6010',
        name: 'Gastos bancarios',
        accountType: 'expense',
        normalBalance: 'debit',
        parentId: null,
        isActive: true,
      };

      const groupCardPay = {
        id: 'grp-card-pay',
        bankAccountId: 'ba_main',
        direction: 'debit' as const,
        description: 'PAGO TARJETA SINTETICA',
        concept: null,
        occurrences: 3,
        amountCents: -150000,
        complete: true,
        members: [
          { transactionId: 'tx-c1', description: 'PAGO TARJETA SINTETICA', date: '2025-01-10', amountCents: -50000 },
          { transactionId: 'tx-c2', description: 'PAGO TARJETA SINTETICA', date: '2025-02-10', amountCents: -50000 },
          { transactionId: 'tx-c3', description: 'PAGO TARJETA SINTETICA', date: '2025-03-10', amountCents: -50000 },
        ],
      };
      const groupAnnualFee = {
        id: 'grp-annual-fee',
        bankAccountId: 'ba_main',
        direction: 'debit' as const,
        description: 'COMISION ANUAL SINTETICA',
        concept: null,
        occurrences: 1,
        amountCents: -9500,
        complete: true,
        members: [
          { transactionId: 'tx-f1', description: 'COMISION ANUAL SINTETICA', date: '2025-03-15', amountCents: -9500 },
        ],
      };

      // Isolated in-memory store simulating persistence across reload (zero real DB/rules/transactions touched)
      const persistedByGroup: Record<string, any> = {
        'grp-card-pay': { status: 'NOT_FOUND' },
        'grp-annual-fee': { status: 'NOT_FOUND' },
      };
      let failNextConfirm = true;

      mockFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (url.includes('/api/learning/smart-classify')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [
                {
                  id: 'ent_card_multi',
                  resolvedEntityId: 'ent_card_multi',
                  identityStatus: 'KNOWN',
                  canonicalName: 'TARJETA MULTI SINTETICA',
                  occurrences: 4,
                  directionProfile: { creditPct: 0, debitPct: 1 },
                  sampleDescriptions: ['PAGO TARJETA SINTETICA', 'COMISION ANUAL SINTETICA'],
                  movementGroups: [groupCardPay, groupAnnualFee],
                  behaviorMeaningByGroupId: { ...persistedByGroup },
                },
              ],
            }),
          };
        }
        if (url.includes('/api/accounts')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ accounts: [liabilitiesRoot, cardsPayable, cardSub, feeExpense] }),
          };
        }
        if (url.includes('/api/learning/suggest-role')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              suggestedRole: 'TARJETA_CREDITO',
              confidence: 0.9,
              explanation: 'Pagos de saldo de tarjeta y cargos asociados.',
              accountGuidance: {
                account: cardSub,
                intent: 'LOAN_PAYMENT',
                needsClarification: false,
                reason: 'Reduce el saldo por pagar.',
                question: null,
              },
            }),
          };
        }
        if (url.includes('/api/company-knowledge/confirm-meaning') && init?.method === 'POST') {
          if (failNextConfirm) {
            failNextConfirm = false;
            return { ok: false, status: 500, json: async () => ({ error: 'Simulated save failure' }) };
          }
          const payload = JSON.parse(String(init.body));
          const gid = payload.evidence.movementGroupId;
          persistedByGroup[gid] = {
            status: 'FOUND_CONFIRMED',
            meaning: {
              itemId: `item-${gid}`,
              behaviorId: `beh-${gid}`,
              intent: payload.intent,
              direction: payload.direction,
              scope: payload.scope,
              criteria: payload.criteria,
              glAccountId: payload.glAccountId,
              evidence: payload.evidence,
              confidence: 'certain',
            },
          };
          return { ok: true, status: 200, json: async () => ({ itemId: `item-${gid}`, behaviorId: `beh-${gid}` }) };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      });

      const { unmount } = render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));

      // Front face shows the active group directly (no need to hunt in the back face) + tabs for both groups
      expect(await screen.findByTestId('front-active-group-bar')).toHaveTextContent('PAGO TARJETA SINTETICA');
      expect(screen.getAllByTestId('front-group-tab')).toHaveLength(2);
      expect(screen.getByTestId('group-intent-select')).toHaveValue('');

      // Choose CREDIT_CARD_PAYMENT for group 1 (NOT LOAN_PAYMENT, NOT OTHER) — button enabled only once concept + account are set
      expect(screen.getByTestId('accept-suggestion-btn')).toBeDisabled();
      await user.selectOptions(screen.getByTestId('group-intent-select'), 'CREDIT_CARD_PAYMENT');
      expect(screen.getByTestId('accept-suggestion-btn')).toBeEnabled();

      // 1) Failed save keeps card pending
      await user.click(screen.getByTestId('accept-suggestion-btn'));
      await waitFor(() => expect(mockToast.error).toHaveBeenCalled());
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');
      expect(persistedByGroup['grp-card-pay'].status).toBe('NOT_FOUND');

      // 2) Successful save of group 1 persists ONLY group 1 via confirm-meaning; group 2 stays pending ("Revisión parcial")
      await user.click(screen.getByTestId('accept-suggestion-btn'));
      await waitFor(() => {
        expect(persistedByGroup['grp-card-pay'].status).toBe('FOUND_CONFIRMED');
      });
      expect(persistedByGroup['grp-card-pay'].meaning).toMatchObject({
        intent: 'CREDIT_CARD_PAYMENT',
        glAccountId: 'acc-cc-2020-01',
        scope: { level: 'bank_account', bankAccountId: 'ba_main' },
      });
      expect(persistedByGroup['grp-annual-fee'].status).toBe('NOT_FOUND');
      expect(screen.getByTestId('partial-review-badge')).toHaveTextContent('Revisión parcial');
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');

      // Zero entity-wide saves, zero rules created, zero transactions modified
      expect(mockFetch.mock.calls.filter(([u]) => /classify-entity|bank-rules|apply/.test(String(u)))).toHaveLength(0);

      // 3) Simulate reload: unmount & remount modal -> group 1 retains its saved CREDIT_CARD_PAYMENT concept & account, group 2 still pending
      unmount();
      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await screen.findByText('TARJETA MULTI SINTETICA');
      await openReviewDetails();
      expect(screen.getByTestId('group-behavior-meaning')).toHaveTextContent('Pago de tarjeta');
      expect(screen.getByTestId('group-behavior-meaning')).toHaveTextContent('2020-01 — Tarjeta Corporativa Principal');
      expect(screen.getByTestId('group-behavior-pending')).toHaveTextContent('COMISION ANUAL SINTETICA');
      expect(screen.getByTestId('partial-review-badge')).toHaveTextContent('Revisión parcial');

      // 4) Confirm group 2 (now ALL groups confirmed) -> card exits the deck with zero rules created
      await user.click(screen.getByTestId('pre-classify-btn'));
      expect(await screen.findByTestId('front-active-group-bar')).toHaveTextContent('COMISION ANUAL SINTETICA');
      await user.selectOptions(screen.getByTestId('group-intent-select'), 'OPERATING_EXPENSE');
      await user.selectOptions(screen.getByTestId('guidance-account-select'), '6010');
      await user.click(screen.getByTestId('accept-suggestion-btn'));

      await waitFor(() => {
        expect(screen.getByTestId('deck-empty-state')).toHaveTextContent('No quedan entidades pendientes');
      });
      expect(persistedByGroup['grp-annual-fee'].status).toBe('FOUND_CONFIRMED');
      expect(persistedByGroup['grp-annual-fee'].meaning.glAccountId).toBe('acc-exp-6010');
      expect(mockFetch.mock.calls.filter(([u]) => /classify-entity|bank-rules|apply/.test(String(u)))).toHaveLength(0);
    });

    it('uses user clarification and reviewed movements on "Sugerir cuenta": asks plain buy-vs-rent question with "No sé", blocks premature save/role%, keeps clarification on "Obtener nueva sugerencia", suggests catalog account when answered, and performs zero writes', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      const PLAIN_VEHICLE_QUESTION =
        '¿Es una cuota de un vehículo que estás pagando para comprarlo o de uno que estás alquilando?';

      const loanAcc = {
        id: 'acc-loan-2100',
        code: '2100',
        name: 'Préstamos de vehículos',
        accountType: 'liability',
        normalBalance: 'credit',
        parentId: null,
        isActive: true,
      };
      const leaseAcc = {
        id: 'acc-lease-6210',
        code: '6210',
        name: 'Alquiler de vehículos',
        accountType: 'expense',
        normalBalance: 'debit',
        parentId: null,
        isActive: true,
      };

      const personCandidate = {
        id: 'ent_carlos',
        resolvedEntityId: 'ent_carlos',
        canonicalName: 'CARLOS MENDEZ',
        identityStatus: 'KNOWN',
        variants: ['ACH CARLOS MENDEZ CUOTA MENSUAL'],
        occurrences: 2,
        totalAmount: 900,
        sampleDescriptions: ['ACH CARLOS MENDEZ CUOTA MENSUAL'],
        directionProfile: { debitPct: 1, creditPct: 0 },
        movementGroups: [
          {
            id: 'grp-veh',
            bankAccountId: 'ba_main',
            direction: 'debit',
            description: 'ACH CARLOS MENDEZ CUOTA MENSUAL',
            concept: null,
            occurrences: 2,
            amountCents: -90000,
            complete: true,
            members: [
              { transactionId: 'tx-v1', description: 'ACH CARLOS MENDEZ CUOTA MENSUAL', date: '2026-01-10', amountCents: -45000 },
              { transactionId: 'tx-v2', description: 'ACH CARLOS MENDEZ CUOTA MENSUAL', date: '2026-02-10', amountCents: -45000 },
            ],
          },
        ],
        behaviorMeaningByGroupId: { 'grp-veh': { status: 'NOT_FOUND' } },
        behaviorMeaning: { status: 'NOT_FOUND' },
      };

      const suggestCalls: Array<Record<string, unknown>> = [];
      mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/learning/smart-classify')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              data: [personCandidate],
            }),
          };
        }
        if (url.includes('/api/accounts')) {
          return { ok: true, status: 200, json: async () => ({ accounts: [loanAcc, leaseAcc] }) };
        }
        if (url.includes('/api/learning/suggest-role')) {
          const payload = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
          suggestCalls.push(payload);

          const clar = String(payload.movementClarification ?? '').toLowerCase();
          if (!clar) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                suggestedRole: 'SOCIO',
                confidence: 0.62,
                explanation: 'Posible retiro de socio por transferencia a persona física.',
                isNewRole: false,
                roleSource: 'BASE_ROLE',
                accountGuidance: {
                  account: null,
                  intent: null,
                  reason: '',
                  needsClarification: true,
                  question: '¿Qué representan estos pagos a CARLOS MENDEZ?',
                },
              }),
            };
          }

          if (clar.includes('cuota mensual de vehículo')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                suggestedRole: 'SOCIO',
                confidence: 0.62,
                explanation: 'Falta saber si es compra o alquiler.',
                isNewRole: false,
                roleSource: 'BASE_ROLE',
                accountGuidance: {
                  account: null,
                  intent: null,
                  reason: '',
                  needsClarification: true,
                  question: PLAIN_VEHICLE_QUESTION,
                },
              }),
            };
          }

          return {
            ok: true,
            status: 200,
            json: async () => ({
              suggestedRole: 'SOCIO',
              confidence: 0.88,
              explanation: 'Cuota de compra de vehículo.',
              isNewRole: false,
              roleSource: 'BASE_ROLE',
              accountGuidance: {
                account: loanAcc,
                intent: 'LOAN_PAYMENT',
                reason: 'Aclaraste que estás pagando el vehículo para comprarlo.',
                needsClarification: false,
                question: null,
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));

      expect(await screen.findByTestId('concept-front-explanation')).toHaveTextContent('Posible retiro de socio');

      // 1) Clarify "Pago de cuota mensual de vehículo" -> plain-Spanish buy-vs-rent question + "No sé"
      await user.type(screen.getByTestId('guidance-clarification'), 'Pago de cuota mensual de vehículo');
      await user.click(screen.getByTestId('continue-without-saving-btn'));

      await waitFor(() => expect(suggestCalls).toHaveLength(2));
      expect(await screen.findByTestId('concept-front-question')).toHaveTextContent(PLAIN_VEHICLE_QUESTION);
      expect(screen.getByTestId('dont-know-btn')).toHaveTextContent('No sé');
      // No preselected account/concept, no "Guardar clasificación", no role/percentage as explanation
      expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-intent-select')).not.toBeInTheDocument();
      expect(screen.queryByTestId('accept-suggestion-btn')).not.toBeInTheDocument();
      expect(screen.queryByText(/62%/)).not.toBeInTheDocument();
      expect(screen.queryByText(/retiro de socio/i)).not.toBeInTheDocument();

      // 2) Clicking "Obtener nueva sugerencia" does NOT skip the clarification
      await user.click(screen.getByRole('button', { name: /Obtener nueva sugerencia|New suggestion/i }));
      await waitFor(() => expect(suggestCalls).toHaveLength(3));
      expect(suggestCalls[2]).toMatchObject({
        movementClarification: 'Pago de cuota mensual de vehículo',
      });
      expect(await screen.findByTestId('concept-front-question')).toHaveTextContent(PLAIN_VEHICLE_QUESTION);
      expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
      expect(screen.queryByTestId('accept-suggestion-btn')).not.toBeInTheDocument();

      // 3) Clicking "No sé" leaves the card pending with zero writes
      await user.click(screen.getByTestId('dont-know-btn'));
      expect(await screen.findByTestId('pre-classify-btn')).toBeInTheDocument();
      expect(screen.getByTestId('deck-counter')).toHaveTextContent('Tarjeta 1 de 1');

      // 4) Re-enter and give plain-language answer ("Lo estoy pagando para comprarlo") -> suggests 2100 and allows changing
      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('guidance-clarification');
      await user.clear(screen.getByTestId('guidance-clarification'));
      await user.type(screen.getByTestId('guidance-clarification'), 'Lo estoy pagando para comprarlo');
      await user.click(screen.getByTestId('continue-without-saving-btn'));

      const accountSelect = await screen.findByTestId('guidance-account-select');
      expect(accountSelect).toHaveValue('2100');
      await user.selectOptions(accountSelect, '6210');
      expect(accountSelect).toHaveValue('6210');

      // Zero writes across the entire flow
      expect(
        mockFetch.mock.calls.filter(([u]) =>
          /classify-entity|confirm-meaning|bank-rules|\/api\/accounts.*POST|apply/.test(String(u)),
        ),
      ).toHaveLength(0);
    });

    it('reproduces outgoing Zelle debit from "Pago de cuota mensual de vehículo" to "Lo estoy pagando para comprarlo" via real resolveAccountGuidance: preserves clarification chain, rejects "Aporte del Dueño"/"Retiros de Socio", and shows compatible editable account or concrete question with zero writes', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      const { resolveAccountGuidance } = await import('@/lib/services/entity-account-guidance');

      const contribAcc = { id: 'acc-eq-contrib', code: '3010', name: 'Aporte del Dueño', accountType: 'equity', normalBalance: 'credit', parentId: null, isActive: true };
      const drawAcc = { id: 'acc-eq-draw', code: '3020', name: 'Retiros de Socio', accountType: 'equity', normalBalance: 'debit', parentId: null, isActive: true };
      const loanAcc = { id: 'acc-liab-loan', code: '2100', name: 'Préstamos por pagar', accountType: 'liability', normalBalance: 'credit', parentId: null, isActive: true };
      const altLoanAcc = { id: 'acc-liab-alt', code: '2150', name: 'Otros financiamientos', accountType: 'liability', normalBalance: 'credit', parentId: null, isActive: true };
      const catalog = [contribAcc, drawAcc, loanAcc, altLoanAcc];

      const zelleCandidate = {
        id: 'ent_zelle_person',
        resolvedEntityId: 'ent_zelle_person',
        canonicalName: 'PERSONA SINTETICA',
        identityStatus: 'KNOWN',
        variants: ['Zelle payment to PERSONA SINTETICA Conf# 90123'],
        occurrences: 2,
        totalAmount: 1100,
        sampleDescriptions: ['Zelle payment to PERSONA SINTETICA Conf# 90123'],
        directionProfile: { debitPct: 1, creditPct: 0 },
        movementGroups: [
          {
            id: 'grp-zelle-veh',
            bankAccountId: 'ba_main',
            direction: 'debit',
            description: 'Zelle payment to PERSONA SINTETICA Conf# 90123',
            concept: null,
            occurrences: 2,
            amountCents: -110000,
            complete: true,
            members: [
              { transactionId: 'tx-z1', description: 'Zelle payment to PERSONA SINTETICA Conf# 90123', date: '2026-01-10', amountCents: -55000 },
              { transactionId: 'tx-z2', description: 'Zelle payment to PERSONA SINTETICA Conf# 90124', date: '2026-02-10', amountCents: -55000 },
            ],
          },
        ],
        behaviorMeaningByGroupId: { 'grp-zelle-veh': { status: 'NOT_FOUND' } },
        behaviorMeaning: { status: 'NOT_FOUND' },
      };

      const receivedClarifications: string[] = [];
      let simulateIncompatibleFallback = true;

      mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/api/learning/smart-classify')) {
          return { ok: true, status: 200, json: async () => ({ data: [zelleCandidate] }) };
        }
        if (url.includes('/api/accounts')) {
          return { ok: true, status: 200, json: async () => ({ accounts: catalog }) };
        }
        if (url.includes('/api/learning/suggest-role')) {
          const payload = JSON.parse(String(init?.body ?? '{}')) as {
            accountSuggestionOnly?: boolean;
            movementClarification?: string;
            sampleDescriptions?: string[];
            directionProfile?: { debitPct: number; creditPct: number };
          };
          const clar = String(payload.movementClarification ?? '');
          if (payload.accountSuggestionOnly) receivedClarifications.push(clar);

          // Simulate real server running resolveAccountGuidance over AI outputs
          const aiDraft = !payload.accountSuggestionOnly
            ? { accountCode: null, intent: null, evidence: '', accountReason: '', needsClarification: true, clarificationQuestion: '¿Qué representan estos pagos por Zelle?' }
            : clar.toLowerCase().includes('comprarlo')
              ? simulateIncompatibleFallback
                ? { accountCode: '3010', intent: 'OWNER_CONTRIBUTION', evidence: 'Lo estoy pagando para comprarlo', accountReason: 'Aporte del Dueño', needsClarification: false, clarificationQuestion: null }
                : { accountCode: '2100', intent: 'LOAN_PAYMENT', evidence: 'Lo estoy pagando para comprarlo', accountReason: 'Pago de cuotas de compra del vehículo.', needsClarification: false, clarificationQuestion: null }
              : { accountCode: '3020', intent: 'OTHER', evidence: 'Pago de cuota mensual de vehículo', accountReason: 'Retiros de Socio', needsClarification: false, clarificationQuestion: null };

          const guidance = resolveAccountGuidance(
            aiDraft,
            catalog,
            payload.sampleDescriptions ?? zelleCandidate.sampleDescriptions,
            payload.directionProfile ?? zelleCandidate.directionProfile,
            'es',
            clar || undefined,
          );

          return {
            ok: true,
            status: 200,
            json: async () => ({
              suggestedRole: 'PROVEEDOR',
              confidence: 0.7,
              explanation: guidance.needsClarification ? '' : guidance.reason,
              isNewRole: false,
              roleSource: 'BASE_ROLE',
              accountGuidance: guidance,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({}) };
      });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await user.click(await screen.findByTestId('pre-classify-btn'));

      // Step 1: User clarifies "Pago de cuota mensual de vehículo" -> server receives it and real resolveAccountGuidance asks buy vs rent
      await user.type(await screen.findByTestId('guidance-clarification'), 'Pago de cuota mensual de vehículo');
      await user.click(screen.getByTestId('continue-without-saving-btn'));

      expect(await screen.findByTestId('concept-front-question')).toHaveTextContent(
        '¿Es una cuota de un vehículo que estás pagando para comprarlo o de uno que estás alquilando?',
      );
      expect(receivedClarifications[0]).toBe('Pago de cuota mensual de vehículo');
      expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
      expect(screen.queryByText(/Aporte del Dueño|Retiros de Socio/i)).not.toBeInTheDocument();

      // Step 2a: User answers "Lo estoy pagando para comprarlo" (replacing text) -> server receives BOTH clarifications!
      // When AI wrongly suggests "Aporte del Dueño" (OWNER_CONTRIBUTION on a debit), real resolveAccountGuidance rejects it and asks concrete question.
      await user.clear(screen.getByTestId('guidance-clarification'));
      await user.type(screen.getByTestId('guidance-clarification'), 'Lo estoy pagando para comprarlo');
      await user.click(screen.getByTestId('continue-without-saving-btn'));

      await waitFor(() => expect(receivedClarifications).toHaveLength(2));
      expect(receivedClarifications[1]).toBe('Pago de cuota mensual de vehículo — Lo estoy pagando para comprarlo');
      expect(await screen.findByTestId('concept-front-question')).toHaveTextContent(/no encontré una cuenta compatible/i);
      expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
      expect(screen.queryByText(/Aporte del Dueño|Retiros de Socio/i)).not.toBeInTheDocument();

      // Step 2b: When a compatible liability account is returned (2100), modal opens editable selector with 2100 and allows changing to 2150
      simulateIncompatibleFallback = false;
      await user.click(screen.getByTestId('continue-without-saving-btn'));

      const select = await screen.findByTestId('guidance-account-select');
      expect(select).toHaveValue('2100');
      expect(screen.getByText(/Cuenta seleccionada:/i)).toHaveTextContent('Cuenta seleccionada: Préstamos por pagar (2100)');
      expect(screen.getByText(/Cuenta seleccionada:/i)).not.toHaveTextContent(/Aporte del Dueño|Retiros de Socio/i);
      await user.selectOptions(select, '2150');
      expect(select).toHaveValue('2150');
      expect(screen.getByText(/Cuenta seleccionada:/i)).toHaveTextContent('Cuenta seleccionada: Otros financiamientos (2150)');

      // Zero writes across the entire flow
      expect(
        mockFetch.mock.calls.filter(([u]) =>
          /classify-entity|confirm-meaning|bank-rules|\/api\/accounts.*POST|apply/.test(String(u)),
        ),
      ).toHaveLength(0);
    });

    describe('Fase 1 — decisions are never inherited between groups of the same entity', () => {
      const expenseAcc = {
        id: 'acc-exp-6010', code: '6010', name: 'Gastos operativos',
        accountType: 'expense', normalBalance: 'debit', parentId: null, isActive: true,
      };
      const revenueAcc = {
        id: 'acc-rev-4010', code: '4010', name: 'Ingresos por servicios',
        accountType: 'revenue', normalBalance: 'credit', parentId: null, isActive: true,
      };

      const outflowGroup = {
        id: 'grp-out-flow', bankAccountId: 'ba_main', direction: 'debit' as const,
        description: 'PAGO PROVEEDOR SINTETICO', concept: null,
        occurrences: 2, amountCents: -120000, complete: true,
        members: [
          { transactionId: 'tx-out-1', description: 'PAGO PROVEEDOR SINTETICO', date: '2026-01-10', amountCents: -60000 },
          { transactionId: 'tx-out-2', description: 'PAGO PROVEEDOR SINTETICO', date: '2026-02-10', amountCents: -60000 },
        ],
      };
      const inflowGroup = {
        id: 'grp-in-flow', bankAccountId: 'ba_main', direction: 'credit' as const,
        description: 'COBRO CLIENTE SINTETICO', concept: null,
        occurrences: 2, amountCents: 200000, complete: true,
        members: [
          { transactionId: 'tx-in-1', description: 'COBRO CLIENTE SINTETICO', date: '2026-01-15', amountCents: 100000 },
          { transactionId: 'tx-in-2', description: 'COBRO CLIENTE SINTETICO', date: '2026-02-15', amountCents: 100000 },
        ],
      };

      const twoGroupCandidate = {
        id: 'ent_two_groups',
        resolvedEntityId: 'ent_two_groups',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'ENTIDAD DOS GRUPOS SINTETICA',
        occurrences: 4,
        directionProfile: { debitPct: 0.9, creditPct: 0.1 },
        sampleDescriptions: ['PAGO PROVEEDOR SINTETICO', 'COBRO CLIENTE SINTETICO'],
        movementGroups: [outflowGroup, inflowGroup],
        behaviorMeaningByGroupId: {
          'grp-out-flow': { status: 'NOT_FOUND' },
          'grp-in-flow': { status: 'NOT_FOUND' },
        },
        behaviorMeaning: { status: 'NOT_FOUND' },
      };

      const firstSuggestion = {
        suggestedRole: 'PROVEEDOR',
        confidence: 0.55,
        explanation: 'Posible proveedor recurrente.',
        isNewRole: false,
        roleSource: 'BASE_ROLE',
        accountGuidance: {
          account: null,
          intent: null,
          needsClarification: true,
          reason: '',
          question: '¿Qué representan estos pagos?',
        },
      };
      const outflowGuidance = {
        account: expenseAcc,
        intent: 'OPERATING_EXPENSE',
        needsClarification: false,
        reason: 'Salida recurrente a un proveedor.',
        question: null,
      };

      function groupTab(description: string) {
        const tab = screen
          .getAllByTestId('front-group-tab')
          .find((element) => element.textContent?.includes(description));
        if (!tab) throw new Error(`group tab not found: ${description}`);
        return tab;
      }

      it('F1-A: switching group shows only that group\'s own account and concept, and coming back keeps each group\'s own decision', async () => {
        vi.useRealTimers();
        const user = userEvent.setup();

        mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes('/api/learning/smart-classify')) {
            return { ok: true, status: 200, json: async () => ({ data: [twoGroupCandidate] }) };
          }
          if (url.includes('/api/accounts')) {
            return { ok: true, status: 200, json: async () => ({ accounts: [expenseAcc, revenueAcc] }) };
          }
          if (url.includes('/api/learning/suggest-role')) {
            const payload = JSON.parse(String(init?.body ?? '{}')) as { accountSuggestionOnly?: boolean };
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ...firstSuggestion,
                accountGuidance: payload.accountSuggestionOnly ? outflowGuidance : firstSuggestion.accountGuidance,
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        });

        render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
        await user.click(await screen.findByTestId('pre-classify-btn'));
        await screen.findByTestId('concept-clarification-step');
        await user.type(screen.getByTestId('guidance-clarification'), 'Pago a un proveedor');
        await user.click(screen.getByTestId('continue-without-saving-btn'));

        // Group A (outflow) shows its own account and concept
        expect(await screen.findByTestId('group-intent-select')).toHaveValue('OPERATING_EXPENSE');
        expect(screen.getByTestId('guidance-account-select')).toHaveValue('6010');
        expect(screen.getByText(/Selected account/)).toHaveTextContent('Gastos operativos');
        expect(screen.getByTestId('accept-suggestion-btn')).toBeEnabled();

        // Group B (inflow, same entity) starts with no inherited account or concept
        await user.click(groupTab('COBRO CLIENTE SINTETICO'));
        expect(screen.getByTestId('guidance-account-select')).toHaveValue('');
        expect(screen.getByTestId('group-intent-select')).toHaveValue('');
        expect(screen.queryByText(/Selected account/)).not.toBeInTheDocument();
        expect(screen.getByText(/Account to prepare/)).toHaveTextContent(/Pending/);
        expect(screen.getByTestId('accept-suggestion-btn')).toBeDisabled();

        // Group B keeps its own decision (no concept carried over from A)
        await user.selectOptions(screen.getByTestId('group-intent-select'), 'CUSTOMER_PAYMENT');
        await user.selectOptions(screen.getByTestId('guidance-account-select'), '4010');
        expect(screen.getByTestId('group-intent-select')).toHaveValue('CUSTOMER_PAYMENT');
        expect(screen.getByTestId('guidance-account-select')).toHaveValue('4010');
        expect(screen.getByText(/Selected account/)).toHaveTextContent('Ingresos por servicios');
        expect(screen.getByTestId('accept-suggestion-btn')).toBeEnabled();

        // Returning to A restores A's own selection, never B's
        await user.click(groupTab('PAGO PROVEEDOR SINTETICO'));
        expect(screen.getByTestId('guidance-account-select')).toHaveValue('6010');
        expect(screen.getByTestId('group-intent-select')).toHaveValue('OPERATING_EXPENSE');
        expect(screen.getByText(/Selected account/)).toHaveTextContent('Gastos operativos');

        // Returning to B restores B's own selection, never A's
        await user.click(groupTab('COBRO CLIENTE SINTETICO'));
        expect(screen.getByTestId('guidance-account-select')).toHaveValue('4010');
        expect(screen.getByTestId('group-intent-select')).toHaveValue('CUSTOMER_PAYMENT');
        expect(screen.getByText(/Selected account/)).toHaveTextContent('Ingresos por servicios');

        // Selecting groups only re-scopes the review: no classification, meaning or rule write
        expect(
          mockFetch.mock.calls.filter(([u]) => /classify-entity|confirm-meaning|bank-rules|apply/.test(String(u))),
        ).toHaveLength(0);
      });

      it('F1-B: a suggestion still loading for one group never lands on another group of the same entity', async () => {
        vi.useRealTimers();
        const user = userEvent.setup();

        let releaseLate: (() => void) | null = null;
        let lateSettled = false;

        mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes('/api/learning/smart-classify')) {
            return { ok: true, status: 200, json: async () => ({ data: [twoGroupCandidate] }) };
          }
          if (url.includes('/api/accounts')) {
            return { ok: true, status: 200, json: async () => ({ accounts: [expenseAcc, revenueAcc] }) };
          }
          if (url.includes('/api/learning/suggest-role')) {
            const payload = JSON.parse(String(init?.body ?? '{}')) as { accountSuggestionOnly?: boolean };
            if (!payload.accountSuggestionOnly) {
              return { ok: true, status: 200, json: async () => firstSuggestion };
            }
            // Group-scoped request stays in flight until the test releases it.
            return new Promise((resolve) => {
              releaseLate = () => {
                lateSettled = true;
                resolve({
                  ok: true,
                  status: 200,
                  json: async () => ({ ...firstSuggestion, accountGuidance: outflowGuidance }),
                });
              };
            });
          }
          return { ok: true, status: 200, json: async () => ({}) };
        });

        render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
        await user.click(await screen.findByTestId('pre-classify-btn'));
        await screen.findByTestId('concept-clarification-step');
        await user.type(screen.getByTestId('guidance-clarification'), 'Pago a un proveedor');
        await user.click(screen.getByTestId('continue-without-saving-btn'));
        await waitFor(() =>
          expect(screen.getByTestId('continue-without-saving-btn')).toHaveTextContent('Analyzing...'),
        );

        // The user moves to the sibling group of the same entity while A's request is still in flight
        await user.click(screen.getByTestId('flip-to-back-btn'));
        const groupButtons = await screen.findAllByTestId('movement-group');
        const inflowButton = groupButtons.find((element) =>
          element.textContent?.includes('COBRO CLIENTE SINTETICO'),
        );
        expect(inflowButton).toBeTruthy();
        await user.click(inflowButton!);
        await user.click(screen.getByTestId('flip-to-front-btn'));

        const loadingStateBefore = screen.getByTestId('continue-without-saving-btn').textContent;

        // A's late response arrives after the switch
        await act(async () => {
          releaseLate!();
        });
        await waitFor(() => expect(lateSettled).toBe(true));
        await act(async () => {
          await Promise.resolve();
        });

        // Group B keeps its own (empty) decision and its own loading state
        expect(screen.getByTestId('continue-without-saving-btn').textContent).toBe(loadingStateBefore);
        expect(screen.getByTestId('continue-without-saving-btn')).toHaveTextContent('Suggest account');
        expect(screen.getByTestId('continue-without-saving-btn')).toBeEnabled();
        expect(screen.getByTestId('concept-clarification-step')).toBeInTheDocument();
        expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
        expect(screen.queryByTestId('group-intent-select')).not.toBeInTheDocument();
        expect(screen.queryByText(/Selected account/)).not.toBeInTheDocument();
        expect(screen.getByTestId('guidance-clarification')).toHaveValue('Pago a un proveedor');
        expect(screen.getByTestId('deck-counter')).toHaveTextContent('Card 1 of 1');
      });
    });

    describe('Fase 2 — three-step card', () => {
      const expenseAcc = {
        id: 'acc-exp-6010', code: '6010', name: 'Gastos operativos',
        accountType: 'expense', normalBalance: 'debit', parentId: null, isActive: true,
      };
      const revenueAcc = {
        id: 'acc-rev-4010', code: '4010', name: 'Ingresos por servicios',
        accountType: 'revenue', normalBalance: 'credit', parentId: null, isActive: true,
      };

      const outflowGroup = {
        id: 'grp-out-flow', bankAccountId: 'ba_main', direction: 'debit' as const,
        description: 'PAGO PROVEEDOR SINTETICO', concept: null,
        occurrences: 2, amountCents: -120000, complete: true,
        members: [
          { transactionId: 'tx-out-1', description: 'PAGO PROVEEDOR SINTETICO', date: '2026-01-10', amountCents: -60000 },
          { transactionId: 'tx-out-2', description: 'PAGO PROVEEDOR SINTETICO', date: '2026-02-10', amountCents: -60000 },
        ],
      };
      const inflowGroup = {
        id: 'grp-in-flow', bankAccountId: 'ba_main', direction: 'credit' as const,
        description: 'COBRO CLIENTE SINTETICO', concept: null,
        occurrences: 2, amountCents: 200000, complete: true,
        members: [
          { transactionId: 'tx-in-1', description: 'COBRO CLIENTE SINTETICO', date: '2026-01-15', amountCents: 100000 },
          { transactionId: 'tx-in-2', description: 'COBRO CLIENTE SINTETICO', date: '2026-02-15', amountCents: 100000 },
        ],
      };

      const twoGroupCandidate = {
        id: 'ent_f2_groups',
        resolvedEntityId: 'ent_f2_groups',
        identityStatus: 'KNOWN' as const,
        canonicalName: 'ENTIDAD FASE DOS SINTETICA',
        occurrences: 4,
        directionProfile: { debitPct: 0.9, creditPct: 0.1 },
        sampleDescriptions: ['PAGO PROVEEDOR SINTETICO', 'COBRO CLIENTE SINTETICO'],
        movementGroups: [outflowGroup, inflowGroup],
        behaviorMeaningByGroupId: {
          'grp-out-flow': { status: 'NOT_FOUND' },
          'grp-in-flow': { status: 'NOT_FOUND' },
        },
        behaviorMeaning: { status: 'NOT_FOUND' },
      };

      const clarifyingSuggestion = {
        suggestedRole: 'PROVEEDOR',
        confidence: 0.55,
        explanation: 'Posible proveedor recurrente.',
        isNewRole: false,
        roleSource: 'BASE_ROLE',
        accountGuidance: {
          account: null,
          intent: null,
          needsClarification: true,
          reason: '',
          question: '¿Qué representan estos pagos?',
        },
      };
      const outflowGuidance = {
        account: expenseAcc,
        intent: 'OPERATING_EXPENSE',
        needsClarification: false,
        reason: 'Salida recurrente a un proveedor.',
        question: null,
      };

      function mockCardFlow(confirmMeaningStatus = 200) {
        mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes('/api/learning/smart-classify')) {
            return { ok: true, status: 200, json: async () => ({ data: [twoGroupCandidate] }) };
          }
          if (url.includes('/api/accounts')) {
            return { ok: true, status: 200, json: async () => ({ accounts: [expenseAcc, revenueAcc] }) };
          }
          if (url.includes('/api/learning/suggest-role')) {
            const payload = JSON.parse(String(init?.body ?? '{}')) as { accountSuggestionOnly?: boolean };
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ...clarifyingSuggestion,
                accountGuidance: payload.accountSuggestionOnly ? outflowGuidance : clarifyingSuggestion.accountGuidance,
              }),
            };
          }
          if (url.includes('/api/company-knowledge/confirm-meaning') && init?.method === 'POST') {
            return confirmMeaningStatus === 200
              ? { ok: true, status: 200, json: async () => ({ itemId: 'item-grp-out-flow', behaviorId: 'beh-grp-out-flow' }) }
              : { ok: false, status: confirmMeaningStatus, json: async () => ({ error: 'Simulated save failure' }) };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        });
      }

      const confirmMeaningCalls = () =>
        mockFetch.mock.calls.filter(([url]) => String(url).includes('/api/company-knowledge/confirm-meaning'));

      function groupTab(description: string) {
        const tab = screen
          .getAllByTestId('front-group-tab')
          .find((element) => element.textContent?.includes(description));
        if (!tab) throw new Error(`group tab not found: ${description}`);
        return tab;
      }

      async function reachConceptStep(user: ReturnType<typeof userEvent.setup>) {
        render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
        await user.click(await screen.findByTestId('pre-classify-btn'));
        await screen.findByTestId('concept-clarification-step');
      }

      async function confirmConceptAndReachAccountStep(user: ReturnType<typeof userEvent.setup>) {
        await reachConceptStep(user);
        await user.type(screen.getByTestId('guidance-clarification'), 'Pago a un proveedor');
        await user.click(screen.getByTestId('continue-without-saving-btn'));
        await screen.findByTestId('guidance-account-select');
      }

      it('(a) shows step 1 (one concept question) first: the account step does not appear before the concept is confirmed', async () => {
        vi.useRealTimers();
        const user = userEvent.setup();
        mockCardFlow();

        await reachConceptStep(user);

        expect(screen.getByTestId('concept-front-question')).toHaveTextContent('¿Qué representan estos pagos?');
        expect(screen.getByTestId('guidance-clarification')).toBeInTheDocument();
        expect(screen.queryByTestId('guidance-account-select')).not.toBeInTheDocument();
        expect(screen.queryByTestId('create-subaccount-btn')).not.toBeInTheDocument();
        expect(screen.queryByTestId('accept-suggestion-btn')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Prepare rule' })).not.toBeInTheDocument();
        expect(confirmMeaningCalls()).toHaveLength(0);
      });

      it('(b) after confirming shows step 2 (suggested account + existing alternatives) and never offers "Prepare rule" before a save', async () => {
        vi.useRealTimers();
        const user = userEvent.setup();
        mockCardFlow();

        await confirmConceptAndReachAccountStep(user);

        // Step 2: the existing EntityAccountGuidance select with every alternative and the subaccount panel entry
        const accountSelect = screen.getByTestId('guidance-account-select');
        expect(accountSelect).toHaveValue('6010');
        expect(
          within(accountSelect).getAllByRole('option').map((option) => (option as HTMLOptionElement).value).filter(Boolean),
        ).toEqual(['6010', '4010']);
        expect(screen.getByText(/Selected account/)).toHaveTextContent('Gastos operativos');
        expect(screen.getByTestId('create-subaccount-btn')).toBeInTheDocument();

        // Step 3 exists (save) but the post-save offer does not
        expect(screen.getByTestId('accept-suggestion-btn')).toBeEnabled();
        expect(screen.queryByRole('button', { name: 'Prepare rule' })).not.toBeInTheDocument();
        expect(screen.queryByTestId('prepare-rule-offer')).not.toBeInTheDocument();
        expect(confirmMeaningCalls()).toHaveLength(0);
      });

      it('(c) offers "Preparar regla" only after a successful save, as an optional step', async () => {
        vi.useRealTimers();
        const user = userEvent.setup();
        mockCardFlow();

        await confirmConceptAndReachAccountStep(user);
        expect(screen.queryByTestId('prepare-rule-offer')).not.toBeInTheDocument();

        await user.click(screen.getByTestId('accept-suggestion-btn'));

        const offer = await screen.findByTestId('prepare-rule-offer');
        expect(within(offer).getByRole('button', { name: 'Prepare rule' })).toBeEnabled();
        // Optional: saving never prepares anything by itself
        expect(screen.queryByTestId('reviewed-rule')).not.toBeInTheDocument();
        expect(confirmMeaningCalls()).toHaveLength(1);

        // The offer prepares the group whose decision was just saved
        await user.click(within(offer).getByRole('button', { name: 'Prepare rule' }));
        expect(screen.getByTestId('reviewed-rule')).toHaveAttribute('data-group-id', 'grp-out-flow');
        expect(confirmMeaningCalls()).toHaveLength(1);
      });

      it('(d) keeps the card and its selection, shows the error and offers nothing when the save fails', async () => {
        vi.useRealTimers();
        const user = userEvent.setup();
        mockCardFlow(500);

        await confirmConceptAndReachAccountStep(user);
        await user.click(screen.getByTestId('accept-suggestion-btn'));

        await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith('Simulated save failure'));
        expect(screen.getByTestId('card-front-face')).toBeInTheDocument();
        expect(screen.getByTestId('guidance-account-select')).toHaveValue('6010');
        expect(screen.getByTestId('group-intent-select')).toHaveValue('OPERATING_EXPENSE');
        expect(screen.getByText(/Selected account/)).toHaveTextContent('Gastos operativos');
        expect(screen.queryByTestId('prepare-rule-offer')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Prepare rule' })).not.toBeInTheDocument();
        expect(confirmMeaningCalls()).toHaveLength(1);

        // Retrying the same kept selection now succeeds, and only then is the offer allowed
        mockFetch.mockImplementationOnce(async () => ({
          ok: true, status: 200, json: async () => ({ itemId: 'item-grp-out-flow', behaviorId: 'beh-grp-out-flow' }),
        }));
        await user.click(screen.getByTestId('accept-suggestion-btn'));
        expect(await screen.findByTestId('prepare-rule-offer')).toBeInTheDocument();
        expect(confirmMeaningCalls()).toHaveLength(2);
      });

      it('(f) when the suggestion comes back without an account and no further question, the account step unlocks for manual choice with no preselection', async () => {
        vi.useRealTimers();
        const user = userEvent.setup();
        // User's real case: the AI runs (suggest-role 200) but returns a direction
        // conflict with NO follow-up question — needsClarification, question null.
        mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.includes('/api/learning/smart-classify')) {
            return { ok: true, status: 200, json: async () => ({ data: [twoGroupCandidate] }) };
          }
          if (url.includes('/api/accounts')) {
            return { ok: true, status: 200, json: async () => ({ accounts: [expenseAcc, revenueAcc] }) };
          }
          if (url.includes('/api/learning/suggest-role')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                ...clarifyingSuggestion,
                accountGuidance: { account: null, intent: null, needsClarification: true,
                  question: 'La cuenta sugerida no coincide con la dirección de este movimiento. Elegí a qué cuenta querés asociar este pago o cobro.',
                  requiresManualAccountPick: true },
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({}) };
        });

        await reachConceptStep(user);
        await user.type(screen.getByTestId('guidance-clarification'), 'es socio');
        await user.click(screen.getByTestId('continue-without-saving-btn'));

        // The account step unlocks with NO preselection: the user chooses freely.
        expect(await screen.findByTestId('guidance-account-select')).toHaveValue('');
        expect(screen.getByTestId('group-intent-select')).toHaveValue('');
        expect(screen.queryByText(/Selected account/)).not.toBeInTheDocument();
        expect(confirmMeaningCalls()).toHaveLength(0);
      });

      it('(e) switching groups inherits neither the saved account nor the "Preparar regla" offer', async () => {
        vi.useRealTimers();
        const user = userEvent.setup();
        mockCardFlow();

        await confirmConceptAndReachAccountStep(user);
        await user.click(screen.getByTestId('accept-suggestion-btn'));
        await screen.findByTestId('prepare-rule-offer');

        // Group B has no saved decision of its own: no account, no concept, no offer
        await user.click(groupTab('COBRO CLIENTE SINTETICO'));
        expect(screen.getByTestId('guidance-account-select')).toHaveValue('');
        expect(screen.getByTestId('group-intent-select')).toHaveValue('');
        expect(screen.queryByText(/Selected account/)).not.toBeInTheDocument();
        expect(screen.queryByTestId('prepare-rule-offer')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Prepare rule' })).not.toBeInTheDocument();

        // Returning to A restores A's own decision and its own offer only
        await user.click(groupTab('PAGO PROVEEDOR SINTETICO'));
        expect(screen.getByTestId('guidance-account-select')).toHaveValue('6010');
        expect(screen.getByTestId('group-intent-select')).toHaveValue('OPERATING_EXPENSE');
        expect(screen.getByTestId('prepare-rule-offer')).toBeInTheDocument();
        expect(confirmMeaningCalls()).toHaveLength(1);
      });
    });
  });

  describe('Compact suggestion by default in the review modal (S1, S2)', () => {
    const accountsFixture = [
      { id: 'gl_loan', code: '2040', name: 'Auto Loan', isActive: true },
      { id: 'gl_ins', code: '6050', name: 'Insurance Expense', isActive: true },
    ];
    const confirmedGroupId = 'grp_loan';
    const conflictGroupId = 'grp_conflict';
    const pendingGroupId = 'grp_pending';

    const makeGroup = (id: string, description: string) => ({
      id,
      bankAccountId: 'ba_main',
      direction: 'debit' as const,
      description,
      concept: null,
      occurrences: 2,
      amountCents: -90000,
      complete: true,
      members: [
        { transactionId: `${id}-1`, description, date: '2025-04-10', amountCents: -45000 },
        { transactionId: `${id}-2`, description, date: '2025-04-17', amountCents: -45000 },
      ],
    });

    const groups = [
      makeGroup(confirmedGroupId, 'PAYMENT TO TOYOTA LOAN'),
      makeGroup(conflictGroupId, 'PAYMENT TO TOYOTA INSURANCE'),
      makeGroup(pendingGroupId, 'PAYMENT TO TOYOTA PARTS'),
    ];

    const confirmedMeaning = {
      itemId: 'mem_loan',
      behaviorId: 'bhv_loan',
      intent: 'LOAN_PAYMENT',
      direction: 'debit' as const,
      scope: { level: 'bank_account' as const, bankAccountId: 'ba_main' },
      criteria: [{ field: 'description', operator: 'contains', value: 'LOAN' }],
      glAccountId: 'gl_loan',
      evidence: { transactionIds: ['tx_prev_loan'], observedDescriptions: ['PAYMENT TO TOYOTA LOAN MAR'] },
      confidence: 'certain',
    };

    const movementPatterns = {
      patterns: [
        {
          patternId: 'pattern:compact-1',
          groupIds: [confirmedGroupId, conflictGroupId],
          confirmsMeaning: false,
          propagatesConfirmedKnowledge: false,
          confirmedGroupIds: [],
          unconfirmedGroupIds: [confirmedGroupId, conflictGroupId],
          evidence: {
            sharedBoundary: { entityId: 'ent_toyota', bankAccountId: 'ba_main', direction: 'debit', currency: 'USD' },
            structuralTemplate: 'PAYMENT TO TOYOTA <REF>',
            strippedReferenceTokens: ['Conf# 1'],
            totalOccurrences: 2,
            cadence: 'monthly',
            medianIntervalDays: 30,
            dateRange: { first: '2025-01-10', last: '2025-02-10' },
            amountRangeCents: { min: 45000, max: 45000, uniform: true, similar: true },
            reasons: ['Matched verified boundary.'],
          },
        },
      ],
      unmatchedGroups: [
        { groupId: pendingGroupId, reason: 'isolated_group', hasConfirmedMeaning: false, detail: 'Isolated.' },
      ],
    };

    const baseCandidate = {
      id: 'ent_toyota',
      resolvedEntityId: 'ent_toyota',
      identityStatus: 'KNOWN' as const,
      canonicalName: 'Toyota Compact',
      occurrences: 6,
      directionProfile: { creditPct: 0, debitPct: 1 },
      sampleDescriptions: groups.map((g) => g.description),
      movementGroups: groups,
      behaviorMeaningByGroupId: {
        [confirmedGroupId]: { status: 'FOUND_CONFIRMED', meaning: confirmedMeaning },
        [conflictGroupId]: { status: 'CONFLICT', conflictingItemIds: ['m1', 'm2'], reason: 'Conflicting records' },
        [pendingGroupId]: { status: 'NOT_FOUND' },
      },
    };

    const groupInterpretations = [
      {
        groupId: confirmedGroupId,
        source: 'confirmed_knowledge',
        whatItRepresents: 'Significado ya confirmado para este grupo.',
        evidence: 'Se observan 2 movimientos salientes.',
        uncertainty: 'No requiere volver a confirmar.',
        confirmationQuestion: null,
        suggestedAccountCode: null,
        deterministicSummary: 'Se observan 2 movimientos salientes.',
      },
    ];

    const suggestionResponse = {
      suggestedRole: 'PROVEEDOR',
      confidence: 0.92,
      explanation: 'Matches supplier pattern',
      groupInterpretations,
    };

    it('i18n: exposes the "Ver detalles" disclosure label in Spanish and English', () => {
      expect((es.learning as Record<string, unknown>).reviewDetails).toBe('Ver detalles');
      expect((en.learning as Record<string, unknown>).reviewDetails).toBe('View details');
    });

    it('S1: shows only the suggestion and actions, with one closed "Ver detalles" disclosure hiding memory and per-group interpretations', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      setupFetch([baseCandidate], { accounts: accountsFixture, suggestRoleResponse: suggestionResponse });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await screen.findByText('Toyota Compact');

      // Closed before any suggestion: verbose evidence stays out of the default view
      const closedToggle = screen.getByTestId('review-details-toggle');
      expect(closedToggle).toHaveTextContent('Ver detalles');
      expect(closedToggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('candidate-behavior-memory')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-behavior-meaning')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-behavior-pending')).not.toBeInTheDocument();

      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');

      // Suggestion itself (role + explanation + confidence) and existing actions remain visible
      expect(screen.getByText(/Identificación sugerida: Proveedor/)).toBeInTheDocument();
      expect(screen.getByText(/Confianza: 92%/)).toBeInTheDocument();
      expect(screen.getByTestId('accept-suggestion-btn')).toBeInTheDocument();
      expect(screen.getByTestId('discard-suggestion-btn')).toBeInTheDocument();
      expect(screen.getByTestId('edit-role-btn')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Obtener nueva sugerencia/i })).toBeInTheDocument();

      // Confirmed memory (scope, matching criteria, previous evidence) stays collapsed
      expect(screen.queryByTestId('candidate-behavior-memory')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-behavior-meaning')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-behavior-pending')).not.toBeInTheDocument();
      expect(screen.queryByText(/Criterios coincidentes/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Evidencia previa/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Toda la empresa|Cuenta bancaria específica/)).not.toBeInTheDocument();
      expect(screen.queryByText(/PAYMENT TO TOYOTA LOAN MAR/)).not.toBeInTheDocument();

      // Per-group interpretations stay collapsed too, behind the same single disclosure
      expect(screen.queryByTestId('group-interpretations')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-interpretation-item')).not.toBeInTheDocument();
      expect(screen.queryByText(/Significado ya confirmado para este grupo\./)).not.toBeInTheDocument();

      const toggles = screen.getAllByTestId('review-details-toggle');
      expect(toggles).toHaveLength(1);
      expect(toggles[0]).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('review-details-content')).not.toBeInTheDocument();
    });

    it('S1: one "Ver detalles" disclosure reveals every verbose block and collapses them again', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      setupFetch([baseCandidate], { accounts: accountsFixture, suggestRoleResponse: suggestionResponse });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await screen.findByText('Toyota Compact');
      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');

      const toggle = screen.getByTestId('review-details-toggle');
      await user.click(toggle);

      expect(toggle).toHaveAttribute('aria-expanded', 'true');
      const details = screen.getByTestId('review-details-content');

      // Confirmed behaviour memory: account, intent, scope, matching criteria, previous evidence
      expect(screen.getByTestId('candidate-behavior-memory')).toBeInTheDocument();
      const confirmedPanel = screen
        .getAllByTestId('group-behavior-meaning')
        .find((el) => el.getAttribute('data-group-id') === confirmedGroupId)!;
      expect(confirmedPanel).toHaveAttribute('data-status', 'FOUND_CONFIRMED');
      expect(within(confirmedPanel).getByText(/2040 — Auto Loan/)).toBeInTheDocument();
      expect(within(confirmedPanel).getByText(/Cuenta bancaria específica/)).toBeInTheDocument();
      expect(within(confirmedPanel).getByText(/description contains "LOAN"/)).toBeInTheDocument();
      expect(within(confirmedPanel).getByText(/PAYMENT TO TOYOTA LOAN MAR/)).toBeInTheDocument();
      expect(details).toContainElement(confirmedPanel);

      // Per-group interpretations
      const interpretations = screen.getByTestId('group-interpretations');
      expect(details).toContainElement(interpretations);
      const items = screen.getAllByTestId('group-interpretation-item');
      expect(items).toHaveLength(1);
      expect(items[0]).toHaveTextContent('Significado ya confirmado para este grupo.');

      // Collapsing again hides every verbose block behind the disclosure
      await user.click(toggle);
      expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTestId('review-details-content')).not.toBeInTheDocument();
      expect(screen.queryByTestId('candidate-behavior-memory')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-interpretations')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-behavior-meaning')).not.toBeInTheDocument();
    });

    it('S1: provisional pattern interpretation is collapsed by default and shown only inside "Ver detalles"', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      setupFetch(
        [{ ...baseCandidate, movementPatterns }],
        { accounts: accountsFixture, suggestRoleResponse: suggestionResponse },
      );

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await screen.findByText('Toyota Compact');

      // Provisional interpretation (what it seems to represent / why / what cannot be assured) is hidden
      expect(screen.queryByTestId('movement-patterns-summary')).not.toBeInTheDocument();
      expect(screen.queryByTestId('movement-pattern-item')).not.toBeInTheDocument();
      expect(screen.queryByText(/Resumen de patrones sugeridos/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Qué parece representar/)).not.toBeInTheDocument();
      const toggle = screen.getByTestId('review-details-toggle');
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      expect(screen.queryByTestId('movement-patterns-summary')).not.toBeInTheDocument();
      expect(toggle).toHaveAttribute('aria-expanded', 'false');

      await user.click(toggle);
      const summary = screen.getByTestId('movement-patterns-summary');
      expect(summary).toHaveTextContent('Resumen de patrones sugeridos');
      expect(summary).toHaveTextContent('Qué parece representar:');
      expect(summary).toHaveTextContent('Por qué:');
      expect(screen.getByTestId('movement-patterns-unmatched')).toHaveTextContent('Movimientos separados (1):');
    });

    it('S1: conflict, multiple and pending group states keep working inside the disclosure', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      const statesCandidate = {
        ...baseCandidate,
        behaviorMeaningByGroupId: {
          [confirmedGroupId]: {
            status: 'CONFLICT',
            conflictingItemIds: ['m1', 'm2'],
            reason: 'Conflicting records',
          },
          [conflictGroupId]: {
            status: 'MULTIPLE_CANDIDATES',
            candidates: [
              confirmedMeaning,
              {
                ...confirmedMeaning,
                itemId: 'mem_ins',
                behaviorId: 'bhv_ins',
                intent: 'OPERATING_EXPENSE',
                glAccountId: 'gl_ins',
                criteria: [{ field: 'description', operator: 'contains', value: 'INSURANCE' }],
                evidence: { transactionIds: ['tx_prev_ins'], observedDescriptions: ['PAYMENT TO TOYOTA INSURANCE MAR'] },
              },
            ],
          },
          [pendingGroupId]: { status: 'NOT_FOUND' },
        },
      };
      setupFetch([statesCandidate], { accounts: accountsFixture, suggestRoleResponse: suggestionResponse });

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await screen.findByText('Toyota Compact');

      expect(screen.queryByTestId('group-behavior-meaning')).not.toBeInTheDocument();
      expect(screen.queryByTestId('group-behavior-pending')).not.toBeInTheDocument();

      await user.click(screen.getByTestId('review-details-toggle'));

      const panels = screen.getAllByTestId('group-behavior-meaning');
      expect(panels).toHaveLength(2);
      const conflictPanel = panels.find((el) => el.getAttribute('data-group-id') === confirmedGroupId)!;
      expect(conflictPanel).toHaveAttribute('data-status', 'CONFLICT');
      expect(within(conflictPanel).getByText(/Conflicto de conocimiento que requiere revisión/i)).toBeInTheDocument();
      expect(within(conflictPanel).queryByText(/2040 — Auto Loan/)).not.toBeInTheDocument();
      expect(within(conflictPanel).queryByText(/6050 — Insurance Expense/)).not.toBeInTheDocument();

      const multiplePanel = panels.find((el) => el.getAttribute('data-group-id') === conflictGroupId)!;
      expect(multiplePanel).toHaveAttribute('data-status', 'MULTIPLE_CANDIDATES');
      expect(within(multiplePanel).getByText(/2040 — Auto Loan/)).toBeInTheDocument();
      expect(within(multiplePanel).getByText(/6050 — Insurance Expense/)).toBeInTheDocument();

      const pendingPanel = screen.getByTestId('group-behavior-pending');
      expect(pendingPanel).toHaveAttribute('data-group-id', pendingGroupId);
    });

    it('S2: confirm, discard and new suggestion keep working with the compact default', async () => {
      vi.useRealTimers();
      languageState.language = 'es';
      const user = userEvent.setup();
      setupFetch([{ ...debitCandidate, canonicalName: 'SIMPLE ENTITY' }]);

      render(<EntityOnboardingModal isOpen onClose={vi.fn()} companyId="demo" />);
      await screen.findByText('SIMPLE ENTITY');

      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      expect(screen.getByText('Matches supplier pattern')).toBeInTheDocument();

      // Discard returns to the pending decision without writing
      await user.click(screen.getByTestId('discard-suggestion-btn'));
      expect(screen.getByTestId('pre-classify-btn')).toBeInTheDocument();
      expect(screen.queryByTestId('accept-suggestion-btn')).not.toBeInTheDocument();
      expect(
        mockFetch.mock.calls.filter(([url]) =>
          /classify-entity|confirm-meaning|company-knowledge\/confirm/.test(String(url)),
        ),
      ).toHaveLength(0);

      // New suggestion requests the provider again and saves nothing
      await user.click(screen.getByTestId('pre-classify-btn'));
      await screen.findByTestId('accept-suggestion-btn');
      expect(
        mockFetch.mock.calls.filter(([url]) => String(url).includes('/api/learning/suggest-role')),
      ).toHaveLength(2);
      expect(
        mockFetch.mock.calls.filter(([url]) =>
          /classify-entity|confirm-meaning|company-knowledge\/confirm/.test(String(url)),
        ),
      ).toHaveLength(0);

      // Confirm saves only after explicit acceptance
      await user.click(screen.getByTestId('accept-suggestion-btn'));
      await waitFor(() => {
        const post = mockFetch.mock.calls.find(
          ([url, req]) => String(url).includes('/api/learning/classify-entity') && req?.method === 'POST',
        );
        expect(post).toBeTruthy();
        expect(JSON.parse(String(post![1]?.body))).toMatchObject({ role: 'PROVEEDOR' });
      });
    });
  });
});
