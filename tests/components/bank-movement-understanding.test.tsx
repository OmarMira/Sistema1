// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EconomicMovementPanel } from '@/components/spa/banks/EconomicMovementPanel';
import { BankDetailView } from '@/components/spa/banks/BankDetailView';
import { BanksPage } from '@/components/spa/BanksPage';
import { useAuthStore } from '@/store/auth-store';
import { useLanguageStore } from '@/store/language-store';

const companyId = 'company-1';
const glAccount = { id: 'gl', code: '100', name: 'Caja', accountType: 'asset' };
const account = {
  id: 'bank-1', companyId, accountName: 'Cuenta uno', bankName: 'Banco', accountNo: null,
  routingNo: null, glAccountId: 'gl', balance: 25, initialBalance: 25, currency: 'USD',
  isActive: true, createdAt: '', updatedAt: '', glAccount, _count: { statements: 1 },
};
const evidence = { transactionId: 'tx-1', statementId: 'statement', date: '2026-05-01T12:00:00Z',
  description: 'Movimiento uno', amount: '-25.00', direction: 'debit' };
const tx = { id: evidence.transactionId, date: evidence.date, description: evidence.description,
  amount: -25, reference: null, isReconciled: false, glAccountId: 'gl', glAccount };
const second = { ...tx, id: 'tx-2', description: 'Movimiento dos', glAccountId: null, glAccount: null };
const candidate = (explanation: string) => ({ explanation, support: [{ explanationId: 'meaning',
  explanationVersionId: 'version', permissions: [], evidence: [{ ...evidence, description: 'Evidencia real' }] }] });
const labels = {
  exact_match: 'Coincidencia exacta', conflict: 'Hay más de una explicación',
  already_confirmed: 'Movimiento ya confirmado', opposite_direction: 'Dirección opuesta',
  no_exact_match: 'Sin coincidencia exacta',
};
function prepared(reason: keyof typeof labels = 'conflict', movementId = tx.id, bankAccountId = account.id) {
  const candidates = reason === 'conflict' ? [candidate('Primera explicación'), candidate('Segunda explicación')]
    : reason === 'exact_match' ? [candidate('Primera explicación')] : [];
  return { id: `emission-${movementId}`, status: 'PREPARED', companyId, movementId, actorId: 'actor', recipientId: 'actor',
    candidateIds: ['z-first', 'a-second'].slice(0, candidates.length), suggestion: {
      movement: { ...evidence, transactionId: movementId, bankAccountId, currency: 'USD' },
      status: reason === 'exact_match' ? 'suggested' : reason === 'opposite_direction' ? 'excluded' : 'pending',
      reason, candidates, directionExclusions: reason === 'opposite_direction'
        ? [{ ...candidate('Explicación descartada'), permittedDirection: 'credit' }] : [],
    } };
}
const fetchMock = vi.fn<typeof fetch>();
function json(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status }); }
function ok(stage: 'DELIVERED' | 'PRESENTED', candidateIds: string[], movementId = tx.id) {
  return json({ id: stage, status: stage, companyId, actorId: 'actor', recipientId: 'actor',
    emissionId: `emission-${movementId}`, candidateIds: [...candidateIds].sort(), deliveryId: 'DELIVERED' });
}
function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}
function click(name: string) { fireEvent.click(screen.getByRole('button', { name })); }
function open(description = tx.description) {
  fireEvent.click(within(screen.getByRole('row', { name: new RegExp(description) }))
    .getByRole('button', { name: 'Entender movimiento' }));
}
function requests() {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes('/economic/')).map(([url, init]) => ({
    url, method: init?.method, body: JSON.parse(String(init?.body)),
  }));
}
const url = (stage: string) => `/api/banks/economic/${stage}?companyId=${companyId}`;
const post = (stage: string, body: object) => ({ url: url(stage), method: 'POST', body });
const payload = (candidateIds: string[], movementId = tx.id) => ({ emissionId: `emission-${movementId}`, candidateIds });
const detail = { account, transactions: [tx, second], onBack: vi.fn(), onEdit: vi.fn(), onReclassify: vi.fn(), economicCompanyId: companyId };

beforeEach(() => {
  useLanguageStore.getState().setLanguage('es');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useAuthStore.setState({ user: null, activeCompany: null }); });

it('delivers exactly what was received and presents only the selected visible alternative, without changing reclassification', async () => {
  fetchMock.mockResolvedValueOnce(json(prepared())).mockResolvedValueOnce(ok('DELIVERED', ['z-first', 'a-second']))
    .mockImplementationOnce(async () => {
      expect(screen.getByText('Primera explicación')).toBeVisible();
      expect(screen.queryByText('Segunda explicación')).not.toBeInTheDocument();
      return ok('PRESENTED', ['z-first']);
    });
  render(<BankDetailView {...detail} />);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(screen.queryByTestId('reclassify-btn-tx-2')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTestId('reclassify-btn-tx-1'));
  expect(detail.onReclassify).toHaveBeenCalledExactlyOnceWith(tx);
  expect(fetchMock).not.toHaveBeenCalled();
  open();
  await screen.findByRole('button', { name: 'Mostrar primera alternativa' });
  expect(requests()).toEqual([post('prepared', { movementId: tx.id, retryKey: expect.any(String) }),
    post('delivered', payload(['z-first', 'a-second']))]);
  click('Mostrar primera alternativa');
  await waitFor(() => expect(requests()).toHaveLength(3));
  expect(requests()[2]).toEqual(post('presented', payload(['z-first'])));
  expect(screen.getByText(/Evidencia real/)).toBeVisible();
});

it('confirms only the last explicit choice locally after presentation and forgets it on close', async () => {
  const receipt = prepared();
  const present = deferred();
  fetchMock.mockResolvedValueOnce(json(receipt)).mockResolvedValueOnce(ok('DELIVERED', receipt.candidateIds))
    .mockReturnValueOnce(present.promise).mockResolvedValueOnce(json(receipt))
    .mockResolvedValueOnce(ok('DELIVERED', receipt.candidateIds)).mockResolvedValueOnce(ok('PRESENTED', receipt.candidateIds));
  render(<BankDetailView {...detail} />);
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Mostrar todas las alternativas' }));
  const confirm = screen.getByRole('button', { name: 'Confirmar significado' });
  expect(confirm).toBeDisabled();
  await act(async () => present.resolve(ok('PRESENTED', receipt.candidateIds)));
  expect(confirm).toBeDisabled();
  fireEvent.click(screen.getByRole('radio', { name: 'Primera explicación' }));
  fireEvent.click(screen.getByRole('radio', { name: 'Segunda explicación' }));
  fireEvent.click(confirm);
  expect(screen.getByRole('status')).toHaveTextContent('Significado confirmado: Segunda explicación');
  expect(confirm).toBeDisabled();
  expect(fetchMock).toHaveBeenCalledTimes(3);
  click('Cerrar explicación');
  open();
  fireEvent.click(await screen.findByRole('button', { name: 'Mostrar todas las alternativas' }));
  await waitFor(() => expect(screen.getByRole('radio', { name: 'Segunda explicación' })).toBeEnabled());
  expect(screen.getByRole('radio', { name: 'Segunda explicación' })).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Confirmar significado' })).toBeDisabled();
  expect(screen.queryByText(/Significado confirmado:/)).not.toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

it.each([
  ['missing original', [second]], ['duplicate original', [tx, tx]],
  ['duplicate other', [tx, second, second]], ['blank id', [tx, { ...second, id: '  ' }]],
] as const)('blocks confirmation for invalid movement list: %s', async (_, transactions) => {
  fetchMock.mockResolvedValueOnce(json(prepared('exact_match'))).mockResolvedValueOnce(ok('DELIVERED', ['z-first']))
    .mockResolvedValueOnce(ok('PRESENTED', ['z-first']));
  render(<EconomicMovementPanel companyId={companyId} accountId={account.id} movementId={tx.id}
    retryKey="retry" transactions={transactions} onClose={vi.fn()} />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
  fireEvent.click(screen.getByRole('radio', { name: 'Primera explicación' }));
  const confirm = screen.getByRole('button', { name: 'Confirmar significado' });
  expect(confirm).toBeDisabled();
  fireEvent.click(confirm);
  expect(screen.getByRole('alert')).toHaveTextContent(/lista de movimientos/i);
  expect(screen.queryByText(/Significado confirmado:/)).not.toBeInTheDocument();
  expect(requests().map(call => call.url)).toEqual(['prepared', 'delivered', 'presented'].map(url));
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it.each(['close', 'account', 'company'])('keeps an exact manual partition until %s changes the panel scope', async reset => {
  const third = { ...second, id: 'tx-3', description: 'Movimiento tres' };
  const props = { ...detail, transactions: [tx, second, third] };
  function receipts() {
    fetchMock.mockResolvedValueOnce(json(prepared('exact_match'))).mockResolvedValueOnce(ok('DELIVERED', ['z-first']))
      .mockResolvedValueOnce(ok('PRESENTED', ['z-first']));
  }
  receipts();
  const view = render(<BankDetailView {...props} />);
  open();
  const box = (id: string) => screen.getByRole('checkbox', { name: new RegExp(id) });
  await waitFor(() => expect(box(second.id)).toBeEnabled());
  expect(box(tx.id)).toBeChecked();
  expect(box(tx.id)).toBeDisabled();
  expect(box(second.id)).not.toBeChecked();
  fireEvent.click(box(second.id));
  fireEvent.click(box(third.id));
  fireEvent.click(box(third.id));
  expect(screen.getByText('Incluidos: 2')).toBeVisible();
  fireEvent.click(screen.getByRole('radio', { name: 'Primera explicación' }));
  click('Confirmar significado');
  expect(screen.getByRole('status')).toHaveTextContent('Incluidos: tx-1, tx-2');
  expect(screen.getByRole('status')).toHaveTextContent(/Incluidos: tx-1, tx-2\s*Excluidos: tx-3$/);
  expect(box(second.id)).toBeDisabled();
  expect(fetchMock).toHaveBeenCalledTimes(3);
  if (reset === 'close') click('Cerrar explicación');
  else {
    const nextAccount = reset === 'account' ? { ...account, id: 'other' } : { ...account, companyId: 'other' };
    view.rerender(<BankDetailView {...props} account={nextAccount} economicCompanyId={nextAccount.companyId} />);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    view.rerender(<BankDetailView {...props} />);
  }
  receipts(); open();
  await waitFor(() => expect(box(second.id)).toBeEnabled());
  expect(box(second.id)).not.toBeChecked();
  expect(screen.getByText('Incluidos: 1')).toBeVisible();
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

it('retries the exact stage and payload after network failures, without presenting before delivery', async () => {
  fetchMock.mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(json(prepared('exact_match')))
    .mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(ok('DELIVERED', ['z-first']))
    .mockRejectedValueOnce(new TypeError('offline')).mockResolvedValueOnce(ok('PRESENTED', ['z-first']));
  render(<BankDetailView {...detail} />);
  open();
  await screen.findByRole('button', { name: 'Reintentar' });
  expect(requests()).toHaveLength(1);
  click('Reintentar');
  await screen.findByRole('button', { name: 'Reintentar' });
  expect(screen.queryByText('Primera explicación')).not.toBeInTheDocument();
  expect(requests()).toHaveLength(3);
  click('Reintentar');
  await screen.findByRole('button', { name: 'Reintentar' });
  expect(screen.getByText('Primera explicación')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Confirmar significado' })).toBeDisabled();
  expect(screen.getByRole('radio', { name: 'Primera explicación' })).toBeDisabled();
  click('Reintentar');
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Reintentar' })).not.toBeInTheDocument());
  const [prep] = requests();
  expect(requests()).toEqual([prep, prep, post('delivered', payload(['z-first'])), post('delivered', payload(['z-first'])),
    post('presented', payload(['z-first'])), post('presented', payload(['z-first']))]);
});

it('ignores late PREPARED when closed, and late DELIVERED when another movement is selected', async () => {
  const latePrepared = deferred();
  const lateDelivered = deferred();
  fetchMock.mockReturnValueOnce(latePrepared.promise).mockResolvedValueOnce(json(prepared()))
    .mockReturnValueOnce(lateDelivered.promise).mockResolvedValueOnce(json(prepared('no_exact_match', second.id)))
    .mockResolvedValueOnce(ok('DELIVERED', [], second.id)).mockResolvedValueOnce(ok('PRESENTED', [], second.id));
  render(<BankDetailView {...detail} />);
  open();
  await waitFor(() => expect(requests()).toHaveLength(1));
  click('Cerrar explicación');
  await act(async () => latePrepared.resolve(json(prepared())));
  expect(requests()).toHaveLength(1);
  open();
  await waitFor(() => expect(requests()).toHaveLength(3));
  open(second.description);
  await screen.findByText(labels.no_exact_match);
  await act(async () => lateDelivered.resolve(ok('DELIVERED', ['z-first', 'a-second'])));
  expect(screen.queryByText('Primera explicación')).not.toBeInTheDocument();
  expect(requests().filter(({ url: target }) => target === url('presented'))).toEqual([post('presented', payload([], second.id))]);
  expect(requests()[0].body.retryKey).not.toBe(requests()[1].body.retryKey);
});

it.each(Object.keys(labels) as (keyof typeof labels)[])('renders the real result for %s', async (reason) => {
  const receipt = prepared(reason);
  fetchMock.mockResolvedValueOnce(json(receipt)).mockResolvedValueOnce(ok('DELIVERED', receipt.candidateIds))
    .mockResolvedValueOnce(ok('PRESENTED', receipt.candidateIds));
  render(<BankDetailView {...detail} />);
  open();
  expect(await screen.findByText(labels[reason])).toBeVisible();
  if (reason === 'conflict') {
    click('Mostrar todas las alternativas');
    expect(screen.getByText('Segunda explicación')).toBeVisible();
  }
  if (reason === 'opposite_direction') expect(screen.getByText('Explicación descartada')).toBeVisible();
  await waitFor(() => expect(requests()).toHaveLength(3));
  expect(requests()[2]).toEqual(post('presented', payload(receipt.candidateIds)));
});

it('does not advance after a denied request or a receipt bound to a different account', async () => {
  fetchMock.mockResolvedValueOnce(json({ error: 'Forbidden' }, 403))
    .mockResolvedValueOnce(json(prepared('exact_match', tx.id, 'other-account')));
  render(<BankDetailView {...detail} />);
  open();
  expect(await screen.findByRole('alert')).toHaveTextContent('No tenés permiso');
  expect(screen.queryByRole('button', { name: 'Reintentar' })).not.toBeInTheDocument();
  click('Cerrar explicación');
  open();
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(requests()).toHaveLength(2);
  expect(screen.queryByText('Primera explicación')).not.toBeInTheDocument();
});

it('uses the active company in the real caller and abandons pending delivery on account change', async () => {
  const nextAccount = { ...account, id: 'bank-2', accountName: 'Cuenta dos' };
  const lateDelivered = deferred();
  useAuthStore.setState({ user: { id: 'actor', firstName: '', lastName: '', email: '', role: 'user' }, activeCompany: {
    id: companyId, legalName: '', taxId: null, isOnboardingComplete: true, role: 'company_admin',
  } });
  fetchMock.mockImplementation(async (input) => {
    const target = String(input);
    if (target === `/api/banks?companyId=${companyId}`) return json({ accounts: [account, nextAccount] });
    if (target === `/api/banks/${account.id}?companyId=${companyId}`) return json({ account: { ...account, recentTransactions: [tx] } });
    if (target === `/api/banks/${nextAccount.id}?companyId=${companyId}`) return json({ account: { ...nextAccount, recentTransactions: [second] } });
    if (target === url('prepared')) return json(prepared('exact_match'));
    if (target === url('delivered')) return lateDelivered.promise;
    return json({});
  });
  render(<BanksPage />);
  fireEvent.click(await screen.findByText(account.accountName));
  await screen.findByText(tx.description);
  open();
  await waitFor(() => expect(requests()).toHaveLength(2));
  click(useLanguageStore.getState().t('common.back'));
  fireEvent.click(await screen.findByText(nextAccount.accountName));
  await screen.findByText(second.description);
  await act(async () => lateDelivered.resolve(ok('DELIVERED', ['z-first'])));
  expect(requests()).toHaveLength(2);
  expect(screen.queryByText('Primera explicación')).not.toBeInTheDocument();
  act(() => useAuthStore.setState((s) => ({ activeCompany: { ...s.activeCompany!, role: 'viewer' } })));
  expect(screen.queryByRole('button', { name: 'Entender movimiento' })).not.toBeInTheDocument();
});
