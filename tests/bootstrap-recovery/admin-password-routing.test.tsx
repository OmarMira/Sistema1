// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import Home from '@/app/page';
import { useAuthStore } from '@/store/auth-store';
import { useLanguageStore } from '@/store/language-store';

vi.mock('@/components/spa/LandingPage', () => ({ LandingPage: () => <div>Landing screen</div> }));
vi.mock('@/components/spa/RegisterPage', () => ({ RegisterPage: () => null }));
vi.mock('@/components/spa/SelectCompanyPage', () => ({ SelectCompanyPage: () => null }));
vi.mock('@/components/spa/AppShell', () => ({ AppShell: () => null }));
vi.mock('@/components/onboarding/OnboardingWizard', () => ({ OnboardingWizard: () => null }));
vi.mock('@/components/spa/BootstrapPage', () => ({ BootstrapPage: () => null }));
vi.mock('@/components/spa/admin/SuperAdminDashboardPage', async () => ({ default: (await import('@/components/spa/admin/AdminUsersPage')).default }));
vi.mock('@/components/ui/address-autocomplete', () => ({ AddressAutocomplete: () => null }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const user = { id: 'self', email: 'self@example.test', firstName: 'Example', lastName: 'Admin', role: 'super_admin', isActive: true, createdAt: '2025-01-01Z' };
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
let finish!: (value: ReturnType<typeof reply>) => void;
beforeEach(() => {
  useLanguageStore.getState().setLanguage('es');
  useAuthStore.setState({ user: user as never, isAuthenticated: true, activeCompany: null, currentView: 'admin-users', hydrate: async () => {} });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/admin/users' && !init?.method) return reply(200, { users: [user] });
    if (init?.method === 'PATCH') return await new Promise<ReturnType<typeof reply>>((resolve) => { finish = resolve; });
    if (url === '/api/bootstrap/check') return reply(200, { empty: false, hasUsers: true });
    throw new Error('Unexpected synthetic request');
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); useAuthStore.getState().logout(); });
it('keeps the real auth store while pending, then clears it and renders the login route', async () => {
  render(<Home />);
  fireEvent.click(await screen.findByTitle('Editar'));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(dialog.querySelector('#admin-user-password')!, { target: { value: 'ExamplePass123!' } });
  fireEvent.focus(dialog.querySelector('#admin-user-confirm-password')!);
  expect(screen.getByText('Si guardás la nueva contraseña, se cerrará tu sesión y deberás volver a ingresar.')).toBeTruthy();
  fireEvent.change(dialog.querySelector('#admin-user-confirm-password')!, { target: { value: 'ExamplePass123!' } });
  fireEvent.submit(dialog.querySelector('form')!);
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  expect(useAuthStore.getState().isAuthenticated).toBe(true);
  expect(useAuthStore.getState().currentView).toBe('admin-users');
  finish(reply(200, {}));
  await screen.findByText('Tu contraseña se cambió correctamente. Por seguridad, se cerró tu sesión. Volvé a ingresar con tu correo electrónico y tu nueva contraseña.');
  expect(useAuthStore.getState().isAuthenticated).toBe(false);
  expect(useAuthStore.getState().user).toBeNull();
  expect(useAuthStore.getState().currentView).toBe('login');
});
