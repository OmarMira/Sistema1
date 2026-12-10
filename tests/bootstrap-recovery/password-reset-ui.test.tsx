// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/store/language-store', () => ({
  useLanguageStore: (selector: (state: { t: (key: string) => string }) => unknown) =>
    selector({ t: (key) => key }),
}));

import { ResetPasswordPage } from '@/components/spa/ResetPasswordPage';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

describe('password reset using an emailed code', () => {
  it('validates the entered code, permits password change and offers login without creating a session', async () => {
    const fetchMock = vi.fn(async (url: string) => ({
      ok: true,
      json: async () => url.includes('/validate') ? { valid: true } : { message: 'updated' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ResetPasswordPage />);
    fireEvent.change(screen.getByLabelText('auth.resetCode'), { target: { value: 'a'.repeat(64) } });
    fireEvent.click(screen.getByRole('button', { name: 'auth.resetValidate' }));
    await screen.findByLabelText('auth.resetNewPassword');
    fireEvent.change(screen.getByLabelText('auth.resetNewPassword'), { target: { value: 'SecurePassword1' } });
    fireEvent.click(screen.getByRole('button', { name: 'auth.resetSubmit' }));
    await waitFor(() => expect(screen.getByText('updated')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'auth.resetBackToLogin' })).toHaveAttribute('href', '/');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/auth/reset-password/validate');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ token: 'a'.repeat(64) }) });
    expect(fetchMock.mock.calls[1][0]).toBe('/api/auth/reset-password');
  });
});
