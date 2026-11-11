// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { FinancialDashboardPage } from '@/components/spa/FinancialDashboardPage';
import { useLanguageStore } from '@/store/language-store';

const state = vi.hoisted(() => ({ activeCompany: { id: 'company', legalName: 'Example LLC' }, setCurrentView: vi.fn() }));
vi.mock('@/store/auth-store', () => ({ useAuthStore: (select: (s: typeof state) => unknown) => select(state) }));
const data = {
  account: { id: 'bank', accountName: 'Example Bank', bankName: 'Example Bank', currency: 'USD' },
  accounts: [{ id: 'bank', accountName: 'Example Bank', bankName: 'Example Bank', currency: 'USD' }],
  years: [2025], year: 2025,
  statements: [{ id: 's1', startDate: '2025-01-01', endDate: '2025-01-31', openingBalance: 100, closingBalance: 115 }],
  transactions: [
    { id: 'one', statementId: 's1', fecha: '2025-01-02', descripcion: 'Deposit', monto: 25, tipo: 'credito', cuenta_contable: '', categoria: '', glAccountName: null, conciliado: false, ignored: false },
    { id: 'two', statementId: 's1', fecha: '2025-01-03', descripcion: 'Payment', monto: 10, tipo: 'debito', cuenta_contable: '', categoria: '', glAccountName: null, conciliado: true, ignored: false },
  ], total: 2, hasMore: false, nextCursor: null,
};
beforeEach(() => {
  useLanguageStore.getState().setLanguage('es');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => data })));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('separates overview, movements, charts and monthly information without hiding statement scope', async () => {
  render(<FinancialDashboardPage />);
  await screen.findByRole('region', { name: 'Actividad bancaria del período' });
  for (const name of ['Resumen', 'Movimientos', 'Gráficos', 'Resumen mensual']) expect(screen.getByRole('tab', { name })).toBeTruthy();
  const overview = screen.getByRole('tab', { name: 'Resumen' });
  expect(overview.getAttribute('aria-selected')).toBe('true');
  expect(overview.getAttribute('style')).toContain('background-color: var(--app-primary)');
  expect(overview.getAttribute('style')).toContain('color: var(--app-primary-foreground)');
  expect(screen.getByRole('tab', { name: 'Gráficos' }).getAttribute('style')).toBeNull();
  expect(screen.getByRole('tablist').className).toContain('overflow-x-auto');
  expect(screen.getByText('$100.00')).toBeTruthy();
  expect(screen.getByText('$115.00')).toBeTruthy();
  expect(screen.queryByRole('table', { name: 'Resumen mensual de movimientos' })).toBeNull();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Movimientos' }), { button: 0, ctrlKey: false });
  expect(overview.style.backgroundColor).toBe('');
  expect(screen.getByRole('tab', { name: 'Movimientos' }).getAttribute('style')).toContain('background-color: var(--app-primary)');
  expect(screen.getByText('Deposit')).toBeTruthy();
  expect(screen.getByText('Payment')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Exportar movimientos CSV/ })).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Resumen mensual' }), { button: 0, ctrlKey: false });
  expect(screen.getByRole('table', { name: 'Resumen mensual de movimientos' })).toBeTruthy();
  expect(screen.getByRole('button', { name: /Exportar resumen mensual CSV/ })).toBeTruthy();
});

it('filters pending movements without changing the bank statement balance', async () => {
  render(<FinancialDashboardPage />);
  await screen.findByRole('region', { name: 'Actividad bancaria del período' });
  fireEvent.click(screen.getByRole('button', { name: 'Ver pendientes de conciliación' }));
  expect(screen.getByText(/1 de 2 movimientos incluidos/)).toBeTruthy();
  expect(screen.getByText('Filtros de movimientos activos')).toBeTruthy();
  expect(screen.getByText('Deposit')).toBeTruthy();
  expect(screen.queryByText('Payment')).toBeNull();
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Resumen' }), { button: 0, ctrlKey: false });
  expect(screen.getByRole('region', { name: 'Saldos de los extractos' }).textContent).toContain('$115.00');
  expect(screen.getByRole('region', { name: 'Actividad bancaria del período' }).textContent).toContain('$25.00');
});

it('opens only unclassified movements from the overview shortcut', async () => {
  const classified = { ...data, transactions: [data.transactions[0], { ...data.transactions[1], glAccountName: 'Other category' }] };
  vi.mocked(fetch).mockResolvedValueOnce({ ok: true, json: async () => classified } as Response);
  render(<FinancialDashboardPage />);
  await screen.findByRole('region', { name: 'Actividad bancaria del período' });
  fireEvent.click(screen.getByRole('button', { name: 'Ver sin clasificar' }));
  expect(screen.getByText(/1 de 2 movimientos incluidos/)).toBeTruthy();
  expect(screen.getByText('Deposit')).toBeTruthy();
  expect(screen.queryByText('Payment')).toBeNull();
});

it('offers the two main charts first and retains the other analyses behind a selector', async () => {
  render(<FinancialDashboardPage />);
  await screen.findByRole('region', { name: 'Actividad bancaria del período' });
  fireEvent.mouseDown(screen.getByRole('tab', { name: 'Gráficos' }), { button: 0, ctrlKey: false });
  const charts = screen.getByRole('region', { name: 'Gráficos de la actividad bancaria' });
  expect(within(charts).getByRole('figure', { name: 'Entradas y salidas por mes' })).toBeTruthy();
  expect(within(charts).getByRole('figure', { name: 'Saldo de los extractos por mes' })).toBeTruthy();
  expect(within(charts).queryByRole('figure', { name: 'Salidas por clasificación' })).toBeNull();
  for (const name of ['Vista principal', 'Clasificaciones', 'Diferencia mensual', 'Evolución de clasificaciones', 'Saldo promedio', 'Conciliación']) {
    expect(within(charts).getByRole('button', { name })).toBeTruthy();
  }
  const categories = within(charts).getByRole('button', { name: 'Clasificaciones' });
  fireEvent.click(categories);
  expect(categories.getAttribute('aria-pressed')).toBe('true');
  expect(within(charts).getByRole('figure', { name: 'Salidas por clasificación' })).toBeTruthy();
});
