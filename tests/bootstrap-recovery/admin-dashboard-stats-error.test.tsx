// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import SuperAdminDashboardPage from '@/components/spa/admin/SuperAdminDashboardPage';
import { useAuthStore } from '@/store/auth-store';
import { useLanguageStore } from '@/store/language-store';

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('@/components/spa/admin/AdminUsersPage', () => ({ default: () => null }));
vi.mock('@/components/spa/admin/AdminCompaniesPage', () => ({ default: () => null }));
vi.mock('@/components/spa/admin/AdminAuditLogsPage', () => ({ default: () => null }));
vi.mock('@/components/spa/admin/AdminReadinessDashboardPage', () => ({ default: () => null }));
vi.mock('@/components/spa/admin/AdminCompanyDetailPage', () => ({ default: () => null }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useAuthStore.getState().logout(); });
it('shows a load error instead of zero company and user counts when stats return 401', async () => {
  useLanguageStore.getState().setLanguage('es');
  useAuthStore.setState({ isAuthenticated: true, currentView: 'admin-dashboard', user: { id: 'owner', firstName: 'Admin' } as never });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 401 })));
  render(<SuperAdminDashboardPage />);
  expect((await screen.findByRole('alert')).textContent).toContain('No se pudieron cargar los datos del panel');
  expect(screen.queryByText('Total de Empresas')).toBeNull();
});
it('continues to show the returned counts when the statistics request succeeds', async () => {
  useLanguageStore.getState().setLanguage('es');
  useAuthStore.setState({ isAuthenticated: true, currentView: 'admin-dashboard', user: { id: 'owner', firstName: 'Admin' } as never });
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ companiesCount: 12, usersCount: 23, logsCount: 34 }) })));
  render(<SuperAdminDashboardPage />);
  expect(await screen.findByText('12')).toBeTruthy();
  expect(screen.getByText('23')).toBeTruthy();
  expect(screen.getByText('34')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});
