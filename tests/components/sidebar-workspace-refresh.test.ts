// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/store/auth-store';

const company = { id: 'test-company', name: 'Example Company' };

afterEach(() => {
  useAuthStore.getState().logout();
  localStorage.clear();
  vi.unstubAllGlobals();
});

it.each(['settings', 'dashboard'] as const)('keeps the selected workspace destination on refresh: %s', async (currentView) => {
  useAuthStore.setState({ activeCompany: company as never, currentView });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ user: { id: 'test-user' }, companies: [{ ...company, name: 'Refreshed Company' }] })));
  await useAuthStore.getState().hydrate();
  expect(useAuthStore.getState().currentView).toBe(currentView);
  expect(useAuthStore.getState().activeCompany?.name).toBe('Refreshed Company');
});

it('drops the company if access was revoked on refresh', async () => {
  useAuthStore.setState({ activeCompany: company as never, currentView: 'settings' });
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ user: { id: 'test-user' }, companies: [] })));
  await useAuthStore.getState().hydrate();
  expect(useAuthStore.getState().activeCompany).toBeNull();
  expect(useAuthStore.getState().currentView).toBe('select-company');
});
