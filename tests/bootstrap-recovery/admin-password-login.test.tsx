// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AdminUsersPage from '@/components/spa/admin/AdminUsersPage';
import { useLanguageStore } from '@/store/language-store';

const state = vi.hoisted(() => ({ user: { id: 'current-admin' }, logout: vi.fn(), setCurrentView: vi.fn(), toast: vi.fn(), success: vi.fn() }));
vi.mock('@/store/auth-store', () => ({ useAuthStore: { getState: () => state, setState: vi.fn() } }));
vi.mock('@/components/ui/address-autocomplete', () => ({ AddressAutocomplete: () => null }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('sonner', () => ({ toast: { error: state.toast, success: state.success } }));
const fetchMock = vi.fn();
const users = [
  { id: 'current-admin', email: 'self@example.test', firstName: 'Current', lastName: 'Admin', role: 'super_admin', isActive: true, createdAt: '2025-01-01Z' },
  { id: 'other-user', email: 'other@example.test', firstName: 'Other', lastName: 'User', role: 'user', isActive: true, createdAt: '2025-01-01Z' },
];
const reply = (status: number, body: unknown) => ({ ok: status < 400, status, json: async () => body });
beforeEach(() => {
  vi.clearAllMocks();
  useLanguageStore.getState().setLanguage('es');
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'PATCH' ? reply(200, {}) : reply(200, { users }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function edit(index: number, password: string) {
  render(<AdminUsersPage />);
  const buttons = await screen.findAllByTitle('Editar');
  fireEvent.click(buttons[index]);
  const dialog = await screen.findByRole('dialog');
  if (password) {
    fireEvent.change(within(dialog).getByLabelText('Contraseña'), { target: { value: password } });
    fireEvent.change(within(dialog).getByLabelText('Confirmar contraseña'), { target: { value: password } });
  }
  fireEvent.submit(dialog.querySelector('form')!);
  return dialog;
}

describe('password confirmation and visibility', () => {
  it('rejects mismatched passwords without submitting', async () => {
    render(<AdminUsersPage />);
    fireEvent.click((await screen.findAllByTitle('Editar'))[0]);
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Contraseña'), { target: { value: 'ExamplePass123!' } });
    fireEvent.change(within(dialog).getByLabelText('Confirmar contraseña'), { target: { value: 'DifferentPass123!' } });
    fireEvent.submit(dialog.querySelector('form')!);
    expect(await within(dialog).findByText('Las contraseñas no coinciden.')).toBeTruthy();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0);
    expect(state.logout).not.toHaveBeenCalled();
  });
  it('toggles visibility of both password fields', async () => {
    render(<AdminUsersPage />);
    fireEvent.click((await screen.findAllByTitle('Editar'))[0]);
    const dialog = await screen.findByRole('dialog');
    const password = within(dialog).getByLabelText('Contraseña');
    const confirmation = within(dialog).getByLabelText('Confirmar contraseña');
    expect(password.getAttribute('type')).toBe('password');
    expect(confirmation.getAttribute('type')).toBe('password');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mostrar contraseña' }));
    expect(password.getAttribute('type')).toBe('text');
    expect(confirmation.getAttribute('type')).toBe('password');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mostrar confirmación de contraseña' }));
    expect(confirmation.getAttribute('type')).toBe('text');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ocultar contraseña' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ocultar confirmación de contraseña' }));
    expect(password.getAttribute('type')).toBe('password');
    expect(confirmation.getAttribute('type')).toBe('password');
  });
});

describe('password change for the signed-in account', () => {
  it('clears the session and opens login after changing its own password', async () => {
    await edit(0, 'ExamplePass123!');
    await waitFor(() => expect(state.logout).toHaveBeenCalledOnce());
    expect(state.setCurrentView).toHaveBeenCalledWith('login');
    expect(state.success).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1);
    expect(fetchMock.mock.calls.filter(([url]) => url === '/api/admin/users')).toHaveLength(1);
  });
  it('keeps the administrator signed in when changing another user password', async () => {
    await edit(1, 'ExamplePass123!');
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/admin/users')).toHaveLength(2));
    expect(state.logout).not.toHaveBeenCalled();
    expect(state.setCurrentView).not.toHaveBeenCalled();
  });
  it('keeps the session when editing the current user without a password change', async () => {
    await edit(0, '');
    await waitFor(() => expect(fetchMock.mock.calls.filter(([url]) => url === '/api/admin/users')).toHaveLength(2));
    expect(state.logout).not.toHaveBeenCalled();
    expect(state.setCurrentView).not.toHaveBeenCalled();
  });
  it('keeps the session when the password update is rejected', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => init?.method === 'PATCH' ? reply(400, { error: 'Invalid password' }) : reply(200, { users }));
    await edit(0, 'bad');
    await waitFor(() => expect(state.toast).toHaveBeenCalled());
    expect(state.success).not.toHaveBeenCalled();
    expect(state.logout).not.toHaveBeenCalled();
    expect(state.setCurrentView).not.toHaveBeenCalled();
  });
});
