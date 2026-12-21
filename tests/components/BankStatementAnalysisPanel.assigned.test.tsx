// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { BankStatementAnalysisPanel } from '@/components/spa/BankStatementAnalysisPanel';

vi.mock('@/store/language-store', () => ({
  useLanguageStore: (selector?: (value: any) => unknown) => {
    const value = { language: 'es', t: (key: string, values?: Record<string, number>) => {
      if (key.endsWith('.savedMovementCount')) return `${values?.count} assigned to:`;
      if (key.endsWith('.savedMovementOne')) return '1 assigned to:'
      return key;
    } };
    return selector ? selector(value) : value;
  },
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('collapses an assigned group without editing controls and keeps pending review available', async () => {
  const row = { date: '2025-01-01', amount: -10, currency: 'USD', bankAccount: 'Example bank', bankAccountId: 'bank' };
  const entity = { id: 'saved-entity', name: 'Assigned entity', confirmedRole: 'SOCIO' };
  const fetchMock = vi.fn((url: string) => Promise.resolve({ ok: true, json: async () => url.includes('statementId=')
    ? { results: [
      { ...row, id: 'a', description: 'Recorded transfer one', state: 'categorized', accountCode: '3020-04', account: 'Example account', entity },
      { ...row, id: 'b', description: 'Recorded transfer two', state: 'categorized', accountCode: '3020-04', account: 'Example account', entity },
      { ...row, id: 'c', description: 'Review this movement', state: 'pending', entity: { id: 'pending-entity', name: 'Pending entity' } },
    ], balances: [], statementCount: 1 }
    : { statements: [{ id: 'one', accountName: 'Example bank', startDate: '2025-01-01', endDate: '2025-01-31' }] } }));
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  render(<BankStatementAnalysisPanel companyId="fake" accounts={[]} onClose={() => {}} onSuggestRule={() => {}} />);
  const start = await screen.findByRole('button', { name: 'bankRules.analyzeStatement' });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);
  const group = (await screen.findByText('3020-04 · Example account', { selector: 'strong' })).closest('details')!;
  expect(group).not.toHaveAttribute('open');
  expect(within(group).getByText('bankRules.statementAnalysis.savedRole.SOCIO', { exact: false })).toBeInTheDocument();
  expect(within(group).queryByRole('checkbox', { hidden: true })).not.toBeInTheDocument();
  expect(within(group).queryByText('bankRules.statementAnalysis.suggestRule')).not.toBeInTheDocument();
  await user.click(within(group).getByText('3020-04 · Example account', { selector: 'strong' }));
  expect(group).toHaveAttribute('open');
  expect(within(group).getByText('Recorded transfer one')).toBeVisible();
  expect(within(group).getByText('Recorded transfer two')).toBeVisible();
  expect(screen.getByText('Review this movement')).toBeVisible();
  expect(screen.getByRole('button', { name: 'bankRules.statementAnalysis.suggestRule' })).toBeInTheDocument();
  expect(fetchMock.mock.calls).toHaveLength(2);
});

it.each([[true, 'Example Finance', false], [false, 'bankRules.statementAnalysis.publicLookupNotFound', false], [true, 'Example Finance', true]] as const)(
  'looks up the selected entity before the existing relationship question without saving (%s, %s, selection %s)', async (found, expected, choose) => {
    const posts: Array<[string, unknown]> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') posts.push([url, JSON.parse(String(init.body))]);
      return { ok: true, json: async () => url.includes('/public-business') ? {
        candidates: found ? [...(choose ? [{ name: 'Other Services', summary: 'Construction firm', url: 'https://other.example/' }] : []), { name: 'Example Finance', summary: 'Vehicle lender', url: 'https://en.wikipedia.org/?curid=42' }] : [],
      } : url.includes('/api/learning/suggest-role') ? { question: '¿Elegiste el movimiento correcto?' }
        : url.includes('statementId=') ? { balances: [], statementCount: 1, results: [{
        id: 'fixture', date: '2025-01-01', description: 'Private details VEHICLE ID: abc123', amount: -20, currency: 'USD',
        bankAccount: 'Test bank', bankAccountId: 'bank', state: 'pending', entity: { id: 'entity', name: 'Example Finance/ABC' },
      }] } : { statements: [{ id: 'one', accountName: 'Test bank', startDate: '2025-01-01', endDate: '2025-01-31' }] } };
    });
    vi.stubGlobal('fetch', fetchMock);
    const user = userEvent.setup();
    render(<BankStatementAnalysisPanel companyId="fake" accounts={[]} onClose={() => {}} onSuggestRule={() => {}} />);
    const start = await screen.findByRole('button', { name: 'bankRules.analyzeStatement' });
    await waitFor(() => expect(start).toBeEnabled());
    await user.click(start);
    expect(posts).toEqual([]);
    await user.click(await screen.findByText('bankRules.statementAnalysis.relationshipTitle'));
    const commercial = await screen.findByRole('textbox', { name: 'bankRules.statementAnalysis.publicLookupCommercialName' });
    expect(commercial).toHaveValue('');
    expect(posts).toEqual([]);
    await user.type(commercial, 'Example Finance');
    await user.click(screen.getByRole('button', { name: 'bankRules.statementAnalysis.publicLookupCommercialSearch' }));
    if (choose) {
      const choice = await screen.findByRole('button', { name: 'Example Finance' });
      const other = screen.getByRole('button', { name: 'Other Services' });
      expect(other).toBeVisible();
      expect(choice.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(screen.queryByRole('textbox', { name: 'bankRules.statementAnalysis.relationshipQuestion' })).not.toBeInTheDocument();
      await user.click(choice);
      expect(posts).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Other Services' })).not.toBeInTheDocument();
    }
    expect(await screen.findByText(expected, { exact: true })).toBeVisible();
    const input = screen.getByRole('textbox', { name: 'bankRules.statementAnalysis.relationshipQuestion' });
    const info = screen.getByText(expected, { exact: true }).closest('[role="status"]')!;
    expect(info.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(posts).toEqual([['/api/company-knowledge/public-business?companyId=fake', { publicName: 'Example Finance', manual: true }]]);
    if (found) {
      await user.type(input, 'Reparación de una casa{enter}');
      expect(await screen.findByText('¿Elegiste el movimiento correcto?')).toBeVisible();
      expect(posts[1]).toEqual(['/api/learning/suggest-role?companyId=fake', {
        relationshipOnly: true, description: 'Reparación de una casa', movementClarification: '',
        publicIdentity: { name: 'Example Finance', summary: 'Vehicle lender' },
      }]);
      expect(posts).toHaveLength(2);
    }
  },
);

it('sends analysis answers with Enter without confirming or assigning anything', async () => {
  const body = vi.fn();
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => ({
    ok: true,
    json: async () => {
      if (url.includes('/api/learning/suggest-role')) {
        const sent = JSON.parse(String(init?.body));
        body(sent);
        if (sent.relationshipOnly) return sent.description.includes('Proveedor')
          ? { relationship: 'Proveedor de taller' }
          : sent.movementClarification
          ? { relationship: 'Socio dueño' }
          : { question: '¿Es dueño?' };
        if (sent.previewAnswer === 'Reintegro de taller') return {
          interpretation: 'Reintegro de gastos de taller', accountId: null, accountIssue: 'missing',
          subaccountProposal: { parent: { id: 'fixture-account' }, name: 'Reintegros de taller' },
        };
        return sent.previewAnswer ? {} : { question: '¿Para qué fue?' };
      }
      if (url.includes('statementId=')) return { results: [{
        id: 'tx', date: '2025-01-01', description: 'Transferencia de prueba', amount: -10, currency: 'USD',
        bankAccount: 'Example bank', bankAccountId: 'bank', state: 'pending', entity: { id: 'entity', name: 'Persona de prueba', confirmedIdentity: 'Persona de prueba' },
      }], balances: [], statementCount: 1 };
      return { statements: [{ id: 'one', accountName: 'Example bank', startDate: '2025-01-01', endDate: '2025-01-31' }] };
    },
  }));
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  render(<BankStatementAnalysisPanel companyId="fake" accounts={[{ id: 'fixture-account', code: '12', name: 'Reintegros', normalBalance: 'debit', accountType: 'asset', parentId: null },
    { id: 'reused-account', code: '12-01', name: 'International Reintegros de taller', normalBalance: 'debit', accountType: 'asset', parentId: 'fixture-account' },
    { id: 'conflict-account', code: '61-01', name: 'Reintegros de taller', normalBalance: 'debit', accountType: 'expense', parentId: null },
  ]} onClose={() => {}} onSuggestRule={() => {}} />);
  const start = await screen.findByRole('button', { name: 'bankRules.analyzeStatement' });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);
  await user.click(await screen.findByText('bankRules.statementAnalysis.relationshipTitle'));
  expect(screen.queryByText('bankRules.statementAnalysis.identityLookup')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Es una entidad nueva' })).not.toBeInTheDocument();
  const relationship = screen.getByRole('textbox', { name: 'bankRules.statementAnalysis.relationshipQuestion' });
  await user.click(relationship);
  await user.keyboard('{Enter}');
  expect(body).not.toHaveBeenCalled();
  await user.keyboard('Soy socio{Shift>}{Enter}{/Shift}de esta empresa');
  expect(relationship).toHaveValue('Soy socio\nde esta empresa');
  expect(body).not.toHaveBeenCalled();
  await user.keyboard('{Enter}{Enter}');
  const clarification = await screen.findByRole('textbox', { name: '¿Es dueño?' });
  expect(body).toHaveBeenCalledTimes(1);
  await user.type(clarification, 'Sí, dueño{Enter}');
  const confirm = await screen.findByRole('button', { name: 'bankRules.statementAnalysis.relationshipConfirm' });
  expect(confirm).toBeVisible();
  await user.click(relationship);
  await user.keyboard('{Enter}');
  expect(confirm).toBeVisible();
  expect(body).toHaveBeenCalledTimes(2);
  await user.click(confirm);
  const movement = screen.getByRole('checkbox', { name: 'bankRules.statementAnalysis.selectMovement' });
  await user.click(movement);
  await user.click(screen.getByRole('button', { name: 'bankRules.statementAnalysis.accountLookUp' }));
  const reply = await screen.findByRole('textbox', { name: '¿Para qué fue?' });
  await user.type(reply, 'Retiro de socio{Enter}{Enter}');
  await waitFor(() => expect(body).toHaveBeenCalledTimes(4));
  expect(body).toHaveBeenLastCalledWith(expect.objectContaining({ previewAccountOnly: true, previewAnswer: 'Retiro de socio' }));
  await screen.findByText('bankRules.statementAnalysis.accountNoMatch');
  await user.click(screen.getByRole('button', { name: 'bankRules.statementAnalysis.accountLookUp' }));
  await screen.findByRole('textbox', { name: /fue/ });
  expect(body).toHaveBeenLastCalledWith(expect.objectContaining({ resetClarification: false, movementClarification: 'Retiro de socio' }));
  await user.click(screen.getByRole('button', { name: 'bankRules.statementAnalysis.accountStartOver' }));
  const retry = screen.getByRole('textbox', { name: 'bankRules.statementAnalysis.accountPurposeQuestion' });
  expect(retry).toHaveValue('');
  expect(movement).toBeChecked();
  expect(body).toHaveBeenCalledTimes(5);
  await user.type(retry, 'Reintegro de taller{Enter}');
  await waitFor(() => expect(body).toHaveBeenCalledTimes(6));
  expect(body).toHaveBeenLastCalledWith(expect.objectContaining({ previewRole: 'Socio dueño', movementClarification: 'Reintegro de taller' }));
  expect(await screen.findByText('bankRules.statementAnalysis.accountInterpretation')).toBeVisible();
  expect(screen.getByText('bankRules.statementAnalysis.accountPreviewMissing')).toBeVisible();
  expect(screen.getByText('bankRules.statementAnalysis.accountSubaccountProposal')).toBeVisible();
  await user.click(screen.getByTestId('create-subaccount-btn'));
  const duplicateReview = within(screen.getByTestId('subaccount-match-review'));
  expect(duplicateReview.getByText('12-01 - International Reintegros de taller')).toBeVisible();
  expect(duplicateReview.getByText('61-01 - Reintegros de taller')).toBeVisible();
  expect(screen.getByTestId('confirm-subaccount-btn')).toBeDisabled();
  expect(duplicateReview.getAllByRole('button', { name: 'learning.accountGuidance.matchReuse' })).toHaveLength(1);
  await user.click(duplicateReview.getByRole('button', { name: 'learning.accountGuidance.matchReuse' }));
  expect(screen.getByText(/(?:Selected account|Cuenta seleccionada): International Reintegros de taller/)).toBeVisible();
  expect(screen.queryByTestId('create-subaccount-btn')).not.toBeInTheDocument();
  expect(movement).toBeChecked();
  expect(fetchMock.mock.calls.filter(([, init]) => ['POST', 'PATCH', 'PUT', 'DELETE'].includes(init?.method ?? '')).map(([url]) => url))
    .toEqual([
      ...Array(2).fill('/api/learning/suggest-role?companyId=fake'),
      '/api/ai-assistant/memory?companyId=fake', // only the explicit Confirm click writes a fact
      ...Array(4).fill('/api/learning/suggest-role?companyId=fake'),
    ]);

  await user.click(screen.getByText('Socio dueño', { exact: true, selector: 'summary span' }));
  const editRole = screen.getByRole('textbox', { name: 'bankRules.statementAnalysis.relationshipQuestion' });
  await user.clear(editRole);
  expect(screen.getByText('Socio dueño', { exact: true, selector: 'summary span' })).toBeVisible();
  await user.type(editRole, 'Proveedor de taller{Enter}');
  expect(screen.getByText('Socio dueño', { exact: true, selector: 'summary span' })).toBeVisible();
  await user.click(await screen.findByRole('button', { name: 'bankRules.statementAnalysis.relationshipConfirm' }));
  expect(movement).toBeChecked();
  await user.click(screen.getByRole('button', { name: 'bankRules.statementAnalysis.accountLookUp' }));
  await waitFor(() => expect(body).toHaveBeenLastCalledWith(expect.objectContaining({
    previewRole: 'Proveedor de taller', movementClarification: 'Reintegro de taller',
  })));
});


it('warns immediately on selecting a mixed entity group and clears the warning when only similar rows remain', async () => {
  const base = { date: '2025-02-01', amount: -10, currency: 'USD', bankAccount: 'Example bank', bankAccountId: 'bank', state: 'pending', entity: { id: 'entity', name: 'Supplier company' } };
  const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => {
    if (url.includes('/api/learning/suggest-role')) return { question: '¿Para qué fue?' };
    if (url.includes('statementId=')) return { balances: [], statementCount: 1, results: [
      { ...base, id: 'first', description: 'Transfer to Supplier company Conf# xy9321' },
      { ...base, id: 'second', amount: -50, description: 'Transfer to Supplier company Conf# ab9322' },
      { ...base, id: 'different', description: 'Transfer to Supplier company for equipment Conf# az9313' },
    ] };
    return { statements: [{ id: 'one', accountName: 'Example bank', startDate: '2025-02-01', endDate: '2025-02-28' }] };
  } }));
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  render(<BankStatementAnalysisPanel companyId="fake" accounts={[]} onClose={() => {}} onSuggestRule={() => {}} />);
  const start = await screen.findByRole('button', { name: 'bankRules.analyzeStatement' });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);
  const group = await screen.findByRole('checkbox', { name: 'bankRules.statementAnalysis.selectGroup' });
  const suggest = () => screen.getByRole('button', { name: 'bankRules.statementAnalysis.accountLookUp' });
  const warning = 'bankRules.statementAnalysis.accountMixedSelection';
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  await user.click(group);
  expect(screen.getByText(warning)).toBeVisible();
  expect(suggest()).toBeDisabled();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const rows = screen.getAllByRole('checkbox', { name: 'bankRules.statementAnalysis.selectMovement' });
  const marked = () => rows.map(row => row.closest('li')?.hasAttribute('data-selection-conflict'));
  expect(marked()).toEqual([false, false, true]);
  expect(screen.getByText('bankRules.statementAnalysis.accountMixedTitle')).toBeVisible();
  await user.click(rows[0]!);
  expect(marked()).toEqual([false, true, true]);
  await user.click(rows[0]!);
  await user.click(rows[2]!);
  expect(marked()).toEqual([false, false, false]);
  expect(screen.queryByText(warning)).not.toBeInTheDocument();
  expect(rows[0]).toBeChecked();
  expect(rows[1]).toBeChecked();
  expect(suggest()).toBeEnabled();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await user.click(suggest());
  expect(await screen.findByRole('textbox', { name: '¿Para qué fue?' })).toBeVisible();
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it('shows the remembered relationship at reopening and lets the user edit it', async () => {
  const relation = 'Empresa de los mismos socios';
  const fetchMock = vi.fn(async (url: string) => ({
    ok: true, json: async () => url.includes('statementId=') ? { results: [{
      id: 'pending-1', date: '2025-01-01', description: 'Transferencia', amount: -10, currency: 'USD',
      bankAccount: 'Example bank', bankAccountId: 'bank', state: 'pending',
      entity: { id: 'entity', name: 'Empresa de prueba', rememberedRelationship: relation },
    }], balances: [], statementCount: 1 } : {
      statements: [{ id: 'one', accountName: 'Example bank', startDate: '2025-01-01', endDate: '2025-01-31' }],
    },
  }));
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  render(<BankStatementAnalysisPanel companyId="fake" accounts={[]} onClose={() => {}} onSuggestRule={() => {}} />);
  const start = await screen.findByRole('button', { name: 'bankRules.analyzeStatement' });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);
  const saved = (await screen.findAllByText(relation)).find(node => node.closest('summary'))!;
  expect(saved).toBeVisible();
  await user.click(saved);
  const input = screen.getByRole('textbox', { name: 'bankRules.statementAnalysis.relationshipQuestion' });
  expect(input).toHaveValue(relation);
  await user.type(input, ' vinculada');
  expect(input).toHaveValue(relation + ' vinculada');
  expect(saved).toHaveTextContent(relation);
  expect(fetchMock.mock.calls).toHaveLength(2);
});

it('keeps the one pending row above the collapsed assigned history in the same entity', async () => {
  const entity = { id: 'mixed', name: 'Example entity', confirmedRole: 'SOCIO' };
  const row = { date: '2025-09-02', amount: -4000, currency: 'USD', bankAccount: 'Example bank', bankAccountId: 'bank', entity };
  const saved = Array.from({ length: 23 }, (_, i) => ({
    ...row, id: 'saved-' + i, description: 'Saved movement ' + i, state: 'categorized',
    account: 'Existing investment', accountCode: '1200-01',
  }));
  const fetchMock = vi.fn(async (url: string) => ({ ok: true, json: async () => url.includes('statementId=')
    ? { results: [...saved, { ...row, id: 'pending', description: 'Cuota casa', state: 'pending' }], balances: [], statementCount: 1 }
    : { statements: [{ id: 'one', accountName: 'Example bank', startDate: '2025-09-01', endDate: '2025-09-30' }] } }));
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  render(<BankStatementAnalysisPanel companyId="fake" accounts={[]} onClose={() => {}} onSuggestRule={() => {}} />);
  const start = await screen.findByRole('button', { name: 'bankRules.analyzeStatement' });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);
  const pending = await screen.findByText('Cuota casa');
  const details = screen.getByText('bankRules.statementAnalysis.savedAssignmentDetail').closest('details')!;
  expect(pending).toBeVisible();
  expect(details).not.toHaveAttribute('open');
  expect(pending.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'bankRules.statementAnalysis.assign' })).toHaveLength(1);
  await user.click(screen.getByRole('checkbox', { name: 'bankRules.statementAnalysis.selectGroup' }));
  expect(screen.getByRole('checkbox', { name: 'bankRules.statementAnalysis.selectMovement' })).toBeChecked();
  expect(screen.queryByText('bankRules.statementAnalysis.accountMixedSelection')).not.toBeInTheDocument();
  await user.click(within(details).getByText('bankRules.statementAnalysis.savedAssignmentDetail'));
  expect(details).toHaveAttribute('open');
  expect(within(details).getAllByRole('listitem')).toHaveLength(23);
  expect(within(details).getByText('Saved movement 0')).toBeVisible();
  expect(within(details).queryByRole('button')).not.toBeInTheDocument();
  expect(within(details).queryByRole('checkbox')).not.toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('shows both accounts in the collapsed header and keeps the transaction detail below', async () => {
  const row = { date: '2025-01-01', amount: -10, currency: 'USD', bankAccount: 'Example bank', bankAccountId: 'bank', state: 'categorized', entity: { id: 'entity', name: 'Example group' } };
  const fetchMock = vi.fn((url: string) => Promise.resolve({ ok: true, json: async () => url.includes('statementId=')
    ? { results: [
      { ...row, id: 'a', description: 'First transfer', accountCode: '1200-11', account: 'Investment' },
      { ...row, id: 'b', description: 'Second transfer', accountCode: '1200-11-01', account: 'Property contribution' },
      { ...row, id: 'c', description: 'Third transfer', accountCode: '1200-11', account: 'Investment' },
    ], balances: [], statementCount: 1 }
    : { statements: [{ id: 'one', accountName: 'Example bank', startDate: '2025-01-01', endDate: '2025-01-31' }] } }));
  vi.stubGlobal('fetch', fetchMock);
  const user = userEvent.setup();
  render(<BankStatementAnalysisPanel companyId="fake" accounts={[]} onClose={() => {}} onSuggestRule={() => {}} />);
  const start = await screen.findByRole('button', { name: 'bankRules.analyzeStatement' });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);
  const heading = await screen.findByText('Example group (3)');
  const summary = heading.closest('summary')!;
  const group = summary.closest('details')!;
  expect(group).not.toHaveAttribute('open');
  const breakdown = within(summary).getByLabelText('bankRules.statementAnalysis.savedByAccount');
  expect(breakdown).toBeVisible();
  expect(within(breakdown).getByText('2 assigned to:').parentElement).toHaveTextContent('1200-11 · Investment');
  expect(within(breakdown).getByText('1 assigned to:').parentElement).toHaveTextContent('1200-11-01 · Property contribution');
  expect(within(group).getByText('First transfer')).not.toBeVisible();
  await user.click(heading);
  expect(within(group).getAllByLabelText('bankRules.statementAnalysis.savedByAccount')).toHaveLength(1);
  expect(within(group).getAllByText(/^(First|Second|Third) transfer$/).map(row => row.textContent))
    .toEqual(['First transfer', 'Second transfer', 'Third transfer']);
  expect(within(group).queryByRole('checkbox')).not.toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it.each(['ACH', 'EDI'] as const)('suggests a scoped draft for %s payments with different IDs without mixing named parties', async (format) => {
  const base = { date: '2025-02-01', amount: -10, currency: 'USD', bankAccount: 'Example bank', bankAccountId: 'bank', state: 'pending', entity: { id: 'entity', name: 'EXAMPLE CARDS' } };
  const prefix = format === 'ACH' ? 'EXAMPLE CARDS DES:ACH PMT ID:' : 'EXAMPLE CARDS 6795 DES:EDI PAYMNT ID:';
  if (format === 'EDI') base.amount = 10;
  const description = (reference: string, party: string) => prefix + reference + ' INDN:' + party + (format === 'ACH' ? ' CO ID:812 CCD' : '');
  const results = [
    { ...base, id: 'a', description: description('65432', 'JANE SAMPLE') },
    { ...base, id: 'b', description: description(format === 'EDI' ? 'ABCDEF' : '12345', 'JANE SAMPLE') },
    { ...base, id: 'c', description: description('56789', 'JANE SAMPLE JR') },
  ];
  const fetchMock = vi.fn(async (url: string) => ({
    ok: true,
    json: async () => url.includes('statementId=') ? { results, balances: [], statementCount: 1 }
      : url.includes('/api/learning/suggest-role') ? { accountId: 'card-account' }
      : { statements: [{ id: 'one', accountName: 'Example bank', startDate: '2025-02-01', endDate: '2025-02-28' }] },
  }));
  vi.stubGlobal('fetch', fetchMock);
  const onSuggestRule = vi.fn();
  const user = userEvent.setup();
  render(<BankStatementAnalysisPanel companyId="fake" accounts={[{ id: 'card-account', code: '3010-01', name: 'Card payments', normalBalance: format === 'ACH' ? 'debit' : 'credit', accountType: 'equity', parentId: null }]} onClose={() => {}} onSuggestRule={onSuggestRule} />);
  const start = await screen.findByRole('button', { name: 'bankRules.analyzeStatement' });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);
  const rows = await screen.findAllByRole('checkbox', { name: 'bankRules.statementAnalysis.selectMovement' });
  await user.click(rows[0]!);
  await user.click(rows[1]!);
  await user.click(screen.getByRole('button', { name: 'bankRules.statementAnalysis.accountLookUp' }));
  const buttons = screen.getAllByRole('button', { name: 'bankRules.statementAnalysis.assign' });
  await waitFor(() => expect(buttons[0]).toBeEnabled());
  await user.click(buttons[0]!);
  await user.click(buttons[1]!);
  const suggest = screen.getByRole('button', { name: 'bankRules.statementAnalysis.suggestRule' });
  expect(suggest).toBeEnabled();
  await user.click(suggest);
  expect(onSuggestRule).toHaveBeenCalledOnce();
  expect(onSuggestRule).toHaveBeenCalledWith(expect.objectContaining({
    conditionType: 'starts_with', conditionValue: prefix,
    requiredDescription: format === 'ACH' ? 'INDN:JANE SAMPLE CO ID:' : 'INDN:JANE SAMPLE',
    ...(format === 'EDI' ? { requiredDescriptionOperator: 'ends_with' } : {}),
    exampleCount: 2, direction: format === 'ACH' ? 'debit' : 'credit', bankAccountId: 'bank',
    account: expect.objectContaining({ id: 'card-account' }),
  }), expect.any(Function));
  const draft = onSuggestRule.mock.calls[0]![0];
  expect(results.filter(row => row.description.startsWith(draft.conditionValue) &&
    (draft.requiredDescriptionOperator === 'ends_with' ? row.description.endsWith(draft.requiredDescription)
      : row.description.includes(draft.requiredDescription))).map(row => row.id)).toEqual(['a', 'b']);
  expect(suggest).toBeVisible();
  expect(screen.queryByRole('button', { name: /ruleSavedGroup/ })).not.toBeInTheDocument();
  const { act } = await import('@testing-library/react');
  act(() => onSuggestRule.mock.calls[0]![1]());
  const summary = screen.getByRole('button', { name: /ruleSavedGroup/ });
  expect(summary).toHaveAttribute('aria-expanded', 'false');
  expect(suggest).not.toBeVisible();
  await user.click(summary);
  expect(summary).toHaveAttribute('aria-expanded', 'true');
  expect(rows[0]).toBeChecked();
  expect(rows[1]).toBeChecked();
  await user.click(rows[2]!);
  expect(suggest).toBeDisabled();
  expect(fetchMock).toHaveBeenCalledTimes(3);
});
