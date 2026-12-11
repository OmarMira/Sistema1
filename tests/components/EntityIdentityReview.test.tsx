// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EntityIdentityReview } from '@/components/learning/EntityIdentityReview';
const fetchMock = vi.fn();
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
beforeEach(() => { vi.resetAllMocks(); vi.stubGlobal('fetch', fetchMock); });
const props = { companyId: 'active company', observedName: 'Observed Alias', locale: 'en' };
describe('identity decisions without relationship or accounting effects', () => {
  it('keeps pending without any request', async () => {
    const user = userEvent.setup(), confirmed = vi.fn();
    render(<EntityIdentityReview {...props} onConfirmed={confirmed} />);
    await user.click(screen.getByRole('button', { name: 'Leave pending' }));
    expect(fetchMock).not.toHaveBeenCalled(); expect(confirmed).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Confirm identity only' })).not.toBeInTheDocument();
  });
  it('confirms new identity only after explicit click and sends no relationship/rule flags', async () => {
    const user = userEvent.setup(), confirmed = vi.fn();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: { id: 'new-1', canonicalName: 'Canonical Example', identityStatus: 'KNOWN' } }) });
    render(<EntityIdentityReview {...props} onConfirmed={confirmed} />);
    await user.click(screen.getByRole('button', { name: 'New entity' }));
    await user.clear(screen.getByLabelText('Canonical name')); await user.type(screen.getByLabelText('Canonical name'), 'Canonical Example');
    expect(fetchMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Confirm identity only' }));
    await waitFor(() => expect(confirmed).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/company-knowledge/confirm-identity?companyId=active%20company');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ canonicalName: 'Canonical Example', observedAlias: 'Observed Alias', entityType: 'person' });
  });
  it('paginates existing identities and submits selected stable ID without auto confirming', async () => {
    const user = userEvent.setup(), confirmed = vi.fn();
    fetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
      if (options?.method === 'POST') return { ok: true, json: async () => ({ data: { id: 'stable-2', canonicalName: 'Second Company', identityStatus: 'KNOWN' } }) };
      const page2 = url.includes('page=2');
      return { ok: true, json: async () => ({ data: page2 ? [{ id: 'stable-2', canonicalName: 'Second Company', type: 'COMPANY', source: 'company_knowledge' }] : [
        { id: 'stable-1', canonicalName: 'First Company', type: 'COMPANY', source: 'user' },
        { id: 'ai-only', canonicalName: 'AI Proposal', type: 'PERSON', source: 'ai' },
      ], pagination: { totalPages: 2 } }) };
    });
    render(<EntityIdentityReview {...props} onConfirmed={confirmed} />);
    await user.click(screen.getByRole('button', { name: 'Existing entity' }));
    await screen.findByRole('option', { name: 'First Company' });
    expect(screen.queryByRole('option', { name: 'AI Proposal' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('option', { name: 'Second Company' });
    await user.selectOptions(screen.getByLabelText('Confirmed identity'), 'stable-2');
    expect(confirmed).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Confirm identity only' }));
    await waitFor(() => expect(confirmed).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls.at(-1)![1].body)).toEqual({ canonicalName: 'Second Company', observedAlias: 'Observed Alias', entityType: 'company', targetEntityId: 'stable-2' });
    expect(fetchMock.mock.calls.every(([url]) => !String(url).includes('classify-entity'))).toBe(true);
  });
  it('keeps failed confirmation unresolved and displays a retryable error', async () => {
    const user = userEvent.setup(), confirmed = vi.fn();
    fetchMock.mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'Conflict' }) });
    render(<EntityIdentityReview {...props} onConfirmed={confirmed} />);
    await user.click(screen.getByRole('button', { name: 'New entity' }));
    await user.click(screen.getByRole('button', { name: 'Confirm identity only' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Identity was not confirmed');
    expect(confirmed).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Confirm identity only' })).toBeEnabled();
  });
});
