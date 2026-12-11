// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
vi.mock('@/components/learning/EntityIdentityReview', () => ({ EntityIdentityReview: (props: any) => <button onClick={() => props.onConfirmed({ id: 'identity-1', canonicalName: 'Example Person' })}>Confirm test identity</button> }));
import { CompanyLinkedPeople } from '@/components/learning/CompanyLinkedPeople';
const fetchMock = vi.fn();
beforeEach(() => {
  vi.resetAllMocks(); vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockImplementation(async (_url: string, options?: RequestInit) => options?.method === 'POST'
    ? { ok: true, json: async () => ({ pendingApprovalId: 'pending-1' }) }
    : { ok: true, json: async () => ({ data: [{ id: 'existing-1', canonicalName: 'Existing Owner', source: 'company_knowledge', relationship: 'owner', metadata: { companyLink: { ownershipPercent: 50 } } }], pagination: { totalPages: 1 } }) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
async function openAndIdentify(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByText('Partners and linked people (optional)'));
  await user.type(await screen.findByLabelText('Person or company name'), 'Bank Alias');
  await user.click(screen.getByRole('button', { name: 'Confirm test identity' }));
}
describe('optional linked people panel', () => {
  it('is skippable without requests or company creation when closed', () => {
    render(<CompanyLinkedPeople companyId="company-1" locale="en" />);
    expect(screen.getByText('Partners and linked people (optional)')).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('displays confirmed owners and creates only an explicit pending relationship proposal', async () => {
    const user = userEvent.setup();
    render(<CompanyLinkedPeople companyId="company-1" locale="en" />);
    await openAndIdentify(user);
    expect(await screen.findByText(/Existing Owner.*50%/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Ownership % (optional)'), '25');
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Propose relationship' }));
    expect(await screen.findByRole('status')).toHaveTextContent('another administrator');
    const calls = fetchMock.mock.calls.filter(([, options]) => options?.method === 'POST');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toBe('/api/company-knowledge/identity-1/propose-update?companyId=company-1');
    expect(JSON.parse(calls[0][1].body)).toEqual({ updates: { relationship: 'owner', companyLink: { ownershipPercent: 25 } } });
    expect(fetchMock.mock.calls.some(([url]) => /confirm-update|\/users|classify-entity|apply|rules/.test(String(url)))).toBe(false);
    expect(screen.queryByText(/Example Person.*25%/)).not.toBeInTheDocument();
  });
  it('keeps invalid participation unsaved and does not issue a proposal', async () => {
    const user = userEvent.setup(); render(<CompanyLinkedPeople companyId="company-1" locale="en" />);
    await openAndIdentify(user);
    await user.type(screen.getByLabelText('Ownership % (optional)'), '101');
    await user.click(screen.getByRole('button', { name: 'Propose relationship' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Review ownership');
    expect(fetchMock.mock.calls.filter(([, options]) => options?.method === 'POST')).toHaveLength(0);
  });
  it('reports proposal failure without losing the confirmed identity or pretending activation', async () => {
    const user = userEvent.setup(); render(<CompanyLinkedPeople companyId="company-1" locale="en" />);
    await openAndIdentify(user);
    fetchMock.mockResolvedValueOnce({ ok: false, status: 403, json: async () => ({ error: 'Denied' }) });
    await user.click(screen.getByRole('button', { name: 'Propose relationship' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not propose');
    expect(screen.getByText('Example Person')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Propose relationship' })).toBeEnabled());
  });
});
