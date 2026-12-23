// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { toast } from 'sonner';
import { BankRulesPage } from '@/components/spa/BankRulesPage';
import { RuleView } from '@/components/assistant/RuleView';
import enLocale from '@/i18n/locales/en';
import esLocale from '@/i18n/locales/es';

afterEach(() => cleanup());

const tFn = (key: string) => key;
const mockLangState = { t: tFn, language: 'en' };
vi.mock('@/store/language-store', () => ({
  useLanguageStore: Object.assign((selector: (s: any) => any) => selector(mockLangState), {
    getState: () => mockLangState,
  }),
}));

const mockAuthState = {
  user: { id: 'test-user', name: 'Test User' },
  activeCompany: { id: 'test-company', legalName: 'Test Co' },
  activeCompanyId: 'test-company',
};
vi.mock('@/store/auth-store', () => ({
  useAuthStore: (selector: (s: any) => any) => selector(mockAuthState),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/components/spa/journal/AccountSelector', () => ({
  AccountSelector: ({
    value,
    onChange,
    placeholder,
    accounts,
  }: {
    value: string | null;
    onChange: (id: string) => void;
    placeholder?: string;
    accounts?: unknown[];
  }) => (
    <select
      data-testid={
        placeholder && placeholder !== 'journal.selectAccount'
          ? `account-selector:${placeholder}`
          : 'account-selector'
      }
      data-accounts-loaded={accounts?.length ?? 0}
      value={value || ''}
      onChange={(e) => onChange(e.target.value)}
    >
      <option value="">Select account</option>
      <option value="acc-1">5010</option>
      <option value="acc-debit">5020</option>
      <option value="acc-credit">5030</option>
    </select>
  ),
}));


const suggestionSaved = vi.fn();
vi.mock('@/components/spa/BankStatementAnalysisPanel', () => ({
  BankStatementAnalysisPanel: ({ onSuggestRule }: {
    onSuggestRule: (draft: import('@/components/spa/BankStatementAnalysisPanel').StatementRuleSuggestion, onSaved: () => void) => void;
  }) => <button type="button" onClick={() => onSuggestRule({
    companyId: 'test-company', name: 'Example card payments', role: 'Card issuer',
    bankAccountId: 'bank-example', bankAccount: 'Example bank', exampleCount: 2,
    direction: 'debit', account: { id: 'acc-1', code: '5010', name: 'Card payments', accountType: 'expense', normalBalance: 'debit', parentId: null },
    conditionType: 'starts_with', conditionValue: 'EXAMPLE CARDS', requiredDescription: 'INDN:JANE SAMPLE CO ID:',
  }, suggestionSaved)}>Test suggested rule</button>,
}));

const mockFetch = vi.fn();

function setupFetchStub() { vi.stubGlobal('fetch', mockFetch); }

const mockRules = [
  {
    id: 'r1',
    companyId: 'test-company',
    name: 'Walmart purchases',
    conditionType: 'contains',
    conditionValue: 'WALMART',
    transactionDirection: 'any',
    glAccountId: 'acc-1',
    priority: 5,
    isActive: true,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    glAccount: { id: 'acc-1', code: '5010', name: 'Cost of Goods', accountType: 'expense' },
    _matchCount: 42,
  },
  {
    id: 'r2',
    companyId: 'test-company',
    name: 'Uber rides',
    conditionType: 'contains',
    conditionValue: 'UBER',
    transactionDirection: 'debit',
    glAccountId: 'acc-2',
    priority: 12,
    isActive: false,
    createdAt: '2026-01-15T00:00:00Z',
    updatedAt: '2026-01-15T00:00:00Z',
    glAccount: { id: 'acc-2', code: '6100', name: 'Transport', accountType: 'expense' },
    _matchCount: 8,
  },
];

function setupFetchSuccess(rules = mockRules) {
  mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
    if (url.includes('/api/bank-rules') && opts?.method === 'PUT') {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }
    if (url.includes('/api/bank-rules') && opts?.method === 'DELETE') {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }
    if (url.includes('/api/bank-rules')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: rules }) });
    }
    if (url.includes('/api/journal/accounts')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

describe('BankRulesPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupFetchStub();
  });

  it('renders page with rules table', async () => {
    setupFetchSuccess();
    render(<BankRulesPage />);

    expect(screen.getByText('bankRules.title')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('Walmart purchases')).toBeInTheDocument();
      expect(screen.getByText('Uber rides')).toBeInTheDocument();
    });
  });

  it('displays rule details including condition and match count', async () => {
    setupFetchSuccess();
    render(<BankRulesPage />);

    await waitFor(() => {
      expect(screen.getByText('Walmart purchases')).toBeInTheDocument();
    });

    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('5010')).toBeInTheDocument();
  });

  it('renders edit and delete action buttons for each rule', async () => {
    setupFetchSuccess();
    render(<BankRulesPage />);

    await waitFor(() => {
      expect(screen.getByText('Walmart purchases')).toBeInTheDocument();
    });

    const deleteButtons = screen.getAllByRole('button');
    expect(deleteButtons.length).toBeGreaterThan(0);
  });

  it('shows empty state when no rules exist', async () => {
    setupFetchSuccess([]);
    render(<BankRulesPage />);

    await waitFor(() => {
      expect(screen.getByText('bankRules.noRules')).toBeInTheDocument();
    });
  });

  it('shows loading skeleton while fetching', () => {
    mockFetch.mockImplementation(() => new Promise(() => {}));
    render(<BankRulesPage />);

    const skeletons = document.querySelectorAll('[data-slot="skeleton"]');
    expect(skeletons.length).toBeGreaterThan(0);
  });

  // ── Apply All enforcement dialog ─────────────────────────────

  describe('Apply All enforcement dialog', () => {
    function setupApplyAllFetch(applyAllResponse: Record<string, unknown>, rules = mockRules) {
      mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
        if (url.includes('/api/bank-rules/apply-all')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(applyAllResponse) });
        }
        if (url.includes('/api/bank-rules') && opts?.method === 'PUT') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        if (url.includes('/api/bank-rules') && opts?.method === 'DELETE') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        if (url.includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: rules }) });
        }
        if (url.includes('/api/journal/accounts')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    async function openApplyAllDialog() {
      const user = userEvent.setup();
      const headerBtn = screen.getByText('bankRules.applyAll');
      await user.click(headerBtn);
      await waitFor(() => {
        expect(screen.getByRole('dialog')).toBeInTheDocument();
      });
    }

    async function clickApplyAllInDialog() {
      const user = userEvent.setup();
      const dialog = screen.getByRole('dialog');
      const applyBtn = within(dialog).getByText('bankRules.applyAll');
      await user.click(applyBtn);
    }

    it('EXECUTED shows success result with matched count', async () => {
      setupApplyAllFetch({ status: 'EXECUTED', success: true, matched: 3, total: 3, remaining: 0, rulesApplied: [] });
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        expect(screen.getByText('3')).toBeInTheDocument();
        expect(screen.getByText('bankRules.transactionsCategorized')).toBeInTheDocument();
      });
    });

    it('EXECUTED with policyWarning shows warning banner', async () => {
      setupApplyAllFetch({
        status: 'EXECUTED', success: true, matched: 2, total: 2, remaining: 0, rulesApplied: [],
        policyWarning: { reasonCode: 'READINESS_NOT_MET', transactionCount: 2, profileId: 'standard-enforcement-v1', profileVersion: '1.0.0' },
      });
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        expect(screen.getByText('READINESS_NOT_MET')).toBeInTheDocument();
      });
    });

    it('EXECUTED matched=0 with no rules shows no-rules copy instead of a blank dialog', async () => {
      setupApplyAllFetch(
        { status: 'EXECUTED', success: true, matched: 0, total: 0, remaining: 0, rulesApplied: [] },
        [],
      );
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('bankRules.noRules')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        const dialog = screen.getByRole('dialog');
        expect(within(dialog).getByText('bankRules.noRules')).toBeInTheDocument();
        expect(within(dialog).queryByText('bankRules.transactionsCategorized')).not.toBeInTheDocument();
        expect(within(dialog).getByText('common.close')).toBeInTheDocument();
      });
    });

    it('EXECUTED matched=0 with nothing pending shows all-categorized copy', async () => {
      setupApplyAllFetch({ status: 'EXECUTED', success: true, matched: 0, total: 0, remaining: 0, rulesApplied: [] });
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        const dialog = screen.getByRole('dialog');
        expect(within(dialog).getByText('bankRules.applyNoneNothingPending')).toBeInTheDocument();
        expect(within(dialog).queryByText('bankRules.transactionsCategorized')).not.toBeInTheDocument();
      });
    });

    it('EXECUTED matched=0 with pending transactions shows no-match copy', async () => {
      setupApplyAllFetch({ status: 'EXECUTED', success: true, matched: 0, total: 5, remaining: 0, rulesApplied: [] });
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        const dialog = screen.getByRole('dialog');
        expect(within(dialog).getByText('bankRules.applyNoneNoMatch')).toBeInTheDocument();
      });
    });

    it('CONFIRMATION_REQUIRED shows confirmation prompt with decision details', async () => {
      setupApplyAllFetch({
        status: 'CONFIRMATION_REQUIRED',
        decision: { reasonCode: 'READINESS_NOT_MET', summary: 'Readiness not met', profileId: 'standard-enforcement-v1', profileVersion: '1.0.0', readinessStatus: 'NOT_READY' },
        context: { transactionCount: 12, matchedRuleCount: 3 },
      });
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        expect(screen.getByText('bankRules.confirmationRequired')).toBeInTheDocument();
        expect(screen.getByText('bankRules.applyAllReasons.readinessNotMet')).toBeInTheDocument();
        expect(screen.getByText('bankRules.applyAllReadiness.notReady')).toBeInTheDocument();
        expect(screen.getByText('bankRules.applyAllConfirmDesc.generic')).toBeInTheDocument();
        expect(screen.getByText('12')).toBeInTheDocument();
        // Internal policy codes and technical summary must never reach the UI
        expect(screen.queryByText('READINESS_NOT_MET')).not.toBeInTheDocument();
        expect(screen.queryByText('NOT_READY')).not.toBeInTheDocument();
        expect(screen.queryByText('Readiness not met')).not.toBeInTheDocument();
      });
    });

    it('CONFIRMATION_REQUIRED renders the ambiguity list before applying', async () => {
      setupApplyAllFetch({
        status: 'CONFIRMATION_REQUIRED',
        decision: { reasonCode: 'READINESS_NOT_MET', summary: 'Readiness not met', profileId: 'standard-enforcement-v1', profileVersion: '1.0.0', readinessStatus: 'NOT_READY' },
        context: { transactionCount: 12, matchedRuleCount: 3 },
        ambiguousTransactions: [
          {
            transactionId: 'tx-999999',
            candidates: [
              { ruleId: 'r1', ruleName: 'Walmart purchases', confidenceLabel: 'high', matchQuality: 0.9, specificityScore: 0.8, evaluatedConditions: [{ type: 'contains', detail: 'WALMART' }] },
              { ruleId: 'r2', ruleName: 'Uber rides', confidenceLabel: 'medium', matchQuality: 0.6, specificityScore: 0.4, evaluatedConditions: [{ type: 'contains', detail: 'UBER' }] },
            ],
          },
        ],
      });
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        const dialog = screen.getByRole('dialog');
        expect(within(dialog).getByText('bankRules.ambiguousTxTitle')).toBeInTheDocument();
        // Only the last 6 chars of the transaction id are shown, not the full id.
        expect(within(dialog).getByText(/999999/)).toBeInTheDocument();
        expect(within(dialog).getAllByText('Uber rides').length).toBeGreaterThanOrEqual(1);
        expect(within(dialog).getByText('bankRules.confidenceHigh')).toBeInTheDocument();
        expect(within(dialog).getByText('bankRules.confidenceMedium')).toBeInTheDocument();
      });
    });

    // Resolve dotted keys against a real locale so these tests assert the
    // actual human copy the user sees (not the key strings from the mock t).
    const makeLocaleT =
      (locale: unknown) =>
      (key: string): string => {
        const resolved = key
          .split('.')
          .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], locale);
        return typeof resolved === 'string' ? resolved : key;
      };

    const insufficientSampleConfirmation = {
      status: 'CONFIRMATION_REQUIRED',
      decision: {
        reasonCode: 'INSUFFICIENT_SAMPLE',
        summary: 'Rule "enforce-apply-all-insufficient" matched — INSUFFICIENT_SAMPLE. Action: CONFIRM.',
        profileId: 'standard-enforcement-v1',
        profileVersion: '1.0.0',
        readinessStatus: 'INSUFFICIENT_DATA',
      },
      context: { transactionCount: 4, matchedRuleCount: 2 },
    };

    // Locale-aware variant of openApplyAllDialog/clickApplyAllInDialog: with a
    // real locale active, buttons render their translated label, not the key.
    async function openApplyAllWith(realT: (key: string) => string) {
      const user = userEvent.setup();
      const headerBtn = screen.getByText(realT('bankRules.applyAll'));
      await user.click(headerBtn);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
      const dialog = screen.getByRole('dialog');
      const applyBtn = within(dialog).getByText(realT('bankRules.applyAll'));
      await user.click(applyBtn);
    }

    it('CONFIRMATION_REQUIRED renders human copy instead of internal codes (EN, real locale)', async () => {
      const realT = makeLocaleT(enLocale);
      mockLangState.t = realT;
      try {
        setupApplyAllFetch(insufficientSampleConfirmation);
        render(<BankRulesPage />);
        await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

        await openApplyAllWith(realT);

        await waitFor(() => {
          expect(screen.getByText('Insufficient history')).toBeInTheDocument();
          expect(screen.getByText('Insufficient data')).toBeInTheDocument();
          expect(screen.getByText('4')).toBeInTheDocument();
          expect(screen.getByText('2')).toBeInTheDocument();
        });
        expect(
          screen.getByText(
            'There is not enough history yet to apply these rules automatically without confirmation. Review the data and confirm if you want to continue.'
          )
        ).toBeInTheDocument();
        expect(screen.queryByText('INSUFFICIENT_SAMPLE')).not.toBeInTheDocument();
        expect(screen.queryByText('INSUFFICIENT_DATA')).not.toBeInTheDocument();
        expect(screen.queryByText('enforce-apply-all-insufficient')).not.toBeInTheDocument();
        expect(screen.queryByText('Action: CONFIRM')).not.toBeInTheDocument();
      } finally {
        mockLangState.t = tFn;
      }
    });

    it('CONFIRMATION_REQUIRED renders Spanish copy (ES, real locale)', async () => {
      const realT = makeLocaleT(esLocale);
      mockLangState.t = realT;
      try {
        setupApplyAllFetch(insufficientSampleConfirmation);
        render(<BankRulesPage />);
        await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

        await openApplyAllWith(realT);

        await waitFor(() => {
          expect(screen.getByText('Historial insuficiente')).toBeInTheDocument();
          expect(screen.getByText('Datos insuficientes')).toBeInTheDocument();
        });
        expect(
          screen.getByText(
            'Todavía no hay suficiente historial para aplicar estas reglas automáticamente sin confirmación. Revisá los datos y confirmá si querés continuar.'
          )
        ).toBeInTheDocument();
        expect(screen.queryByText('INSUFFICIENT_SAMPLE')).not.toBeInTheDocument();
        expect(screen.queryByText('INSUFFICIENT_DATA')).not.toBeInTheDocument();
        expect(screen.queryByText('enforce-apply-all-insufficient')).not.toBeInTheDocument();
      } finally {
        mockLangState.t = tFn;
      }
    });

    it('matched=0 no-rules result renders human Spanish copy (ES, real locale)', async () => {
      const realT = makeLocaleT(esLocale);
      mockLangState.t = realT;
      try {
        setupApplyAllFetch(
          { status: 'EXECUTED', success: true, matched: 0, total: 0, remaining: 0, rulesApplied: [] },
          [],
        );
        render(<BankRulesPage />);
        await waitFor(() =>
          expect(screen.getByText('No hay reglas de categorización configuradas.')).toBeInTheDocument(),
        );

        await openApplyAllWith(realT);

        await waitFor(() => {
          const dialog = screen.getByRole('dialog');
          expect(within(dialog).getByText('No hay reglas de categorización configuradas.')).toBeInTheDocument();
          expect(within(dialog).getByText('Cerrar')).toBeInTheDocument();
          // A missing locale key falls back to the raw key (e.g. "common.close")
          // and leaks into the UI — no dotted i18n key may appear in the dialog.
          expect(within(dialog).queryByText(/^[a-z][a-zA-Z]*\.[a-zA-Z.]+$/)).not.toBeInTheDocument();
        });
      } finally {
        mockLangState.t = tFn;
      }
    });

    it('CONFIRMATION_REQUIRED Cancel resets dialog', async () => {
      setupApplyAllFetch({
        status: 'CONFIRMATION_REQUIRED',
        decision: { reasonCode: 'READINESS_NOT_MET', summary: 'Readiness not met', profileId: 'standard-enforcement-v1', profileVersion: '1.0.0', readinessStatus: 'NOT_READY' },
        context: { transactionCount: 12, matchedRuleCount: 3 },
      });
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        expect(screen.getByText('bankRules.confirmationRequired')).toBeInTheDocument();
      });

      const user = userEvent.setup();
      const cancelBtn = screen.getByText('common.cancel');
      await user.click(cancelBtn);

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });
    });

    it('Confirming CONFIRMATION_REQUIRED sends confirmed:true and shows EXECUTED', async () => {
      let callCount = 0;
      mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
        if (url.includes('/api/bank-rules/apply-all') && opts?.method === 'POST') {
          callCount++;
          if (callCount === 1) {
            return Promise.resolve({
              ok: true,
              json: () => Promise.resolve({
                status: 'CONFIRMATION_REQUIRED',
                decision: { reasonCode: 'READINESS_NOT_MET', summary: 'Please confirm', profileId: 'standard-enforcement-v1', profileVersion: '1.0.0', readinessStatus: 'NOT_READY' },
                context: { transactionCount: 12, matchedRuleCount: 3 },
              }),
            });
          }
          const body = JSON.parse(opts?.body as string);
          expect(body.confirmed).toBe(true);
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ status: 'EXECUTED', success: true, matched: 12, total: 12, remaining: 0, rulesApplied: [] }),
          });
        }
        if (url.includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: mockRules }) });
        }
        if (url.includes('/api/journal/accounts')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        expect(screen.getByText('bankRules.confirmationRequired')).toBeInTheDocument();
      });

      const user = userEvent.setup();
      const confirmBtn = screen.getByText('common.confirm');
      await user.click(confirmBtn);

      await waitFor(() => {
        expect(screen.getByText('12')).toBeInTheDocument();
        expect(screen.getByText('bankRules.transactionsCategorized')).toBeInTheDocument();
      });
    });

    it('BLOCKED shows blocked error with reason', async () => {
      setupApplyAllFetch({
        status: 'BLOCKED',
        reasonCode: 'HIGH_RISK',
        summary: 'High risk divergence blocks execution',
        profileId: 'standard-enforcement-v1',
        profileVersion: '1.0.0',
      });
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        expect(screen.getByText('bankRules.applyAllBlocked')).toBeInTheDocument();
        expect(screen.getByText('HIGH_RISK')).toBeInTheDocument();
        expect(screen.getByText('High risk divergence blocks execution')).toBeInTheDocument();
      });
    });

    it('API error shows error toast', async () => {
      mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
        if (url.includes('/api/bank-rules/apply-all')) {
          return Promise.resolve({ ok: false, json: () => Promise.resolve({ error: 'Server error' }) });
        }
        if (url.includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: mockRules }) });
        }
        if (url.includes('/api/journal/accounts')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });

      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      await openApplyAllDialog();
      await clickApplyAllInDialog();

      await waitFor(() => {
        expect(toast.error).toHaveBeenCalledWith('bankRules.errors.applyAllFailed');
      });
    });
  });


  it('changes only the checked rules with the opposite status after bulk confirmation', async () => {
    const bulkRules = [
      { ...mockRules[0], name: 'Selected active' },
      { ...mockRules[1], name: 'Selected scoped inactive', conditions: [{field:'description',operator:'contains',value:'TEST'}, {field:'bankAccountId',operator:'equals',value:'bank-example'}] },
      { ...mockRules[1], id: 'r3', name: 'Selected generic inactive' },
      { ...mockRules[0], id: 'r4', name: 'Not selected' },
    ];
    setupFetchSuccess(bulkRules);
    const user = userEvent.setup();
    render(<BankRulesPage />);
    async function check(name: string) {
      const row = (await screen.findByText(name)).closest('tr')!;
      await user.click(within(row).getByRole('checkbox'));
    }
    expect(screen.queryByRole('button', {name:'bankRules.bulkActivate'})).not.toBeInTheDocument();
    expect(screen.getByTestId('analyze-statement-btn')).toBeVisible();
    expect(screen.getByRole('button', {name:'bankRules.applyAll'})).toBeVisible();
    expect(screen.getByRole('button', {name:'bankRules.newRule'})).toBeVisible();
    await check('Selected active'); await check('Selected scoped inactive'); await check('Selected generic inactive');
    expect(screen.queryByTestId('analyze-statement-btn')).not.toBeInTheDocument();
    expect(screen.getByRole('button', {name:'bankRules.applyAll'})).toBeVisible();
    expect(screen.getByRole('button', {name:'bankRules.newRule'})).toBeVisible();
    const writeCalls = () => mockFetch.mock.calls.filter(([,init]) => init?.method === 'POST' || init?.method === 'PUT');
    await user.click(screen.getByRole('button', {name:'bankRules.bulkActivate'}));
    let dialog = screen.getByRole('alertdialog');
    expect(within(dialog).queryByText('Selected active')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button',{name:'common.cancel'}));
    expect(writeCalls()).toHaveLength(0);
    await user.click(screen.getByRole('button', {name:'bankRules.bulkActivate'}));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button',{name:'common.confirm'}));
    await waitFor(()=>expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(writeCalls().map(([url,init])=>[url,init.method])).toEqual([
      ['/api/bank-rules/r2/activate?companyId=test-company','POST'],
      ['/api/bank-rules/r3?companyId=test-company','PUT'],
    ]);
    expect(JSON.parse(writeCalls()[1][1].body)).toMatchObject({isActive:true});
    await check('Selected active'); await check('Selected scoped inactive');
    await user.click(screen.getByRole('button', {name:'bankRules.bulkDeactivate'}));
    dialog = screen.getByRole('alertdialog');
    expect(within(dialog).queryByText('Selected scoped inactive')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button',{name:'common.confirm'}));
    await waitFor(()=>expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(writeCalls()).toHaveLength(3);
    expect(writeCalls()[2][0]).toBe('/api/bank-rules/r1?companyId=test-company');
    expect(JSON.parse(writeCalls()[2][1].body)).toMatchObject({isActive:false});
  });

  it('keeps statement analysis as the only review entry in Bank Rules', async () => {
    setupFetchSuccess();
    render(<BankRulesPage />);
    await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());
    expect(screen.getByTestId('analyze-statement-btn')).toBeEnabled();
    expect(screen.queryByTestId('review-movements-btn')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'bankRules.aiActions' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'learning.classifyEntities' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'settings.aiRuleGenerator' })).not.toBeInTheDocument();
  });

  describe('Fase 3 — activation is explicit and separate from applying to history', () => {

    it.each(['inactive', 'active', 'activation fails'] as const)(
      'saves a suggested rule as requested: %s',
      async (outcome) => {
        setupFetchSuccess();
        const fallback = mockFetch.getMockImplementation()!;
        const writes: { url: string; body: Record<string, unknown> }[] = [];
        mockFetch.mockImplementation((url: string, init?: RequestInit) => {
          if (url.startsWith('/api/bank-rules/preview')) {
            return Promise.resolve({ ok: true, json: async () => ({ matchCount: 0, sample: [], window: { movements: 0, from: null, to: null } }) });
          }
          if (init?.method === 'POST' || init?.method === 'PUT') {
            writes.push({ url, body: JSON.parse(String(init.body ?? '{}')) });
            if (url.includes('/activate?')) return Promise.resolve({ ok: outcome !== 'activation fails', status: 400 });
            return Promise.resolve({ ok: true, json: async () => ({ data: { id: 'created-draft' } }) });
          }
          return fallback(url, init);
        });
        const user = userEvent.setup();
        render(<BankRulesPage />);
        await user.click(await screen.findByRole('button', { name: 'bankRules.analyzeStatement' }));
        await user.click(await screen.findByRole('button', { name: 'Test suggested rule' }));
        const dialog = await screen.findByRole('dialog');
        const status = within(dialog).getByRole('switch');
        expect(status).not.toBeChecked();
        expect(status).toBeEnabled();
        await within(dialog).findByTestId('rule-draft-preview-count');
        if (outcome !== 'inactive') await user.click(status);
        await user.click(within(dialog).getByText('common.save'));
        if (outcome !== 'inactive') {
          const confirmation = await screen.findByTestId('activate-rule-confirm');
          expect(writes).toEqual([]);
          await user.click(within(confirmation).getByRole('button', { name: 'accounts.activate' }));
        }
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(suggestionSaved).toHaveBeenCalledOnce();
        expect(writes[0]).toMatchObject({
          url: '/api/bank-rules?companyId=test-company',
          body: { isActive: false, conditions: [
            { field: 'description', operator: 'starts_with', value: 'EXAMPLE CARDS' },
            { field: 'description', operator: 'contains', value: 'INDN:JANE SAMPLE CO ID:' },
            { field: 'bankAccountId', operator: 'equals', value: 'bank-example' },
          ] },
        });
        expect(writes.map(call => call.url)).toEqual(outcome === 'inactive'
          ? ['/api/bank-rules?companyId=test-company']
          : ['/api/bank-rules?companyId=test-company', '/api/bank-rules/created-draft/activate?companyId=test-company']);
        if (outcome === 'activation fails') {
          expect(toast.error).toHaveBeenCalledWith('bankRules.errors.savedInactiveActivationFailed');
        }
      },
    );

    async function openEditModalFor(ruleName: string) {
      const user = userEvent.setup();
      const row = screen.getByText(ruleName).closest('tr');
      if (!row) throw new Error('row not found');
      await user.dblClick(row as HTMLElement);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
      return screen.getByRole('dialog');
    }

    it('(a) cancelling the activation confirmation writes nothing: the draft stays inactive', async () => {
      setupFetchSuccess();
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Uber rides')).toBeInTheDocument());

      const dialog = await openEditModalFor('Uber rides');
      const user = userEvent.setup();
      // Draft is inactive; the user flips the status switch and saves.
      await user.click(within(dialog).getByRole('switch'));
      await user.click(within(dialog).getByText('common.save'));

      // An explicit confirmation step appears BEFORE any write.
      const confirm = await screen.findByTestId('activate-rule-confirm');
      await user.click(within(confirm).getByText('common.cancel'));

      // Nothing was written: no PUT for the draft, no apply/activate/movement calls.
      const putCalls = mockFetch.mock.calls.filter(
        ([url, init]) =>
          String(url).includes('/api/bank-rules/r2') && (init as RequestInit | undefined)?.method === 'PUT',
      );
      expect(putCalls).toHaveLength(0);
      const writeCalls = mockFetch.mock.calls.filter(([url]) =>
        /apply|activate|transactions/.test(String(url)),
      );
      expect(writeCalls).toHaveLength(0);
    });

    it('(b) Activar only flips the draft to active — no movement or history writes', async () => {
      setupFetchSuccess();
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Uber rides')).toBeInTheDocument());

      const dialog = await openEditModalFor('Uber rides');
      const user = userEvent.setup();
      await user.click(within(dialog).getByRole('switch'));
      await user.click(within(dialog).getByText('common.save'));
      const confirm = await screen.findByTestId('activate-rule-confirm');

      // Plain language: what the rule will do and on which account,
      // plus the note that applying to history is a separate step.
      expect(within(confirm).getByText('Uber rides')).toBeInTheDocument();
      expect(within(confirm).getByText(/'UBER'/)).toBeInTheDocument();
      expect(within(confirm).getByText('6100')).toBeInTheDocument();
      expect(within(confirm).getByText('learning.ruleConsequence')).toBeInTheDocument();

      await user.click(within(confirm).getByRole('button', { name: 'accounts.activate' }));

      await waitFor(() => {
        const put = mockFetch.mock.calls.find(
          ([url, init]) =>
            String(url).endsWith('/api/bank-rules/r2') && (init as RequestInit | undefined)?.method === 'PUT',
        );
        expect(put).toBeDefined();
        expect(JSON.parse((put![1] as RequestInit).body as string)).toMatchObject({
          isActive: true,
          companyId: 'test-company',
        });
      });

      // Activation only: no request touches movements or history application.
      const historyCalls = mockFetch.mock.calls.filter(([url]) =>
        /apply|activate|apply-preview|transactions/.test(String(url)),
      );
      expect(historyCalls).toHaveLength(0);
    });
  });

  // ── Editing must never reshape the stored rule ─────────────────
  describe('editing sends back the rule that was loaded, not a rebuilt one', () => {
    const baseRule = {
      companyId: 'test-company',
      conditionType: 'contains',
      conditionValue: 'WALMART',
      transactionDirection: 'any',
      glAccountId: 'acc-1',
      priority: 5,
      isActive: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      glAccount: { id: 'acc-1', code: '5010', name: 'Cost of Goods', accountType: 'expense' },
      _matchCount: 3,
    };

    // Two conditions (description + amount) with distinct bifurcated accounts.
    const twoConditionRule = {
      ...baseRule,
      id: 'r-two',
      name: 'Two conditions',
      conditions: [
        { field: 'description', operator: 'contains', value: 'WALMART' },
        { field: 'amount', operator: 'amount_greater', value: '1000' },
      ],
      debitGlAccountId: 'acc-debit',
      creditGlAccountId: 'acc-credit',
    };

    // Purely bifurcated rule: no legacy glAccountId at all.
    const bifurcatedRule = {
      ...baseRule,
      id: 'r-bifurcated',
      name: 'Bifurcated accounts',
      glAccountId: null,
      glAccount: null,
      conditions: [{ field: 'description', operator: 'contains', value: 'WALMART' }],
      debitGlAccountId: 'acc-debit',
      creditGlAccountId: 'acc-credit',
    };

    async function openEditModalFor(ruleName: string) {
      const user = userEvent.setup();
      const row = screen.getByText(ruleName).closest('tr');
      if (!row) throw new Error('row not found');
      await user.dblClick(row as HTMLElement);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
      return screen.getByRole('dialog');
    }

    function putBodyFor(ruleId: string) {
      const call = mockFetch.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith(`/api/bank-rules/${ruleId}`) &&
          (init as RequestInit | undefined)?.method === 'PUT',
      );
      if (!call) return null;
      return JSON.parse((call[1] as RequestInit).body as string);
    }

    it('an unrelated edit sends every loaded condition back unchanged', async () => {
      setupFetchSuccess([twoConditionRule]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Two conditions')).toBeInTheDocument());

      const dialog = await openEditModalFor('Two conditions');
      const user = userEvent.setup();
      const nameInput = within(dialog).getByLabelText('bankRules.ruleName');
      await user.clear(nameInput);
      await user.type(nameInput, 'Two conditions renamed');
      await user.click(within(dialog).getByText('common.save'));

      await waitFor(() => expect(putBodyFor('r-two')).not.toBeNull());

      const body = putBodyFor('r-two');
      expect(body.name).toBe('Two conditions renamed');
      expect(body.conditions).toEqual(twoConditionRule.conditions);
      expect(body.conditions).toHaveLength(2);
    });

    it('an unrelated edit never collapses distinct debit/credit accounts', async () => {
      setupFetchSuccess([twoConditionRule]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Two conditions')).toBeInTheDocument());

      const dialog = await openEditModalFor('Two conditions');
      const user = userEvent.setup();
      const nameInput = within(dialog).getByLabelText('bankRules.ruleName');
      await user.type(nameInput, '!');
      await user.click(within(dialog).getByText('common.save'));

      await waitFor(() => expect(putBodyFor('r-two')).not.toBeNull());

      // Untouched account fields must stay out of the request: sending them
      // back recomputed overwrites the rule and defeats the server's guard.
      const body = putBodyFor('r-two');
      expect(body).not.toHaveProperty('debitGlAccountId');
      expect(body).not.toHaveProperty('creditGlAccountId');
      expect(body).not.toHaveProperty('glAccountId');
    });

    it('saving a rule whose accounts are purely bifurcated is permitted', async () => {
      setupFetchSuccess([bifurcatedRule]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Bifurcated accounts')).toBeInTheDocument());

      const dialog = await openEditModalFor('Bifurcated accounts');
      const user = userEvent.setup();
      const saveBtn = within(dialog).getByText('common.save');
      expect(saveBtn).toBeEnabled();
      await user.click(saveBtn);

      await waitFor(() => expect(putBodyFor('r-bifurcated')).not.toBeNull());
      expect(putBodyFor('r-bifurcated').companyId).toBe('test-company');
      expect(putBodyFor('r-bifurcated').conditions).toEqual(bifurcatedRule.conditions);
    });

    it('opening a bifurcated rule shows both accounts and saving without touching them keeps them', async () => {
      setupFetchSuccess([bifurcatedRule]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Bifurcated accounts')).toBeInTheDocument());

      const dialog = await openEditModalFor('Bifurcated accounts');
      expect(within(dialog).getByTestId('account-selector:bankRules.debitAccount')).toHaveValue(
        'acc-debit',
      );
      expect(within(dialog).getByTestId('account-selector:bankRules.creditAccount')).toHaveValue(
        'acc-credit',
      );

      const user = userEvent.setup();
      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), '!');
      await user.click(within(dialog).getByText('common.save'));

      await waitFor(() => expect(putBodyFor('r-bifurcated')).not.toBeNull());
      const body = putBodyFor('r-bifurcated');
      expect(body).not.toHaveProperty('debitGlAccountId');
      expect(body).not.toHaveProperty('creditGlAccountId');
      expect(body).not.toHaveProperty('glAccountId');
    });

    it('creating a rule keeps the simple-form condition and sends the account pair for Both', async () => {
      setupFetchSuccess([mockRules[0]]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      const user = userEvent.setup();
      await user.click(screen.getByText('bankRules.newRule'));
      const dialog = await screen.findByRole('dialog');

      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'New rule');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        'acc-debit',
      );
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.creditAccount'),
        'acc-credit',
      );
      await user.click(within(dialog).getByText('common.save'));

      // A rule created as active still goes through the activation confirmation.
      const confirm = await screen.findByTestId('activate-rule-confirm');
      await user.click(within(confirm).getByRole('button', { name: 'accounts.activate' }));

      await waitFor(() => {
        expect(
          mockFetch.mock.calls.find(
            ([url, init]) =>
              String(url).endsWith('/api/bank-rules') &&
              (init as RequestInit | undefined)?.method === 'POST',
          ),
        ).toBeDefined();
      });

      const post = mockFetch.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith('/api/bank-rules') &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
      const body = JSON.parse((post![1] as RequestInit).body as string);
      expect(body).toMatchObject({
        companyId: 'test-company',
        name: 'New rule',
        conditionType: 'contains',
        transactionDirection: 'any',
        debitGlAccountId: 'acc-debit',
        creditGlAccountId: 'acc-credit',
      });
      expect(body).not.toHaveProperty('glAccountId');
      expect(body.conditions).toEqual([{ field: 'description', operator: 'contains', value: '' }]);
    });
  });

  // ── Deshacer aplicación (rollback de un lote aplicado) ─────────────
  describe('Deshacer aplicación (rollback de un lote aplicado)', () => {
    const appliedBatches = [
      {
        id: 'app-1',
        ruleName: 'Regla supermercado',
        appliedAt: '2026-02-01T10:00:00.000Z',
        transactionCount: 7,
      },
      {
        id: 'app-2',
        ruleName: 'Regla transporte',
        appliedAt: '2026-02-02T11:30:00.000Z',
        transactionCount: 3,
      },
    ];

    const reconciledMessage =
      'Cannot revert: 2 transaction(s) are already reconciled (tx-a, tx-b). Unreconcile them before reverting.';

    function rollbackCalls() {
      return mockFetch.mock.calls.filter(
        ([url, init]) =>
          String(url).includes('/rollback') &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
    }

    function batchListFetches() {
      return mockFetch.mock.calls.filter(
        ([url]) =>
          String(url).includes('/api/bank-rules/applications') && !String(url).includes('/rollback'),
      ).length;
    }

    function setupRollbackFetch(
      batches: unknown[] = appliedBatches,
      rollbackResponse: (url: string) => Promise<unknown> = () =>
        Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ status: 'reverted' }) }),
    ) {
      mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
        if (String(url).includes('/rollback')) {
          return rollbackResponse(String(url));
        }
        if (String(url).includes('/api/bank-rules/applications')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: batches }) });
        }
        if (String(url).includes('/api/bank-rules') && opts?.method === 'PUT') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        if (String(url).includes('/api/bank-rules') && opts?.method === 'DELETE') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        if (String(url).includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: mockRules }) });
        }
        if (String(url).includes('/api/journal/accounts')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    async function openUndoConfirmation(batchId: string) {
      const user = userEvent.setup();
      await user.click(await screen.findByTestId(`undo-application-${batchId}`));
      const confirm = await screen.findByTestId('undo-application-confirm');
      return { user, confirm };
    }

    it('asks the applications list for the active company so a company context exists', async () => {
      setupRollbackFetch();
      render(<BankRulesPage />);

      await screen.findByTestId('applied-batch-app-1');
      const listCalls = mockFetch.mock.calls.filter(([url]) =>
        String(url).includes('/api/bank-rules/applications'),
      );
      expect(listCalls.length).toBeGreaterThan(0);
      expect(String(listCalls[0][0])).toBe(
        '/api/bank-rules/applications?companyId=test-company',
      );
    });

    it('lists the applied batches and asks for confirmation before sending anything', async () => {
      setupRollbackFetch();
      render(<BankRulesPage />);

      const batch = await screen.findByTestId('applied-batch-app-1');
      expect(within(batch).getByText('Regla supermercado')).toBeInTheDocument();
      expect(within(batch).getByText('7')).toBeInTheDocument();

      const undoButton = screen.getByTestId('undo-application-app-1');
      expect(undoButton).toHaveTextContent('bankRules.appliedBatches.undo');
      expect(rollbackCalls()).toHaveLength(0);

      const { user, confirm } = await openUndoConfirmation('app-1');
      expect(
        within(confirm).getByText('bankRules.appliedBatches.undoConfirmTitle'),
      ).toBeInTheDocument();

      // Nothing is sent until the user confirms.
      expect(rollbackCalls()).toHaveLength(0);

      // Cancelling writes nothing and closes the confirmation.
      await user.click(within(confirm).getByText('common.cancel'));
      await waitFor(() =>
        expect(screen.queryByTestId('undo-application-confirm')).not.toBeInTheDocument(),
      );
      expect(rollbackCalls()).toHaveLength(0);
    });

    it('confirming calls the rollback endpoint with the batch id, then refreshes and confirms', async () => {
      setupRollbackFetch();
      render(<BankRulesPage />);

      const { user, confirm } = await openUndoConfirmation('app-2');
      const fetchesBefore = batchListFetches();

      await user.click(within(confirm).getByTestId('undo-application-confirm-btn'));

      await waitFor(() => expect(rollbackCalls()).toHaveLength(1));
      expect(String(rollbackCalls()[0][0])).toBe(
        '/api/bank-rules/applications/app-2/rollback?companyId=test-company',
      );

      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith('bankRules.appliedBatches.undoSuccess'),
      );
      await waitFor(() => expect(batchListFetches()).toBeGreaterThan(fetchesBefore));
      await waitFor(() =>
        expect(screen.queryByTestId('undo-application-confirm')).not.toBeInTheDocument(),
      );
    });

    it('a 409 for reconciled movements shows the server message as-is and reports no success', async () => {
      setupRollbackFetch(appliedBatches, () =>
        Promise.resolve({
          ok: false,
          status: 409,
          json: () => Promise.resolve({ error: reconciledMessage, code: 'CONFLICT' }),
        }),
      );
      render(<BankRulesPage />);

      const { user, confirm } = await openUndoConfirmation('app-1');
      await user.click(within(confirm).getByTestId('undo-application-confirm-btn'));

      await waitFor(() => expect(rollbackCalls()).toHaveLength(1));

      const error = await screen.findByTestId('undo-application-error');
      expect(error.textContent).toBe(reconciledMessage);
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.queryByText('bankRules.appliedBatches.undoSuccess')).not.toBeInTheDocument();
      // The batch is still applied: nothing was undone.
      expect(screen.getByTestId('applied-batch-app-1')).toBeInTheDocument();
    });

    it('never offers the action for a batch with nothing applied', async () => {
      setupRollbackFetch([
        {
          id: 'app-empty',
          ruleName: 'Regla sin movimientos',
          appliedAt: '2026-02-03T09:00:00.000Z',
          transactionCount: 0,
        },
      ]);
      render(<BankRulesPage />);

      expect(await screen.findByTestId('applied-batch-app-empty')).toBeInTheDocument();
      expect(screen.queryByTestId('undo-application-app-empty')).not.toBeInTheDocument();
    });

    it('states the rule and the movement count in Spanish before undoing (ES, real locale)', async () => {
      const resolveLocale =
        (locale: unknown) =>
        (key: string): string => {
          const resolved = key
            .split('.')
            .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], locale);
          return typeof resolved === 'string' ? resolved : key;
        };
      const realT = resolveLocale(esLocale);
      mockLangState.t = realT;
      try {
        setupRollbackFetch();
        render(<BankRulesPage />);

        const { confirm } = await openUndoConfirmation('app-1');

        expect(within(confirm).getByText('Deshacer aplicación')).toBeInTheDocument();
        expect(
          within(confirm).getByText(
            'Se van a deshacer los movimientos aplicados por la regla "Regla supermercado". Movimientos afectados: 7.',
          ),
        ).toBeInTheDocument();
        expect(rollbackCalls()).toHaveLength(0);
      } finally {
        mockLangState.t = tFn;
      }
    });
  });
  // ── Amount conditions must be stored with the amount field ─────────
  describe('amount conditions are stored with the amount field', () => {
    const baseRule = {
      companyId: 'test-company',
      transactionDirection: 'any',
      glAccountId: 'acc-1',
      priority: 5,
      isActive: true,
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      glAccount: { id: 'acc-1', code: '5010', name: 'Cost of Goods', accountType: 'expense' },
      _matchCount: 0,
    };

    function amountRule(
      id: string,
      conditionType: 'amount_greater' | 'amount_less',
      conditionValue: string,
    ) {
      return {
        ...baseRule,
        id,
        name: 'Monto',
        conditionType,
        conditionValue,
        conditions: [{ field: 'amount', operator: conditionType, value: conditionValue }],
      };
    }

    function descriptionRule() {
      return {
        ...baseRule,
        id: 'r-desc',
        name: 'Comercio',
        conditionType: 'contains',
        conditionValue: 'WALMART',
        conditions: [{ field: 'description', operator: 'contains', value: 'WALMART' }],
      };
    }

    async function openEditModal(ruleName: string) {
      const user = userEvent.setup();
      const row = screen.getByText(ruleName).closest('tr');
      if (!row) throw new Error('row not found');
      await user.dblClick(row as HTMLElement);
      await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
      return { user, dialog: screen.getByRole('dialog') };
    }

    function putBodyFor(ruleId: string) {
      const call = mockFetch.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith(`/api/bank-rules/${ruleId}`) &&
          (init as RequestInit | undefined)?.method === 'PUT',
      );
      if (!call) return null;
      return JSON.parse((call[1] as RequestInit).body as string);
    }

    it('editing an amount_greater rule keeps the amount field', async () => {
      setupFetchSuccess([amountRule('r-gt', 'amount_greater', '50000')]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Monto')).toBeInTheDocument());

      const { user, dialog } = await openEditModal('Monto');
      const valueInput = within(dialog).getByPlaceholderText('1000');
      await user.clear(valueInput);
      await user.type(valueInput, '75000');
      await user.click(within(dialog).getByText('common.save'));

      await waitFor(() => expect(putBodyFor('r-gt')).not.toBeNull());
      expect(putBodyFor('r-gt').conditions).toEqual([
        { field: 'amount', operator: 'amount_greater', value: '75000' },
      ]);
    });

    it('editing an amount_less rule keeps the amount field', async () => {
      setupFetchSuccess([amountRule('r-lt', 'amount_less', '30000')]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Monto')).toBeInTheDocument());

      const { user, dialog } = await openEditModal('Monto');
      const valueInput = within(dialog).getByPlaceholderText('1000');
      await user.clear(valueInput);
      await user.type(valueInput, '25000');
      await user.click(within(dialog).getByText('common.save'));

      await waitFor(() => expect(putBodyFor('r-lt')).not.toBeNull());
      expect(putBodyFor('r-lt').conditions).toEqual([
        { field: 'amount', operator: 'amount_less', value: '25000' },
      ]);
    });

    it('rejects a non-numeric amount value with a message and saves nothing', async () => {
      setupFetchSuccess([amountRule('r-gt', 'amount_greater', '50000')]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Monto')).toBeInTheDocument());

      const { user, dialog } = await openEditModal('Monto');
      const valueInput = within(dialog).getByPlaceholderText('1000');
      await user.clear(valueInput);
      await user.type(valueInput, 'cincuenta mil');

      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'bankRules.errors.amountValueMustBeNumber',
      );
      const saveButton = within(dialog).getByText('common.save');
      expect(saveButton).toBeDisabled();
      await user.click(saveButton);
      expect(putBodyFor('r-gt')).toBeNull();
    });

    it('a description condition still stores the description field', async () => {
      setupFetchSuccess([descriptionRule()]);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Comercio')).toBeInTheDocument());

      const { user, dialog } = await openEditModal('Comercio');
      const valueInput = within(dialog).getByPlaceholderText('WALMART');
      await user.clear(valueInput);
      await user.type(valueInput, 'TARGET');
      await user.click(within(dialog).getByText('common.save'));

      await waitFor(() => expect(putBodyFor('r-desc')).not.toBeNull());
      expect(putBodyFor('r-desc').conditions).toEqual([
        { field: 'description', operator: 'contains', value: 'TARGET' },
      ]);
    });
  });

  describe('the condition preview really says how many movements the draft matches', () => {
    const matched = {
      matchCount: 23,
      sample: [
        { id: 'm1', date: '2026-01-02T00:00:00.000Z', description: 'WALMART SUPERCENTER', amount: -100 },
        { id: 'm2', date: '2026-01-03T00:00:00.000Z', description: 'WALMART REFUND', amount: 50 },
      ],
      window: {
        movements: 140,
        from: '2026-01-01T00:00:00.000Z',
        to: '2026-02-28T00:00:00.000Z',
      },
    };

    function setupPreviewFetch(body: unknown = matched, rules = mockRules) {
      mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
        if (String(url).includes('/api/bank-rules/preview')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
        }
        if (String(url).includes('/api/bank-rules') && opts?.method === 'POST') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: {} }) });
        }
        if (String(url).includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: rules }) });
        }
        if (String(url).includes('/api/journal/accounts')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    function previewCalls() {
      return mockFetch.mock.calls.filter(([url]) =>
        String(url).includes('/api/bank-rules/preview'),
      );
    }

    function previewBodies() {
      return previewCalls().map(([, init]) => JSON.parse((init as RequestInit).body as string));
    }

    async function openNewRuleForm() {
      const user = userEvent.setup();
      await user.click(screen.getByText('bankRules.newRule'));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
      return { user, dialog: screen.getByRole('dialog') };
    }

    it('shows the real count, the sample and the window the count was measured over', async () => {
      setupPreviewFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await user.type(within(dialog).getByPlaceholderText('WALMART'), 'WALMART');

      await waitFor(() =>
        expect(within(dialog).getByTestId('rule-draft-preview-count')).toHaveTextContent(
          'bankRules.previewMatches',
        ),
      );
      expect(within(dialog).getByTestId('rule-draft-preview-window')).toHaveTextContent(
        'bankRules.previewWindow',
      );
      expect(within(dialog).getByText('WALMART SUPERCENTER')).toBeInTheDocument();
      expect(within(dialog).getByText('WALMART REFUND')).toBeInTheDocument();
      // Debounced: the whole value is sent once, not one request per keystroke.
      expect(previewBodies()).toEqual([
        {
          conditionType: 'contains',
          conditionValue: 'WALMART',
          conditions: [{ field: 'description', operator: 'contains', value: 'WALMART' }],
          transactionDirection: 'any',
        },
      ]);
      // The plain-language sentence stays, as secondary detail.
      expect(within(dialog).getByText(/bankRules.description/)).toBeInTheDocument();
    });

    it('asks nothing before a condition value exists and keeps the hint', async () => {
      setupPreviewFetch();
      render(<BankRulesPage />);
      const { dialog } = await openNewRuleForm();

      expect(within(dialog).getByText(/bankRules.conditionPreviewHint/)).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(previewCalls()).toHaveLength(0);
    });

    it('asks the preview for the active company so a company context exists', async () => {
      setupPreviewFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await user.type(within(dialog).getByPlaceholderText('WALMART'), 'WALMART');

      await waitFor(() => expect(previewCalls().length).toBeGreaterThan(0));
      expect(String(previewCalls()[0][0])).toBe(
        '/api/bank-rules/preview?companyId=test-company',
      );
    });

    it('says plainly when nothing matches', async () => {
      setupPreviewFetch({ matchCount: 0, sample: [], window: matched.window });
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await user.type(within(dialog).getByPlaceholderText('WALMART'), 'NOEXISTE');

      await waitFor(() =>
        expect(within(dialog).getByTestId('rule-draft-preview-count')).toHaveTextContent(
          'bankRules.previewNone',
        ),
      );
    });

    function postCalls() {
      return mockFetch.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith('/api/bank-rules') &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
    }

    async function fillNewRule(dialog: HTMLElement, user: ReturnType<typeof userEvent.setup>) {
      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'Walmart rule');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        'acc-debit',
      );
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.creditAccount'),
        'acc-credit',
      );
      await user.type(within(dialog).getByPlaceholderText('WALMART'), 'WALMART');
    }

    it('saving active with matches asks for confirmation with the count and sends nothing before confirming', async () => {
      setupPreviewFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await fillNewRule(dialog, user);
      await waitFor(() =>
        expect(within(dialog).getByTestId('rule-draft-preview-count')).toHaveTextContent(
          'bankRules.previewMatches',
        ),
      );
      const previewsBefore = previewCalls().length;

      await user.click(within(dialog).getByText('common.save'));

      const confirm = await screen.findByTestId('activate-rule-confirm');
      expect(within(confirm).getByTestId('activate-rule-confirm-matches')).toHaveTextContent('23');
      expect(postCalls()).toHaveLength(0);
      expect(previewCalls().length).toBe(previewsBefore);

      await user.click(within(confirm).getByRole('button', { name: 'accounts.activate' }));
      await waitFor(() => expect(postCalls()).toHaveLength(1));
      // Reuses the count already fetched for the preview.
      expect(previewCalls().length).toBe(previewsBefore);
    });

    it('saving active with zero matches needs no extra step', async () => {
      setupPreviewFetch({ matchCount: 0, sample: [], window: matched.window });
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await fillNewRule(dialog, user);
      await waitFor(() =>
        expect(within(dialog).getByTestId('rule-draft-preview-count')).toHaveTextContent(
          'bankRules.previewNone',
        ),
      );

      await user.click(within(dialog).getByText('common.save'));

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      expect(screen.queryByTestId('activate-rule-confirm')).not.toBeInTheDocument();
    });

    it('saving inactive needs no extra step even when it matches movements', async () => {
      setupPreviewFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await fillNewRule(dialog, user);
      await waitFor(() =>
        expect(within(dialog).getByTestId('rule-draft-preview-count')).toHaveTextContent(
          'bankRules.previewMatches',
        ),
      );
      await user.click(within(dialog).getByRole('switch'));
      await user.click(within(dialog).getByText('common.save'));

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      expect(screen.queryByTestId('activate-rule-confirm')).not.toBeInTheDocument();
      expect(JSON.parse((postCalls()[0][1] as RequestInit).body as string).isActive).toBe(false);
    });

    it('re-asks when the operator changes the condition', async () => {
      setupPreviewFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      const valueInput = within(dialog).getByPlaceholderText('WALMART');
      await user.type(valueInput, 'WALMART');
      await waitFor(() => expect(previewCalls().length).toBeGreaterThan(0));

      await user.clear(valueInput);
      await user.type(valueInput, 'UBER');

      await waitFor(() => expect(previewBodies().at(-1)?.conditionValue).toBe('UBER'));
      expect(previewBodies().at(-1)?.conditions).toEqual([
        { field: 'description', operator: 'contains', value: 'UBER' },
      ]);
    });
  });

  // ── Destination accounts: the pair the assistant path already accepts ──
  describe('a hand-made rule can give debit and credit accounts separately', () => {
    function postCalls() {
      return mockFetch.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith('/api/bank-rules') &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
    }

    async function openNewRuleForm() {
      const user = userEvent.setup();
      await user.click(screen.getByText('bankRules.newRule'));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
      return { user, dialog: screen.getByRole('dialog') };
    }

    it('creating with distinct debit and credit accounts sends that pair and no single glAccountId', async () => {
      setupFetchSuccess();
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      const { user, dialog } = await openNewRuleForm();
      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'Bifurcated rule');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        'acc-debit',
      );
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.creditAccount'),
        'acc-credit',
      );
      await user.click(within(dialog).getByText('common.save'));

      // Creating as active still asks for the explicit activation confirmation.
      const confirm = await screen.findByTestId('activate-rule-confirm');
      await user.click(within(confirm).getByRole('button', { name: 'accounts.activate' }));

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      const body = JSON.parse((postCalls()[0][1] as RequestInit).body as string);
      expect(body.debitGlAccountId).toBe('acc-debit');
      expect(body.creditGlAccountId).toBe('acc-credit');
      expect(body).not.toHaveProperty('glAccountId');
    });

    it('a one-sided pair for an "any" rule is refused before it reaches the server', async () => {
      setupFetchSuccess();
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      const { user, dialog } = await openNewRuleForm();
      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'Half pair');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        'acc-debit',
      );

      // Server: an active "any" rule requires both a debit and a credit account.
      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'bankRules.errors.anyDirectionNeedsTwoAccounts',
      );
      const saveBtn = within(dialog).getByText('common.save');
      expect(saveBtn).toBeDisabled();
      await user.click(saveBtn);
      expect(postCalls()).toHaveLength(0);
    });

    it('"Both" shows both account selectors and saves the pair', async () => {
      setupFetchSuccess();
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      const { user, dialog } = await openNewRuleForm();
      expect(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
      ).toBeInTheDocument();
      expect(
        within(dialog).getByTestId('account-selector:bankRules.creditAccount'),
      ).toBeInTheDocument();
      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'Pair rule');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        'acc-debit',
      );
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.creditAccount'),
        'acc-credit',
      );
      await user.click(within(dialog).getByText('common.save'));

      const confirm = await screen.findByTestId('activate-rule-confirm');
      await user.click(within(confirm).getByRole('button', { name: 'accounts.activate' }));

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      const body = JSON.parse((postCalls()[0][1] as RequestInit).body as string);
      expect(body.debitGlAccountId).toBe('acc-debit');
      expect(body.creditGlAccountId).toBe('acc-credit');
      expect(body).not.toHaveProperty('glAccountId');
    });
  });

  // ── The list offers the switch the dead handler never rendered ──
  describe('the rules list switches a rule on and off', () => {
    function putCalls(ruleId: string) {
      return mockFetch.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith(`/api/bank-rules/${ruleId}`) &&
          (init as RequestInit | undefined)?.method === 'PUT',
      );
    }

    it('activating from the list confirms first, then writes through the same endpoint as the modal', async () => {
      setupFetchSuccess();
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Uber rides')).toBeInTheDocument());

      const user = userEvent.setup();
      await user.click(screen.getByTestId('rule-active-switch-r2'));

      const confirm = await screen.findByTestId('activate-rule-confirm');
      expect(within(confirm).getByText('Uber rides')).toBeInTheDocument();
      expect(putCalls('r2')).toHaveLength(0);

      await user.click(within(confirm).getByRole('button', { name: 'accounts.activate' }));

      await waitFor(() => expect(putCalls('r2')).toHaveLength(1));
      const body = JSON.parse((putCalls('r2')[0][1] as RequestInit).body as string);
      expect(body).toMatchObject({ isActive: true, companyId: 'test-company' });
    });

    it('deactivating from the list needs no confirmation and writes immediately', async () => {
      setupFetchSuccess();
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      const user = userEvent.setup();
      await user.click(screen.getByTestId('rule-active-switch-r1'));

      await waitFor(() => expect(putCalls('r1')).toHaveLength(1));
      expect(screen.queryByTestId('activate-rule-confirm')).not.toBeInTheDocument();
      const body = JSON.parse((putCalls('r1')[0][1] as RequestInit).body as string);
      expect(body).toMatchObject({ isActive: false, companyId: 'test-company' });
    });

    it('shows for each rule whether it is active', async () => {
      setupFetchSuccess();
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());

      expect(screen.getByTestId('rule-active-switch-r1')).toBeChecked();
      expect(screen.getByTestId('rule-active-switch-r2')).not.toBeChecked();
    });
  });

  // ── A conflict between active rules is a human decision ──
  describe('conflicts between active rules are shown for the operator to resolve', () => {
    const conflictingRules = [
      { ...mockRules[0], isActive: true },
      { ...mockRules[0], id: 'r3', name: 'Pago a proveedores', isActive: true },
    ];

    const conflictResponse = {
      status: 'EXECUTED',
      success: true,
      matched: 1,
      total: 2,
      remaining: 0,
      rulesApplied: [],
      conflicts: [
        {
          transaction: {
            id: 'tx-conflict-1',
            date: '2026-02-01T00:00:00.000Z',
            description: 'PAGO WALMART SA',
            amount: 50000,
          },
          rules: [
            { id: 'r1', name: 'Walmart purchases' },
            { id: 'r3', name: 'Pago a proveedores' },
          ],
        },
      ],
    };

    function setupConflictFetch(applyAllResponse: Record<string, unknown>) {
      mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
        if (url.includes('/api/bank-rules/apply-all')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve(applyAllResponse) });
        }
        if (url.includes('/api/bank-rules') && opts?.method === 'PUT') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        if (url.includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: conflictingRules }) });
        }
        if (url.includes('/api/journal/accounts')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: [] }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    function putCalls(ruleId: string) {
      return mockFetch.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith(`/api/bank-rules/${ruleId}`) &&
          (init as RequestInit | undefined)?.method === 'PUT',
      );
    }

    function applyAllCalls() {
      return mockFetch.mock.calls.filter(([url]) => String(url).includes('/api/bank-rules/apply-all'));
    }

    async function runApplyAllAndClose() {
      const user = userEvent.setup();
      await user.click(screen.getByText('bankRules.applyAll'));
      const dialog = await screen.findByRole('dialog');
      await user.click(within(dialog).getByText('bankRules.applyAll'));
      await waitFor(() =>
        expect(within(dialog).getByText('bankRules.transactionsCategorized')).toBeInTheDocument(),
      );
      await user.click(within(dialog).getByText('common.confirm'));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      return user;
    }

    it('renders the blocked movement and both competing rule names', async () => {
      setupConflictFetch(conflictResponse);
      render(<BankRulesPage />);
      await waitFor(() => expect(screen.getAllByText('Pago a proveedores').length).toBeGreaterThan(0));

      await runApplyAllAndClose();

      const panel = await screen.findByTestId('rule-conflicts-panel');
      expect(within(panel).getByText('bankRules.conflicts.blockedCount')).toBeInTheDocument();
      expect(within(panel).getByText('PAGO WALMART SA')).toBeInTheDocument();
      expect(within(panel).getByText('Pago a proveedores')).toBeInTheDocument();
      expect(within(panel).getByText('Walmart purchases')).toBeInTheDocument();
      // The panel is not a dialog: the rest of the rules screen stays usable.
      expect(screen.getByText('bankRules.ruleName')).toBeInTheDocument();
    });

    it('choosing a rule deactivates the other one and sends nothing before the click', async () => {
      setupConflictFetch(conflictResponse);
      render(<BankRulesPage />);
      await waitFor(() =>
        expect(screen.getAllByText('Pago a proveedores').length).toBeGreaterThan(0),
      );

      const user = await runApplyAllAndClose();
      const panel = await screen.findByTestId('rule-conflicts-panel');

      // Nothing is written until the operator chooses.
      expect(putCalls('r1')).toHaveLength(0);
      expect(putCalls('r3')).toHaveLength(0);
      expect(applyAllCalls()).toHaveLength(1);

      await user.click(within(panel).getByTestId('conflict-keep-r1'));

      await waitFor(() => expect(putCalls('r3')).toHaveLength(1));
      expect(putCalls('r1')).toHaveLength(0);
      const body = JSON.parse((putCalls('r3')[0][1] as RequestInit).body as string);
      expect(body).toMatchObject({ isActive: false, companyId: 'test-company' });
      // Deactivation keeps the list toggle's confirmation rules (none needed).
      expect(screen.queryByTestId('activate-rule-confirm')).not.toBeInTheDocument();
      // The conflict list is refreshed, and apply-all is never re-run silently.
      await waitFor(() =>
        expect(screen.queryByTestId('rule-conflict-tx-conflict-1')).not.toBeInTheDocument(),
      );
      expect(applyAllCalls()).toHaveLength(1);
    });

    it('renders nothing new when the run reports no conflicts', async () => {
      setupConflictFetch({
        status: 'EXECUTED',
        success: true,
        matched: 1,
        total: 1,
        remaining: 0,
        rulesApplied: [],
      });
      render(<BankRulesPage />);
      await waitFor(() =>
        expect(screen.getAllByText('Pago a proveedores').length).toBeGreaterThan(0),
      );

      await runApplyAllAndClose();

      expect(screen.queryByTestId('rule-conflicts-panel')).not.toBeInTheDocument();
    });
  });

  // ── Account direction compatibility is explained before saving ──
  describe('the account controls follow the chosen direction', () => {
    beforeEach(() => {
      Element.prototype.hasPointerCapture = vi.fn(() => false);
      Element.prototype.setPointerCapture = vi.fn();
      Element.prototype.releasePointerCapture = vi.fn();
      Element.prototype.scrollIntoView = vi.fn();
    });

    afterEach(() => {
      mockLangState.t = tFn;
    });

    const accountsWithBalance = [
      { id: 'acc-1', code: '5010', name: 'Cost of Goods', accountType: 'expense', normalBalance: 'debit' },
      { id: 'acc-debit', code: '5020', name: 'Debit Expense', accountType: 'expense', normalBalance: 'debit' },
      { id: 'acc-credit', code: '5030', name: 'Credit Revenue', accountType: 'revenue', normalBalance: 'credit' },
    ];

    const resolveLocale =
      (locale: unknown) =>
      (key: string): string => {
        const resolved = key
          .split('.')
          .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], locale);
        return typeof resolved === 'string' ? resolved : key;
      };

    function setupFetch(rules = mockRules) {
      mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
        if (url.includes('/api/journal/accounts')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ data: accountsWithBalance }),
          });
        }
        if (url.includes('/api/bank-rules/preview')) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({ matchCount: 0, sample: [], window: { movements: 0, from: null, to: null } }),
          });
        }
        if (url.includes('/api/bank-rules') && opts?.method === 'PUT') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        if (url.includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: rules }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    function postCalls() {
      return mockFetch.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith('/api/bank-rules') &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
    }

    function putBodyFor(ruleId: string) {
      const call = mockFetch.mock.calls.find(
        ([url, init]) =>
          String(url).endsWith(`/api/bank-rules/${ruleId}`) &&
          (init as RequestInit | undefined)?.method === 'PUT',
      );
      if (!call) return null;
      return JSON.parse((call[1] as RequestInit).body as string);
    }

    async function openNewInSpanish() {
      const realT = resolveLocale(esLocale);
      mockLangState.t = realT;
      setupFetch();
      render(<BankRulesPage />);
      const user = userEvent.setup();
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());
      await user.click(screen.getByText(realT('bankRules.newRule')));
      const dialog = await screen.findByRole('dialog');
      await waitFor(() =>
        expect(
          within(dialog).getByTestId(`account-selector:${realT('bankRules.debitAccount')}`),
        ).toHaveAttribute('data-accounts-loaded', '3'),
      );
      return { user, dialog, realT };
    }

    async function selectDirection(
      user: ReturnType<typeof userEvent.setup>,
      dialog: HTMLElement,
      realT: (key: string) => string,
      directionKey: 'bankRules.anyDirection' | 'bankRules.debit' | 'bankRules.credit',
    ) {
      const currentLabels = ['anyDirection', 'debit', 'credit'].map((key) =>
        realT(`bankRules.${key}`),
      );
      const trigger = within(dialog)
        .getByText(new RegExp(`^(${currentLabels.join('|')})$`))
        .closest('button');
      if (!trigger) throw new Error('direction trigger not found');
      await user.click(trigger);
      const option = await screen.findByRole('option', { name: realT(directionKey) });
      await user.click(option);
    }

    async function saveActiveRule(
      user: ReturnType<typeof userEvent.setup>,
      dialog: HTMLElement,
      realT: (key: string) => string,
    ) {
      await user.click(within(dialog).getByText(realT('common.save')));
      const confirm = await screen.findByTestId('activate-rule-confirm');
      await user.click(within(confirm).getByRole('button', { name: realT('accounts.activate') }));
    }

    function accountSelectors(dialog: HTMLElement) {
      return within(dialog).getAllByTestId(/^account-selector/);
    }

    it('Débito shows only one account selector labelled Cuenta de débito', async () => {
      const { user, dialog, realT } = await openNewInSpanish();
      await selectDirection(user, dialog, realT, 'bankRules.debit');

      expect(within(dialog).getByText('Cuenta de débito')).toBeInTheDocument();
      expect(within(dialog).queryByText('Cuenta de crédito')).not.toBeInTheDocument();
      expect(within(dialog).queryByText(/salidas|entradas/)).not.toBeInTheDocument();
      expect(within(dialog).queryByText(realT('bankRules.assignToAccount'))).not.toBeInTheDocument();
      expect(accountSelectors(dialog)).toHaveLength(1);
      expect(
        within(dialog).getByTestId(`account-selector:${realT('bankRules.debitAccount')}`),
      ).toBeInTheDocument();
    });

    it('Crédito shows only one account selector labelled Cuenta de crédito', async () => {
      const { user, dialog, realT } = await openNewInSpanish();
      await selectDirection(user, dialog, realT, 'bankRules.credit');

      expect(within(dialog).getByText('Cuenta de crédito')).toBeInTheDocument();
      expect(within(dialog).queryByText('Cuenta de débito')).not.toBeInTheDocument();
      expect(within(dialog).queryByText(/salidas|entradas/)).not.toBeInTheDocument();
      expect(accountSelectors(dialog)).toHaveLength(1);
      expect(
        within(dialog).getByTestId(`account-selector:${realT('bankRules.creditAccount')}`),
      ).toBeInTheDocument();
    });

    it('Ambas shows the debit and the credit account selectors', async () => {
      const { dialog, realT } = await openNewInSpanish();

      expect(within(dialog).getByText('Cuenta de débito')).toBeInTheDocument();
      expect(within(dialog).getByText('Cuenta de crédito')).toBeInTheDocument();
      expect(accountSelectors(dialog)).toHaveLength(2);
      expect(
        within(dialog).getByTestId(`account-selector:${realT('bankRules.debitAccount')}`),
      ).toBeInTheDocument();
      expect(
        within(dialog).getByTestId(`account-selector:${realT('bankRules.creditAccount')}`),
      ).toBeInTheDocument();
    });

    it('creates a Débito rule with a single glAccountId', async () => {
      const { user, dialog, realT } = await openNewInSpanish();
      await user.type(within(dialog).getByLabelText(realT('bankRules.ruleName')), 'Debit rule');
      await selectDirection(user, dialog, realT, 'bankRules.debit');
      await user.selectOptions(
        within(dialog).getByTestId(`account-selector:${realT('bankRules.debitAccount')}`),
        'acc-debit',
      );
      await saveActiveRule(user, dialog, realT);

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      const body = JSON.parse((postCalls()[0][1] as RequestInit).body as string);
      expect(body.transactionDirection).toBe('debit');
      expect(body.glAccountId).toBe('acc-debit');
      expect(body).not.toHaveProperty('debitGlAccountId');
      expect(body).not.toHaveProperty('creditGlAccountId');
    });

    it('creates a Crédito rule with a single glAccountId', async () => {
      const { user, dialog, realT } = await openNewInSpanish();
      await user.type(within(dialog).getByLabelText(realT('bankRules.ruleName')), 'Credit rule');
      await selectDirection(user, dialog, realT, 'bankRules.credit');
      await user.selectOptions(
        within(dialog).getByTestId(`account-selector:${realT('bankRules.creditAccount')}`),
        'acc-credit',
      );
      await saveActiveRule(user, dialog, realT);

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      const body = JSON.parse((postCalls()[0][1] as RequestInit).body as string);
      expect(body.transactionDirection).toBe('credit');
      expect(body.glAccountId).toBe('acc-credit');
      expect(body).not.toHaveProperty('debitGlAccountId');
      expect(body).not.toHaveProperty('creditGlAccountId');
    });

    it('creates an Ambas rule with the debit and credit pair', async () => {
      const { user, dialog, realT } = await openNewInSpanish();
      await user.type(within(dialog).getByLabelText(realT('bankRules.ruleName')), 'Both rule');
      await user.selectOptions(
        within(dialog).getByTestId(`account-selector:${realT('bankRules.debitAccount')}`),
        'acc-debit',
      );
      await user.selectOptions(
        within(dialog).getByTestId(`account-selector:${realT('bankRules.creditAccount')}`),
        'acc-credit',
      );
      await saveActiveRule(user, dialog, realT);

      await waitFor(() => expect(postCalls()).toHaveLength(1));
      const body = JSON.parse((postCalls()[0][1] as RequestInit).body as string);
      expect(body.transactionDirection).toBe('any');
      expect(body.debitGlAccountId).toBe('acc-debit');
      expect(body.creditGlAccountId).toBe('acc-credit');
      expect(body).not.toHaveProperty('glAccountId');
    });

    it('editing a Débito rule shows only its account and keeps it when saved untouched', async () => {
      const realT = resolveLocale(esLocale);
      mockLangState.t = realT;
      setupFetch([
        {
          ...mockRules[0],
          id: 'r-debit',
          name: 'Regla débito',
          transactionDirection: 'debit',
          glAccountId: 'acc-debit',
          glAccount: { id: 'acc-debit', code: '5020', name: 'Debit Expense', accountType: 'expense' },
          debitGlAccountId: null,
          creditGlAccountId: null,
          conditions: [{ field: 'description', operator: 'contains', value: 'WALMART' }],
        },
      ]);
      render(<BankRulesPage />);
      const user = userEvent.setup();
      await waitFor(() => expect(screen.getByText('Regla débito')).toBeInTheDocument());
      const row = screen.getByText('Regla débito').closest('tr');
      if (!row) throw new Error('row not found');
      await user.dblClick(row as HTMLElement);
      const dialog = await screen.findByRole('dialog');

      expect(within(dialog).getByText('Cuenta de débito')).toBeInTheDocument();
      expect(within(dialog).queryByText('Cuenta de crédito')).not.toBeInTheDocument();
      expect(accountSelectors(dialog)).toHaveLength(1);
      const selector = within(dialog).getByTestId(
        `account-selector:${realT('bankRules.debitAccount')}`,
      );
      expect(selector).toHaveValue('acc-debit');

      await user.click(within(dialog).getByText(realT('common.save')));
      await waitFor(() => expect(putBodyFor('r-debit')).not.toBeNull());
      const body = putBodyFor('r-debit');
      expect(body).not.toHaveProperty('glAccountId');
      expect(body).not.toHaveProperty('debitGlAccountId');
      expect(body).not.toHaveProperty('creditGlAccountId');
    });
  });

  describe('account direction compatibility is explained before saving', () => {
    beforeEach(() => {
      Element.prototype.hasPointerCapture = vi.fn(() => false);
      Element.prototype.setPointerCapture = vi.fn();
      Element.prototype.releasePointerCapture = vi.fn();
      Element.prototype.scrollIntoView = vi.fn();
    });

    const accountsWithBalance = [
      { id: 'acc-1', code: '5010', name: 'Cost of Goods', accountType: 'expense', normalBalance: 'debit' },
      { id: 'acc-debit', code: '5020', name: 'Debit Expense', accountType: 'expense', normalBalance: 'debit' },
      { id: 'acc-credit', code: '5030', name: 'Credit Revenue', accountType: 'revenue', normalBalance: 'credit' },
    ];

    function setupAccountsFetch() {
      mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
        if (url.includes('/api/journal/accounts')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ data: accountsWithBalance }),
          });
        }
        if (url.includes('/api/bank-rules/preview')) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({ matchCount: 0, sample: [], window: { movements: 0, from: null, to: null } }),
          });
        }
        if (url.includes('/api/bank-rules') && opts?.method === 'PUT') {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }
        if (url.includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: mockRules }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    function postCalls() {
      return mockFetch.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith('/api/bank-rules') &&
          (init as RequestInit | undefined)?.method === 'POST',
      );
    }

    async function openNewRuleForm() {
      const user = userEvent.setup();
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());
      await user.click(screen.getByText('bankRules.newRule'));
      await waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
      const dialog = screen.getByRole('dialog');
      await waitFor(() =>
        expect(
          within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        ).toHaveAttribute('data-accounts-loaded', '3'),
      );
      return { user, dialog };
    }

    async function selectDirection(
      user: ReturnType<typeof userEvent.setup>,
      dialog: HTMLElement,
      optionKey: string,
    ) {
      const trigger = within(dialog)
        .getByText(/bankRules\.(anyDirection|debit|credit)$/)
        .closest('button');
      if (!trigger) throw new Error('direction trigger not found');
      await user.click(trigger);
      const option = await screen.findByRole('option', { name: optionKey });
      await user.click(option);
    }

    it('the default "Ambas" with only one account explains the missing pair and disables Save', async () => {
      setupAccountsFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'Any single account');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        'acc-1',
      );

      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'bankRules.errors.anyDirectionNeedsTwoAccounts',
      );
      const saveBtn = within(dialog).getByText('common.save');
      expect(saveBtn).toBeDisabled();
      await user.click(saveBtn);
      expect(postCalls()).toHaveLength(0);
    });

    it('"Débito" with a débito-normal account is allowed', async () => {
      setupAccountsFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'Debit rule');
      await selectDirection(user, dialog, 'bankRules.debit');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        'acc-1',
      );

      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      const saveBtn = within(dialog).getByText('common.save');
      expect(saveBtn).toBeEnabled();
      await user.click(saveBtn);
      await screen.findByTestId('activate-rule-confirm');
      expect(postCalls()).toHaveLength(0);
    });

    it('"Crédito" with a débito-normal account is blocked with the explanation', async () => {
      setupAccountsFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'Credit mismatch');
      await selectDirection(user, dialog, 'bankRules.credit');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.creditAccount'),
        'acc-1',
      );

      expect(within(dialog).getByRole('alert')).toHaveTextContent(
        'bankRules.errors.accountNormalBalanceMismatchCredit',
      );
      const saveBtn = within(dialog).getByText('common.save');
      expect(saveBtn).toBeDisabled();
      await user.click(saveBtn);
      expect(postCalls()).toHaveLength(0);
    });

    it('a bifurcated debit and credit pair with "Ambas" is allowed', async () => {
      setupAccountsFetch();
      render(<BankRulesPage />);
      const { user, dialog } = await openNewRuleForm();

      await user.type(within(dialog).getByLabelText('bankRules.ruleName'), 'Bifurcated any');
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.debitAccount'),
        'acc-debit',
      );
      await user.selectOptions(
        within(dialog).getByTestId('account-selector:bankRules.creditAccount'),
        'acc-credit',
      );

      expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument();
      const saveBtn = within(dialog).getByText('common.save');
      expect(saveBtn).toBeEnabled();
    });

    it('renders the Spanish explanation for "Ambas" when only one account is given (ES, real locale)', async () => {
      const resolveLocale =
        (locale: unknown) =>
        (key: string): string => {
          const resolved = key
            .split('.')
            .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], locale);
          return typeof resolved === 'string' ? resolved : key;
        };
      const realT = resolveLocale(esLocale);
      mockLangState.t = realT;
      try {
        setupAccountsFetch();
        render(<BankRulesPage />);
        const user = userEvent.setup();
        await waitFor(() =>
          expect(screen.getByText('Walmart purchases')).toBeInTheDocument(),
        );
        await user.click(screen.getByText('Nueva Regla'));
        const dialog = await screen.findByRole('dialog');
        const debitAccountSelector = within(dialog).getByTestId(
          `account-selector:${realT('bankRules.debitAccount')}`,
        );
        await waitFor(() =>
          expect(debitAccountSelector).toHaveAttribute('data-accounts-loaded', '3'),
        );
        await user.type(within(dialog).getByLabelText('Nombre de Regla'), 'Any single');
        await user.selectOptions(debitAccountSelector, 'acc-1');

        expect(within(dialog).getByRole('alert')).toHaveTextContent(
          'La opción «Ambas» necesita una cuenta de débito y una de crédito. Elegí una dirección específica o indicá las dos cuentas.',
        );
      } finally {
        mockLangState.t = tFn;
      }
    });
  });

  describe('the rule copy the operator reads is translated and plain', () => {
    beforeEach(() => {
      Element.prototype.hasPointerCapture = vi.fn(() => false);
      Element.prototype.setPointerCapture = vi.fn();
      Element.prototype.releasePointerCapture = vi.fn();
      Element.prototype.scrollIntoView = vi.fn();
    });

    const accountsWithBalance = [
      { id: 'acc-1', code: '5010', name: 'Cost of Goods', accountType: 'expense', normalBalance: 'debit' },
      { id: 'acc-debit', code: '5020', name: 'Debit Expense', accountType: 'expense', normalBalance: 'debit' },
      { id: 'acc-credit', code: '5030', name: 'Credit Revenue', accountType: 'revenue', normalBalance: 'credit' },
    ];

    function setupAccountsFetch(rules = mockRules) {
      mockFetch.mockImplementation((url: string) => {
        if (url.includes('/api/journal/accounts')) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ data: accountsWithBalance }),
          });
        }
        if (url.includes('/api/bank-rules/preview')) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve({ matchCount: 0, sample: [], window: { movements: 0, from: null, to: null } }),
          });
        }
        if (url.includes('/api/bank-rules')) {
          return Promise.resolve({ ok: true, json: () => Promise.resolve({ data: rules }) });
        }
        return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
      });
    }

    const resolveLocale =
      (locale: unknown) =>
      (key: string): string => {
        const resolved = key
          .split('.')
          .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], locale);
        return typeof resolved === 'string' ? resolved : key;
      };

    async function openNewRuleIn(locale: unknown) {
      const realT = resolveLocale(locale);
      mockLangState.t = realT;
      setupAccountsFetch();
      render(<BankRulesPage />);
      const user = userEvent.setup();
      await waitFor(() => expect(screen.getByText('Walmart purchases')).toBeInTheDocument());
      await user.click(screen.getByText(realT('bankRules.newRule')));
      const dialog = await screen.findByRole('dialog');
      const selector = within(dialog).getByTestId(
        `account-selector:${realT('bankRules.debitAccount')}`,
      );
      await waitFor(() => expect(selector).toHaveAttribute('data-accounts-loaded', '3'));
      return { user, dialog, realT };
    }

    it('offers the Spanish amount labels in the condition type select (ES, real locale)', async () => {
      try {
        const { user, dialog } = await openNewRuleIn(esLocale);
        await user.click(within(dialog).getByText('Contiene').closest('button')!);

        expect(await screen.findByRole('option', { name: 'Monto mayor que' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Monto menor que' })).toBeInTheDocument();
        // PRESERVE: the condition operators that already resolved keep their copy.
        expect(screen.getByRole('option', { name: 'Contiene' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Comienza con' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Termina con' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Igual a' })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: /amount/ })).not.toBeInTheDocument();
      } finally {
        mockLangState.t = tFn;
      }
    });

    it('shows the same Spanish amount label and direction copy in the rules list (ES, real locale)', async () => {
      try {
        const realT = resolveLocale(esLocale);
        mockLangState.t = realT;
        setupAccountsFetch([
          {
            ...mockRules[0],
            conditionType: 'amount_greater',
            conditionValue: '50000',
            transactionDirection: 'debit',
          },
        ]);
        render(<BankRulesPage />);

        expect(await screen.findByText("Monto mayor que '50000' (Débito)")).toBeInTheDocument();
      } finally {
        mockLangState.t = tFn;
      }
    });

    it('asks what the rule applies to with accounting wording (ES, real locale)', async () => {
      try {
        const { user, dialog } = await openNewRuleIn(esLocale);

        expect(within(dialog).getByText('¿Aplica a?')).toBeInTheDocument();
        await user.click(within(dialog).getByText('Ambas').closest('button')!);

        expect(await screen.findByRole('option', { name: 'Ambas' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Débito' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Crédito' })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Plata que sale' })).not.toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Cargo' })).not.toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Abono' })).not.toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Cualquiera' })).not.toBeInTheDocument();
      } finally {
        mockLangState.t = tFn;
      }
    });

    it('asks what the rule applies to with accounting wording (EN, real locale)', async () => {
      try {
        const { user, dialog } = await openNewRuleIn(enLocale);

        expect(within(dialog).getByText('Applies to?')).toBeInTheDocument();
        await user.click(within(dialog).getByText('Both').closest('button')!);

        expect(await screen.findByRole('option', { name: 'Both' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Debit' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Credit' })).toBeInTheDocument();
      } finally {
        mockLangState.t = tFn;
      }
    });
  });

  describe('the parsed-rule editor offers the same direction copy (RuleView)', () => {
    beforeEach(() => {
      Element.prototype.hasPointerCapture = vi.fn(() => false);
      Element.prototype.setPointerCapture = vi.fn();
      Element.prototype.releasePointerCapture = vi.fn();
      Element.prototype.scrollIntoView = vi.fn();
    });

    const resolveLocale =
      (locale: unknown) =>
      (key: string): string => {
        const resolved = key
          .split('.')
          .reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], locale);
        return typeof resolved === 'string' ? resolved : key;
      };

    function renderRuleView(locale: unknown, setParsedRule: (v: unknown) => void = vi.fn()) {
      const realT = resolveLocale(locale);
      mockLangState.t = realT;
      render(
        <RuleView
          isLoading={false}
          error=""
          ruleInput=""
          setRuleInput={vi.fn()}
          handleRuleSubmit={vi.fn()}
          handleRuleKeyDown={vi.fn()}
          ruleInputRef={{ current: null }}
          parsedRule={{
            name: 'Walmart',
            conditions: [{ field: 'description', operator: 'contains', value: 'WALMART' }],
            transactionDirection: 'any',
            priority: 10,
          }}
          setParsedRule={setParsedRule as never}
          accounts={[]}
          ruleMessages={[{ id: 'm1', role: 'assistant', content: 'ok' }] as never}
          ruleIsComplete
          handleSaveRule={vi.fn()}
          createdRuleId={null}
          reviewPreview={null}
          reviewActivated={false}
          reviewApplied={false}
          reviewLoading={false}
          reviewError=""
          reviewTwins={[]}
          reviewPeriod={null}
          reviewPeriodOptions={[]}
          onReviewPeriodChange={vi.fn()}
          onReviewPreview={vi.fn()}
          onReviewActivate={vi.fn()}
          onReviewApply={vi.fn()}
        />,
      );
      return { realT };
    }

    it('shows the Spanish direction labels instead of hardcoded copy (ES, real locale)', async () => {
      try {
        renderRuleView(esLocale);
        const user = userEvent.setup();

        expect(await screen.findByText('Ambas')).toBeInTheDocument();
        await user.click(screen.getByText('Ambas').closest('button')!);

        expect(await screen.findByRole('option', { name: 'Ambas' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Débito' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: 'Crédito' })).toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Cualquiera' })).not.toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Plata que sale' })).not.toBeInTheDocument();
        expect(screen.queryByRole('option', { name: 'Plata que entra' })).not.toBeInTheDocument();
      } finally {
        mockLangState.t = tFn;
      }
    });

    it('keeps the stored direction value when an option is chosen (ES, real locale)', async () => {
      try {
        const setParsedRule = vi.fn();
        renderRuleView(esLocale, setParsedRule);
        const user = userEvent.setup();

        await user.click((await screen.findByText('Ambas')).closest('button')!);
        await user.click(await screen.findByRole('option', { name: 'Débito' }));

        expect(setParsedRule).toHaveBeenCalledWith(
          expect.objectContaining({ transactionDirection: 'debit' }),
        );
      } finally {
        mockLangState.t = tFn;
      }
    });
  });
});
