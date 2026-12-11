// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot } from 'react-dom/client';
import { useLanguageStore } from '@/store/language-store';
import { ResetPasswordPage } from '@/components/spa/ResetPasswordPage';

afterEach(() => { cleanup(); useLanguageStore.getState().setLanguage('es'); });

describe('password recovery localization and cancellation', () => {
  it('hydrates without mismatches when the saved browser language differs from the server', async () => {
    useLanguageStore.getState().setLanguage('es');
    const html = renderToString(<ResetPasswordPage />);
    useLanguageStore.getState().setLanguage('en');
    const container = document.createElement('div');
    document.body.appendChild(container);
    container.innerHTML = html;
    const errors: unknown[] = [];
    let root: ReturnType<typeof hydrateRoot>;
    await act(async () => { root = hydrateRoot(container, <ResetPasswordPage />, { onRecoverableError: (error) => errors.push(error) }); });
    expect(errors).toEqual([]);
    expect(container.textContent).toContain('Reset password');
    await act(async () => root!.unmount());
    container.remove();
  });

  it('shows Spanish text and allows leaving without submitting', () => {
    useLanguageStore.getState().setLanguage('es');
    render(<ResetPasswordPage />);
    expect(screen.getByText('Restablecer contraseña')).toBeInTheDocument();
    expect(screen.getByLabelText('Código de recuperación')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Cancelar' })).toHaveAttribute('href', '/');
  });

  it('preserves English translation and a cancel action', () => {
    useLanguageStore.getState().setLanguage('en');
    render(<ResetPasswordPage />);
    expect(screen.getByText('Reset password')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Cancel' })).toHaveAttribute('href', '/');
  });
});
