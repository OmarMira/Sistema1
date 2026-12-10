// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ hydrate: vi.fn() }));
vi.mock('@/store/auth-store', async () => {
  const { create } = await import('zustand');
  const useAuthStore = create<any>((set) => ({
    isAuthenticated: false, activeCompany: null, currentView: 'landing',
    settingsActiveTab: 'user-profile', hydrate: mocks.hydrate,
    setCurrentView: (currentView: string) => set({ currentView }),
    setSettingsActiveTab: (settingsActiveTab: string) => set({ settingsActiveTab }),
  }));
  return { useAuthStore };
});
vi.mock('@/components/spa/LandingPage', () => ({ LandingPage: () => <div>Landing</div> }));
vi.mock('@/components/spa/LoginPage', () => ({ LoginPage: () => <div>Login</div> }));
vi.mock('@/components/spa/RegisterPage', () => ({ RegisterPage: () => <div>Register</div> }));
vi.mock('@/components/spa/SelectCompanyPage', () => ({ SelectCompanyPage: () => <div>Select company</div> }));
vi.mock('@/components/spa/admin/SuperAdminDashboardPage', () => ({ default: () => <div>Admin</div> }));
vi.mock('@/components/onboarding/OnboardingWizard', () => ({ OnboardingWizard: () => <div>Onboarding</div> }));
vi.mock('@/components/spa/BootstrapPage', () => ({ BootstrapPage: () => <div>Bootstrap</div> }));
vi.mock('@/components/spa/AppShell', async () => {
  const { useAuthStore } = await import('@/store/auth-store');
  return { AppShell: () => {
    const state = useAuthStore();
    return <div data-testid="shell">{state.currentView}/{state.settingsActiveTab}</div>;
  } };
});
import Home from '@/app/page';
import { useAuthStore } from '@/store/auth-store';

let finishHydration: () => void;
beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ isAuthenticated: false, activeCompany: null, currentView: 'landing', settingsActiveTab: 'user-profile' });
  mocks.hydrate.mockImplementation(() => new Promise<void>(resolve => { finishHydration = resolve; }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ empty: false, hasUsers: true }) })));
  window.history.replaceState(null, '', '/');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

async function completeHydration(authenticated = true, company: any = { id: 'synthetic-company', isOnboardingComplete: true }) {
  await act(async () => {
    useAuthStore.setState({ isAuthenticated: authenticated, activeCompany: company,
      currentView: authenticated ? company ? 'dashboard' : 'select-company' : 'landing' });
    finishHydration();
  });
}
it('returns to Settings / Knowledge Engine AFTER hydration instead of the dashboard', async () => {
  window.history.replaceState(null, '', '/#settings/knowledge-engine');
  render(<Home />);
  expect(screen.queryByTestId('shell')).not.toBeInTheDocument();
  await completeHydration();
  expect(await screen.findByTestId('shell')).toHaveTextContent('settings/knowledge-engine');
  expect(useAuthStore.getState().activeCompany?.id).toBe('synthetic-company');
});
it('keeps the return destination when StrictMode hydrates the session twice', async () => {
  const completions: Array<() => void> = [];
  mocks.hydrate.mockImplementation(() => new Promise<void>(resolve => { completions.push(resolve); }));
  window.history.replaceState(null, '', '/#settings/knowledge-engine');
  render(<React.StrictMode><Home /></React.StrictMode>);
  expect(completions).toHaveLength(2);
  for (const complete of completions) {
    await act(async () => {
      useAuthStore.setState({
        isAuthenticated: true,
        activeCompany: { id: 'synthetic-company', isOnboardingComplete: true },
        currentView: 'dashboard',
      });
      complete();
    });
    expect(await screen.findByTestId('shell')).toHaveTextContent('settings/knowledge-engine');
  }
});
it('keeps an ordinary visit on the dashboard', async () => {
  render(<Home />);
  await completeHydration();
  expect(await screen.findByTestId('shell')).toHaveTextContent('dashboard/user-profile');
});
it.each(['signed-out', 'no-company', 'onboarding'])('does not bypass %s through the return URL', async kind => {
  window.history.replaceState(null, '', '/#settings/knowledge-engine');
  render(<Home />);
  await completeHydration(kind !== 'signed-out', kind === 'no-company' ? null
    : { id: 'synthetic-company', isOnboardingComplete: kind !== 'onboarding' });
  expect(await screen.findByText(kind === 'signed-out' ? 'Landing' : kind === 'no-company' ? 'Select company' : 'Onboarding')).toBeInTheDocument();
  expect(screen.queryByTestId('shell')).not.toBeInTheDocument();
});
