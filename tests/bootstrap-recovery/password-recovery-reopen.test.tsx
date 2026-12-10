// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@/store/language-store', () => ({ useLanguageStore: (s: (x: unknown) => unknown) => s({ t: (k: string) => k }) }));
vi.mock('@/store/auth-store', () => ({ useAuthStore: () => ({ login: vi.fn(), setCurrentView: vi.fn() }) }));
vi.mock('@/components/spa/ThemeToggle', () => ({ ThemeToggle: () => null }));
vi.mock('@/components/spa/LanguageSelector', () => ({ LanguageSelector: () => null }));
import { LoginPage } from '@/components/spa/LoginPage';

afterEach(cleanup);

it('opens recovery again after returning to a fresh login page', () => {
  const first = render(<LoginPage />);
  fireEvent.click(screen.getByRole('button', { name: 'auth.forgotPassword' }));
  expect(screen.getByText('auth.forgotTitle')).toBeInTheDocument();
  first.unmount();
  render(<LoginPage />);
  fireEvent.click(screen.getByRole('button', { name: 'auth.forgotPassword' }));
  expect(screen.getByText('auth.forgotTitle')).toBeInTheDocument();
});
