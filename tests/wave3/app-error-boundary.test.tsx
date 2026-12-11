// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

/**
 * S23g — app-level error boundaries.
 *
 * The route boundary renders before the language store rehydrates, so it reads
 * the persisted `accountexpress-language` key from `localStorage` on mount and
 * renders exactly ONE language (default `es`), never bilingual copy. It must go
 * through no translation keys either (a raw key reaching the user is exactly
 * what S23g forbids), and its reset handler must work.
 */

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import AppError from '@/app/error';
import GlobalError from '@/app/global-error';
import { logger } from '@/lib/logger';

afterEach(() => cleanup());

describe('S23g — src/app/error.tsx', () => {
  const LANGUAGE_KEY = 'accountexpress-language';

  beforeEach(() => {
    window.localStorage.clear();
  });

  it('renders human copy (no raw i18n keys) in the default language and resets on demand', () => {
    const reset = vi.fn();
    const error = Object.assign(new Error('boom'), { digest: 'abc123' });

    render(<AppError error={error} reset={reset} />);

    expect(screen.getByText('Algo salió mal')).toBeInTheDocument();
    expect(screen.getByText(/Esta pantalla no se pudo mostrar/)).toBeInTheDocument();
    // One language only: the English copy never renders alongside the Spanish one.
    expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument();
    // No dotted translation key leaked into the DOM.
    expect(document.body.textContent).not.toMatch(/\b[a-z][a-zA-Z]*(\.[a-zA-Z]+){2,}\b/);

    fireEvent.click(screen.getByRole('button', { name: 'Reintentar' }));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('honours the persisted language after mount instead of showing both', async () => {
    window.localStorage.setItem(LANGUAGE_KEY, JSON.stringify({ state: { language: 'en' } }));
    const reset = vi.fn();

    render(<AppError error={new Error('boom')} reset={reset} />);

    expect(await screen.findByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByText(/This screen could not be displayed/)).toBeInTheDocument();
    expect(screen.queryByText('Algo salió mal')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\b[a-z][a-zA-Z]*(\.[a-zA-Z]+){2,}\b/);

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('falls back to the app default language for an unusable persisted value', () => {
    window.localStorage.setItem(LANGUAGE_KEY, 'not-json');

    render(<AppError error={new Error('boom')} reset={vi.fn()} />);

    expect(screen.getByText('Algo salió mal')).toBeInTheDocument();
    expect(screen.queryByText('Something went wrong')).not.toBeInTheDocument();
  });

  it('logs the captured error with its digest', () => {
    render(<AppError error={Object.assign(new Error('boom'), { digest: 'digest-1' })} reset={vi.fn()} />);

    expect(logger.error).toHaveBeenCalledWith(
      'Route error boundary caught an error:',
      expect.objectContaining({ digest: 'digest-1' }),
    );
  });
});

describe('S23g — src/app/global-error.tsx', () => {
  it('renders a full document with a working reset handler', () => {
    const reset = vi.fn();

    render(<GlobalError error={new Error('root boom')} reset={reset} />);

    expect(screen.getByText(/Ocurrió un error inesperado/)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\b[a-z][a-zA-Z]*(\.[a-zA-Z]+){2,}\b/);

    fireEvent.click(screen.getByRole('button', { name: /Reintentar/ }));
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
