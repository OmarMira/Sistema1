// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { EntityAccountGuidance } from '@/components/learning/EntityAccountGuidance';
import { ImportPage } from '@/components/spa/ImportPage';

const companyId = 'synthetic-company';
const initialCompany = { id: companyId, legalName: 'Synthetic Co' };
const otherCompany = { id: 'other-company', legalName: 'Other Synthetic Co' };
const auth = {
  activeCompany: initialCompany,
  setCurrentView: vi.fn(), startProcessing: vi.fn(), stopProcessing: vi.fn(),
};
const t = (key: string) => key === 'importPage.skippedMonthsNote' ? 'Already imported: {months}' : key;
const language = { t, language: 'en' };
vi.mock('@/store/auth-store', () => ({
  useAuthStore: Object.assign((select: (state: typeof auth) => unknown) => select(auth), { getState: () => auth }),
}));
vi.mock('@/store/language-store', () => ({
  useLanguageStore: (select: (state: typeof language) => unknown) => select(language),
}));

afterEach(() => {
  cleanup();
  auth.activeCompany = initialCompany;
  vi.unstubAllGlobals();
});

const parent = {
  id: 'cash', code: '1010', name: 'Cash', accountType: 'asset', normalBalance: 'debit',
  isActive: true, parentId: null,
};
function child(code: string, name: string, isActive = true) {
  return { ...parent, id: code, code, name, isActive, parentId: parent.id };
}
const inactive = child('1010-01', 'Inactive checking', false);
const later = child('1010-03', 'Active checking');
const legacy = child('1019', 'Old flat code');
const liability = { ...parent, id: 'liability', code: '2000', name: 'Liability', accountType: 'liability' };
const bankDetails = { bankName: 'Synthetic Bank', accountNo: '4582', openingBalance: 25.5, currency: 'USD' };
const profileDigest = '0123456789abcdef'.repeat(4);
const staleCode = 'Child account code is stale or invalid';
const badName = 'Child account name is empty or already in use';
const badParent = 'Parent account is inactive or does not match';

type Account = Omit<typeof parent, 'parentId'> & { parentId: string | null };
type GlBody = { code: string; name: string; accountType: string; normalBalance: string; parentId: string; companyId: string };
type BankBody = { glAccountId: string; accountName: string; bankName: string; companyId: string };
type Fixture = {
  chart: Account[];
  banks: (BankBody & { id: string; isActive: boolean })[];
  imports: FormData[];
  validations: FormData[];
  profileDecisions: unknown[];
  catalogReads: string[];
  glPosts: GlBody[];
  bankPosts: BankBody[];
};

function setupBankImport({
  chart = [parent, inactive, later, legacy, liability],
  expectedCode = '1010-02',
  rejectGl,
  respondToImport,
  respondToGl,
  rejectBank,
  holderWarning = false,
}: {
  chart?: Account[];
  expectedCode?: string;
  rejectGl?: (fixture: Fixture) => string | undefined;
  respondToImport?: (data: FormData, state: Fixture) => Response | Promise<Response>;
  respondToGl?: (account: Account) => Response | Promise<Response>;
  rejectBank?: (fixture: Fixture) => string | undefined;
  holderWarning?: boolean;
} = {}) {
  const fixture: Fixture = {
    chart: [...chart], banks: [], imports: [], validations: [], profileDecisions: [], catalogReads: [], glPosts: [], bankPosts: [],
  };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(url, 'http://test.local');
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      const requestCompany = searchParams.get('companyId');
      expect([companyId, otherCompany.id]).toContain(requestCompany);
      switch (pathname) {
        case '/api/banks': return Response.json({ accounts: fixture.banks.filter(bank => bank.companyId === requestCompany) });
        case '/api/import/history': return Response.json({ statements: [] });
        case '/api/journal/accounts': return Response.json({ data: fixture.chart.filter(a => a.isActive) });
        case '/api/accounts':
          fixture.catalogReads.push(url);
          return Response.json({ accounts: fixture.chart });
        case '/api/import/bank-profile-proposals/test-approval':
          return Response.json({
            status: 'OK', digest: profileDigest, proposal: { bankName: bankDetails.bankName, config: {}, fingerprints: [] },
          });
      }
    }
    if (method === 'POST') {
      switch (pathname) {
        case '/api/import/validate': {
          fixture.validations.push(init!.body as FormData);
          return Response.json({ results: holderWarning ? [{
            requiresApproval: true, suspiciousInstruction: true, fileName: 'interrupted.pdf',
            extractedHolder: 'Synthetic holder', score: 0.4,
          }] : [] });
        }
        case '/api/import/bank-profile-proposals/test-approval': {
          const decision = JSON.parse(init!.body as string);
          if (typeof decision.digest !== 'string' || !/^[a-f0-9]{64}$/.test(decision.digest)) {
            return Response.json({ status: 'INVALID_INPUT' }, { status: 400 });
          }
          fixture.profileDecisions.push(decision);
          return Response.json({ status: decision.decision === 'accept' ? 'ACCEPTED' : 'REJECTED' });
        }
        case '/api/import':
          fixture.imports.push(init!.body as FormData);
          if (respondToImport) return respondToImport(init!.body as FormData, fixture);
          if (fixture.banks.length === 0) {
            return missingBank();
          }
          return Response.json({
            statementId: 'synthetic-statement', transactionCount: 1, autoCategorizedCount: 1,
            duplicatesSkipped: 0, bankAccountName: fixture.banks[0].accountName,
          });
        case '/api/accounts': {
          const body = JSON.parse(init!.body as string) as GlBody;
          fixture.glPosts.push(body);
          const rejection = rejectGl?.(fixture) ?? (body.code !== expectedCode ? staleCode : undefined);
          if (rejection) return Response.json({ error: rejection }, { status: 409 });
          const account = {
            id: 'created-gl', code: body.code, name: body.name, accountType: body.accountType,
            normalBalance: body.normalBalance, parentId: body.parentId, isActive: true,
          };
          fixture.chart.push(account);
          return respondToGl ? respondToGl(account) : Response.json({ account }, { status: 201 });
        }
        case '/api/banks': {
          const body = JSON.parse(init!.body as string) as BankBody;
          fixture.bankPosts.push(body);
          expect(fixture.chart.some(a => a.id === body.glAccountId && a.isActive)).toBe(true);
          const error = rejectBank?.(fixture);
          if (error) return Response.json({ error }, { status: 400 });
          const id = fixture.banks.length ? `created-bank-${fixture.banks.length + 1}` : 'created-bank';
          const account = { ...body, id, isActive: true };
          fixture.banks.push(account);
          return Response.json({ account }, { status: 201 });
        }
      }
    }
    throw new Error(`Unexpected synthetic request: ${method} ${url}`);
  });

  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  const user = userEvent.setup();
  const { container, rerender } = render(<ImportPage />);

  async function startImport(files = [syntheticFile('synthetic.csv')]) {
    await user.upload(container.querySelector<HTMLInputElement>('input[type="file"]')!, files);
    await user.click(screen.getByRole('button', { name: 'banks.importStatement' }));
  }

  async function openSetup(files?: File[]) {
    await startImport(files);
    return currentBankDialog();
  }

  return { fixture, user, openSetup, startImport, rerender };
}

function syntheticFile(name: string) {
  return new File(['date,description,amount\n2026-01-01,Synthetic,25.5'], name, { type: name.endsWith('.pdf') ? 'application/pdf' : 'text/csv' });
}
const currentBankDialog = async () => within(await screen.findByRole('dialog', { name: 'banks.newBankAccount' }));
const glPayload = (code: string, accountName = bankDetails.bankName) => ({
  companyId, code, name: `${bankDetails.bankName} - ${accountName}`, accountType: 'asset',
  normalBalance: 'debit', parentId: parent.id,
});
const bankPayload = (glAccountId: string, accountName = bankDetails.bankName) => ({
  companyId, glAccountId, accountName, bankName: bankDetails.bankName, accountNo: bankDetails.accountNo,
  routingNo: null, balance: bankDetails.openingBalance, currency: bankDetails.currency,
});

it.each([
  { label: '1010-01 for the first dynamic child', chart: [parent, legacy], code: '1010-01' },
  { label: '1010-02 for the first gap, counting inactive codes', chart: [parent, inactive, later, legacy], code: '1010-02' },
])('previews and submits $label', async ({ chart, code }) => {
  const { fixture, user, openSetup } = setupBankImport({ chart, expectedCode: code });
  const dialog = await openSetup();

  expect(await dialog.findByText(code)).toBeVisible();
  expect(fixture.catalogReads).toEqual([`/api/accounts?companyId=${companyId}`]);
  expect(fixture.imports[0].get('file')).toHaveProperty('name', 'synthetic.csv');
  expect(fixture.imports[0].get('companyId')).toBe(companyId);
  await user.click(dialog.getByRole('button', { name: 'common.save' }));

  await waitFor(() => expect(fixture.bankPosts).toEqual([bankPayload('created-gl')]));
  expect(fixture.glPosts).toEqual([glPayload(code)]);
  expect(fixture.catalogReads).toHaveLength(1);
  expect(fixture.chart.slice(0, chart.length)).toEqual(chart);
  expect(fixture.chart.at(-1)).toMatchObject({ code, id: 'created-gl', parentId: parent.id });
  expect(await screen.findByRole('dialog', { name: 'banks.importSuccess' })).toBeVisible();
});

it('refreshes only the stale preview, retains the file and form, and submits the new code on explicit retry', async () => {
  const occupiedDuringSave = child('1010-02', 'Concurrent account', false);
  const { fixture, user, openSetup } = setupBankImport({
    expectedCode: '1010-04',
    rejectGl: (state) => {
      if (state.glPosts.length !== 1) return;
      state.chart.push(occupiedDuringSave);
      return staleCode;
    },
  });
  const dialog = await openSetup();
  const name = dialog.getByPlaceholderText('importPage.accountNamePlaceholder');
  const routing = dialog.getByPlaceholderText('importPage.routingNumberPlaceholder');

  await user.clear(name);
  await user.type(name, 'Treasury');
  await user.type(routing, '765');
  await user.click(dialog.getByRole('button', { name: 'common.save' }));

  expect(await dialog.findByText('importPage.childCodeRefreshed')).toBeVisible();
  expect(dialog.getByText('1010-04')).toBeVisible();
  expect(dialog.queryByText('1010-02')).not.toBeInTheDocument();
  expect(fixture.catalogReads).toHaveLength(2);
  expect(fixture.glPosts).toEqual([glPayload('1010-02', 'Treasury')]);
  expect(fixture.chart).toEqual([parent, inactive, later, legacy, liability, occupiedDuringSave]);
  expect(fixture.bankPosts).toEqual([]);
  expect(fixture.banks).toEqual([]);
  expect(fixture.imports).toHaveLength(1);
  expect(screen.getByText('synthetic.csv')).toBeInTheDocument();
  expect(name).toHaveValue('Treasury');
  expect(routing).toHaveValue('765');
  expect(dialog.getByPlaceholderText('importPage.accountNumberPlaceholder')).toHaveValue(bankDetails.accountNo);

  await user.click(dialog.getByRole('button', { name: 'common.save' }));
  await waitFor(() => expect(fixture.bankPosts).toEqual([{ ...bankPayload('created-gl', 'Treasury'), routingNo: '765' }]));
  expect(fixture.glPosts).toEqual([glPayload('1010-02', 'Treasury'), glPayload('1010-04', 'Treasury')]);
  expect(fixture.catalogReads).toHaveLength(2);
  expect(await screen.findByRole('dialog', { name: 'banks.importSuccess' })).toBeVisible();
});

it.each([badName, badParent])('does not refresh or mutate data when the server reports "%s"', async (error) => {
  const { fixture, user, openSetup } = setupBankImport({ rejectGl: () => error });
  const dialog = await openSetup();
  await user.click(dialog.getByRole('button', { name: 'common.save' }));

  expect(await dialog.findByText(error)).toBeVisible();
  expect(dialog.getByText('1010-02')).toBeVisible();
  expect(fixture.catalogReads).toHaveLength(1);
  expect(fixture.glPosts).toEqual([glPayload('1010-02')]);
  expect(fixture.bankPosts).toEqual([]);
  expect(fixture.chart).toEqual([parent, inactive, later, legacy, liability]);
  expect(fixture.banks).toEqual([]);
  expect(fixture.imports).toHaveLength(1);
  expect(screen.getByText('synthetic.csv')).toBeInTheDocument();
  expect(dialog.getByPlaceholderText('importPage.accountNamePlaceholder')).toHaveValue(bankDetails.bankName);
});

it('keeps the active asset selector and links without posting a GL account', async () => {
  const { fixture, user, openSetup } = setupBankImport();
  const dialog = await openSetup();

  await user.click(dialog.getByRole('button', { name: 'importPage.linkExisting' }));
  await user.click(dialog.getByText('importPage.selectAssetAccount'));
  const option = await screen.findByText('Active checking');
  expect(screen.queryByText('Inactive checking')).not.toBeInTheDocument();
  expect(screen.queryByText('Liability')).not.toBeInTheDocument();
  await user.click(option);
  await user.click(dialog.getByRole('button', { name: 'common.save' }));

  await waitFor(() => expect(fixture.bankPosts).toEqual([bankPayload(later.id)]));
  expect(fixture.glPosts).toEqual([]);
  expect(fixture.chart).toEqual([parent, inactive, later, legacy, liability]);
  expect(await screen.findByRole('dialog', { name: 'banks.importSuccess' })).toBeVisible();
  expect(fixture.imports.map(requestParts)).toEqual([
    ['synthetic.csv', companyId, null, null, null], ['synthetic.csv', companyId, 'created-bank', null, null],
  ]);
});

function requestParts(data: FormData) {
  return [(data.get('file') as File).name, data.get('companyId'), data.get('bankAccountId'),
    data.get('bypassHolderValidation'), data.get('approvedProposalId')];
}

function imported(count: number, categorized: number, duplicates: number, bankAccountName = 'Detected account') {
  return Response.json({
    statementId: 'synthetic-statement', transactionCount: count, autoCategorizedCount: categorized,
    duplicatesSkipped: duplicates, bankAccountName,
  });
}

const missingBank = (details = bankDetails) => Response.json({ code: 'BANK_CREATION_REQUIRED', details }, { status: 400 });
const bankFailure = 'Mock bank rejected the draft';

it('keeps the created GL account when the bank POST fails and retries only the bank', async () => {
  const { fixture, user, openSetup } = setupBankImport({
    rejectBank: (state) => state.bankPosts.length === 1 ? bankFailure : undefined,
  });
  const dialog = await openSetup();
  const routing = dialog.getByPlaceholderText('importPage.routingNumberPlaceholder');
  await user.type(routing, '873');
  await user.click(dialog.getByRole('button', { name: 'common.save' }));

  expect(await dialog.findByText(bankFailure)).toBeVisible();
  expect(dialog.getByText('importPage.bankRetryUsesCreatedGl')).toBeVisible();
  expect(dialog.getByRole('button', { name: 'importPage.linkExisting' })).toBeDisabled();
  expect(routing).toHaveValue('873');
  expect(screen.getByText('synthetic.csv')).toBeInTheDocument();
  expect(fixture.chart.filter(a => a.id === 'created-gl')).toHaveLength(1);
  expect(fixture.banks).toEqual([]);
  expect(fixture.imports).toHaveLength(1);
  await user.click(dialog.getByRole('button', { name: 'common.save' }));

  expect(await screen.findByRole('dialog', { name: 'banks.importSuccess' })).toBeVisible();
  expect(fixture.glPosts).toEqual([glPayload('1010-02')]);
  expect(fixture.bankPosts).toEqual(Array(2).fill({ ...bankPayload('created-gl'), routingNo: '873' }));
  expect(fixture.imports.map(requestParts)).toEqual([
    ['synthetic.csv', companyId, null, null, null], ['synthetic.csv', companyId, 'created-bank', null, null],
  ]);
});

it('resumes only each interrupted file, preserving prior totals, skipped months and both approvals', async () => {
  const files = ['earlier.csv', 'skipped.csv', 'interrupted.pdf', 'second-missing.csv', 'autodetect.csv'];
  const secondBank = { ...bankDetails, bankName: 'Second Missing Bank', accountNo: '8164' };
  const { fixture, user, startImport } = setupBankImport({
    holderWarning: true,
    respondToImport: (data) => {
      const [name, , target, , approval] = requestParts(data);
      switch (name) {
        case 'earlier.csv': return imported(3, 1, 1);
        case 'skipped.csv': return Response.json({ code: 'CONFLICT', error: 'período que inicia el 2026-02' }, { status: 409 });
        case 'interrupted.pdf':
          if (!approval) return Response.json({ code: 'BANK_PROFILE_APPROVAL_REQUIRED', details: {
            approvalId: 'test-approval', digest: profileDigest, bankName: bankDetails.bankName,
            transactionCount: 5, openingBalance: 0, closingBalance: 10, inflows: 15, outflows: 5,
            warnings: [], mathValid: true,
          } }, { status: 409 });
          return target === 'created-bank' ? imported(5, 2, 3) : missingBank();
        case 'second-missing.csv':
          return target === 'created-bank-2' ? imported(2, 1, 1) : missingBank(secondBank);
        case 'autodetect.csv': return imported(7, 4, 2);
        default: throw new Error(`Unexpected file: ${name}`);
      }
    },
  });
  await startImport(files.map(syntheticFile));
  const holder = within(await screen.findByRole('dialog', { name: 'importPage.holderMismatchTitle' }));
  expect(fixture.imports).toEqual([]);
  await user.click(holder.getByRole('button', { name: 'importPage.acceptAndImport' }));

  const profile = within(await screen.findByRole('dialog', { name: 'importPage.profileTitle' }));
  await user.click(profile.getByRole('button', { name: 'importPage.profileApprove' }));
  expect(await screen.findByText('importPage.profileApprovedRetry')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'banks.importStatement' }));

  const first = await currentBankDialog();
  expect(first.getByPlaceholderText('importPage.bankNamePlaceholder')).toHaveValue(bankDetails.bankName);
  expect(await first.findByText('1010-02')).toBeVisible();
  await user.click(first.getByRole('button', { name: 'common.save' }));

  await waitFor(() => expect(screen.getByPlaceholderText('importPage.bankNamePlaceholder')).toHaveValue(secondBank.bankName));
  const second = await currentBankDialog();
  await user.click(second.getByRole('button', { name: 'importPage.linkExisting' }));
  await user.click(second.getByText('importPage.selectAssetAccount'));
  await user.click(await screen.findByText('Active checking'));
  await user.click(second.getByRole('button', { name: 'common.save' }));

  const result = within(await screen.findByRole('dialog', { name: 'banks.importSuccess' }));
  expect(result.getByText('17')).toBeVisible();
  expect(result.getByText('8 / 17')).toBeVisible();
  expect(result.getByText('7 reconciliation.duplicatesSkipped')).toBeVisible();
  expect(result.getByText('Already imported: 2026-02')).toBeVisible();
  expect(result.getByText('importPage.suspiciousStatementWarning')).toBeVisible();
  expect(result.getByText('Detected account')).toBeVisible();
  expect(fixture.glPosts).toEqual([glPayload('1010-02')]);
  expect(fixture.bankPosts).toEqual([
    bankPayload('created-gl'), { ...bankPayload(later.id, secondBank.bankName), bankName: secondBank.bankName, accountNo: secondBank.accountNo },
  ]);
  expect(fixture.validations).toHaveLength(1);
  expect(fixture.validations[0].get('companyId')).toBe(companyId);
  expect(fixture.validations[0].getAll('files').map(file => (file as File).name)).toEqual(files);
  expect(fixture.profileDecisions).toEqual([{ companyId, digest: profileDigest, decision: 'accept' }]);
  expect(fixture.imports.map(requestParts)).toEqual([
    ['earlier.csv', companyId, null, 'true', null],
    ['skipped.csv', companyId, null, 'true', null],
    ['interrupted.pdf', companyId, null, 'true', null],
    ['interrupted.pdf', companyId, null, 'true', 'test-approval'],
    ['interrupted.pdf', companyId, 'created-bank', 'true', 'test-approval'],
    ['second-missing.csv', companyId, null, 'true', null],
    ['second-missing.csv', companyId, 'created-bank-2', 'true', null],
    ['autodetect.csv', companyId, null, 'true', null],
  ]);
});

it('discards cancelled batch context and does not attach its GL or totals to a new upload', async () => {
  const { fixture, user, openSetup } = setupBankImport({
    rejectBank: (state) => state.bankPosts.length === 1 ? bankFailure : undefined,
    respondToImport: (data) => {
      const [name, , target] = requestParts(data);
      if (name === 'completed.csv') return imported(9, 5, 4);
      return target ? imported(2, 1, 0) : missingBank();
    },
  });
  const abandoned = await openSetup(['completed.csv', 'abandoned.csv'].map(syntheticFile));
  await user.click(abandoned.getByRole('button', { name: 'common.save' }));
  expect(await abandoned.findByText(bankFailure)).toBeVisible();
  await user.click(abandoned.getByRole('button', { name: 'common.cancel' }));
  expect(screen.getByRole('button', { name: 'banks.importStatement' })).toBeDisabled();

  const fresh = await openSetup([syntheticFile('fresh.csv')]);
  await user.click(fresh.getByRole('button', { name: 'importPage.linkExisting' }));
  await user.click(fresh.getByText('importPage.selectAssetAccount'));
  await user.click(await screen.findByText('Active checking'));
  await user.click(fresh.getByRole('button', { name: 'common.save' }));

  const result = within(await screen.findByRole('dialog', { name: 'banks.importSuccess' }));
  expect(result.getByText('1 / 2')).toBeVisible();
  expect(fixture.bankPosts).toEqual([bankPayload('created-gl'), bankPayload(later.id)]);
  expect(fixture.imports.map(requestParts)).toEqual([
    ['completed.csv', companyId, null, null, null], ['abandoned.csv', companyId, null, null, null],
    ['fresh.csv', companyId, null, null, null], ['fresh.csv', companyId, 'created-bank', null, null],
  ]);
});

it('does not send a bank POST or reuse prior files after a company switch during GL creation', async () => {
  let releaseGl!: () => void;
  const gate = new Promise<void>(resolve => { releaseGl = resolve; });
  const { fixture, user, openSetup, startImport, rerender } = setupBankImport({
    rejectBank: () => 'Bank POST must not run after a company switch',
    respondToGl: async (account) => {
      await gate;
      return Response.json({ account }, { status: 201 });
    },
    respondToImport: (data) => data.get('companyId') === companyId ? missingBank() : imported(6, 4, 1),
  });
  const dialog = await openSetup([syntheticFile('old-company.csv')]);
  await user.click(dialog.getByRole('button', { name: 'common.save' }));
  await waitFor(() => expect(fixture.glPosts).toEqual([glPayload('1010-02')]));

  auth.activeCompany = otherCompany;
  rerender(<ImportPage />);
  await act(async () => { releaseGl(); });
  expect(fixture.bankPosts).toEqual([]);
  expect(screen.queryByText('old-company.csv')).not.toBeInTheDocument();
  expect(screen.queryByRole('dialog', { name: 'banks.newBankAccount' })).not.toBeInTheDocument();

  await startImport([syntheticFile('new-company.csv')]);
  const result = within(await screen.findByRole('dialog', { name: 'banks.importSuccess' }));
  expect(result.getByText('4 / 6')).toBeVisible();
  expect(fixture.imports.map(requestParts)).toEqual([
    ['old-company.csv', companyId, null, null, null], ['new-company.csv', otherCompany.id, null, null, null],
  ]);
});

it('preserves ordinary autodetection and result without opening bank setup', async () => {
  const { fixture, startImport } = setupBankImport({ respondToImport: () => imported(4, 3, 1) });
  await startImport();
  const result = within(await screen.findByRole('dialog', { name: 'banks.importSuccess' }));
  expect(result.getByText('3 / 4')).toBeVisible();
  expect(fixture.imports.map(requestParts)).toEqual([['synthetic.csv', companyId, null, null, null]]);
  expect(fixture.catalogReads).toEqual([]);
  expect(fixture.glPosts).toEqual([]);
  expect(fixture.bankPosts).toEqual([]);
});

it('preserves EntityAccountGuidance preview and creation under its selected parent', async () => {
  const revenue = { ...parent, id: 'revenue', code: '4100', normalBalance: 'credit', accountType: 'revenue' };
  const first = { ...revenue, id: 'first', code: '4100-01', name: 'First', parentId: revenue.id };
  const third = { ...first, id: 'third', code: '4100-03', name: 'Third' };
  const payload = { code: '4100-02', name: 'Rent', accountType: 'revenue', normalBalance: 'credit', parentId: revenue.id };
  const created = { ...payload, id: 'new-revenue' };
  const fetchMock = vi.fn(async () => Response.json({ account: created }, { status: 201 }));
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  const onCreated = vi.fn();
  const onSelect = vi.fn();
  render(<EntityAccountGuidance accounts={[revenue, first, third]} companyId={companyId} selectedCode={first.code} locale="en"
    clarification="" rentReceipt={false} onClarify={vi.fn()} onSelect={onSelect} onCreated={onCreated}
    onBusyChange={vi.fn()} t={t} />);

  await user.click(screen.getByTestId('create-subaccount-btn'));
  await user.click(screen.getByText('Technical details'));
  expect(screen.getByText('Cash → 4100-02')).toBeVisible();
  await user.type(screen.getByRole('textbox', { name: 'learning.accountGuidance.childName' }), 'Rent');
  await user.click(screen.getByTestId('confirm-subaccount-btn'));

  await waitFor(() => expect(onCreated).toHaveBeenCalledWith(created));
  expect(onSelect).toHaveBeenCalledWith('4100-02');
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(`/api/accounts?companyId=${companyId}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-locale': 'en' }, body: JSON.stringify(payload),
  });
});
