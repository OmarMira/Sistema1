// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ context: vi.fn() }));
vi.mock('@/lib/ssr-context', () => ({ requireSsrCompanyContext: mocks.context }));
vi.mock('@/store/language-store', () => ({ useLanguageStore: (select: any) => select({ language: 'es' }) }));
vi.mock('@/app/company-knowledge/_components/classification-conflicts-client', () => ({
  ClassificationConflictsClient: () => <div>No pending conflicts</div>,
}));
vi.mock('@/app/company-knowledge/_components/structural-candidates-client', () => ({
  StructuralCandidatesClient: () => <div>No pending patterns</div>,
}));
import ConflictsPage from '@/app/company-knowledge/conflicts/page';
import PatternsPage from '@/app/company-knowledge/structural-candidates/page';

afterEach(() => { cleanup(); vi.clearAllMocks(); });
for (const [name, Page] of [['conflicts', ConflictsPage], ['patterns', PatternsPage]] as const) {
  it.each(['allowed', 'missing-company', 'forbidden', 'unauthenticated'])(
    name + ' offers a deterministic way back when %s', async state => {
      mocks.context.mockResolvedValue(state === 'allowed'
        ? { ok: true, userId: 'synthetic-user', companyId: 'synthetic-company' }
        : { ok: false, reason: state });
      render(await Page({ searchParams: Promise.resolve({ companyId: 'synthetic-company' }) }));
      expect(screen.getByRole('link', { name: 'Volver al Motor de Conocimiento' })).toHaveAttribute('href', '/#settings/knowledge-engine');
      expect(mocks.context).toHaveBeenCalledExactlyOnceWith('synthetic-company');
      if (state !== 'allowed') {
        expect(screen.queryByText(/No pending/)).not.toBeInTheDocument();
      } else {
        expect(screen.getByText(/No pending/)).toBeInTheDocument();
      }
    },
  );
}
