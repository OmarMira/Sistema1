// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MovementBreakdownForm } from '@/components/import/MovementBreakdownForm';
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
vi.mock('@/store/language-store', () => ({ useLanguageStore: (select: any) => select({ language: 'en' }) }));
vi.mock('@/components/spa/journal/AccountSelector', () => ({
  AccountSelector: ({ accounts, value, onChange, placeholder }: any) => <select aria-label={placeholder} value={value ?? ''} onChange={event => onChange(event.target.value)}>
    <option value="">Choose</option>{accounts.map((a: any) => <option key={a.id} value={a.id}>{a.name}</option>)}
  </select>,
}));
const fetchMock = vi.fn();
const done = vi.fn();
const accounts = [
  { id: 'principal', code: 'LOCAL-P', name: 'Company principal', accountType: 'liability', normalBalance: 'credit' },
  { id: 'interest', code: 'LOCAL-I', name: 'Company interest', accountType: 'expense', normalBalance: 'debit' },
];
const show = () => render(<MovementBreakdownForm transaction={{ id: 'payment', amount: -100 }} accounts={accounts} companyId="company" onResolved={done} />);
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal('fetch', fetchMock); });

describe('Movement breakdown form', () => {
  it('asks at the movement level, leaves amounts empty and sends nothing without an answer', () => {
    show();
    expect(screen.getByText(/pending clarification/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Principal amount')).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'Confirm breakdown' })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps an invalid total pending and never submits it', async () => {
    const user = userEvent.setup(); show();
    await user.type(screen.getByLabelText('Principal amount'), '80');
    await user.type(screen.getByLabelText('Interest amount'), '19.99');
    await user.selectOptions(screen.getByLabelText('Principal account'), 'principal');
    await user.selectOptions(screen.getByLabelText('Interest account'), 'interest');
    expect(screen.getByRole('button', { name: 'Confirm breakdown' })).toBeDisabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows an explicit zero component without requiring an invented account', async () => {
    const user = userEvent.setup(); show();
    await user.type(screen.getByLabelText('Principal amount'), '100');
    await user.type(screen.getByLabelText('Interest amount'), '0');
    await user.selectOptions(screen.getByLabelText('Principal account'), 'principal');
    expect(screen.getByRole('button', { name: 'Confirm breakdown' })).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('submits only explicit amounts and company catalog choices; server rejection leaves the form pending', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'Account is inactive' }) });
    const user = userEvent.setup(); show();
    await user.type(screen.getByLabelText('Principal amount'), '80');
    await user.type(screen.getByLabelText('Interest amount'), '20');
    await user.selectOptions(screen.getByLabelText('Principal account'), 'principal');
    await user.selectOptions(screen.getByLabelText('Interest account'), 'interest');
    await user.click(screen.getByRole('button', { name: 'Confirm breakdown' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Account is inactive');
    expect(done).not.toHaveBeenCalled();
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      principal: { amount: '80', glAccountId: 'principal' },
      interest: { amount: '20', glAccountId: 'interest' },
    });
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ transaction: { glAccountId: 'principal' } }) });
    await user.click(screen.getByRole('button', { name: 'Confirm breakdown' }));
    await waitFor(() => expect(done).toHaveBeenCalledWith('principal'));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/transactions/payment/breakdown?companyId=company');
  });
});
