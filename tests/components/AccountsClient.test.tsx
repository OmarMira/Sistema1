// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AccountsClient } from '@/components/spa/AccountsClient';

afterEach(() => cleanup());

const tFn = (key: string) => key;
const mockLangState = { t: tFn, language: 'en' };
vi.mock('@/store/language-store', () => ({
  useLanguageStore: (selector: (s: any) => any) => selector(mockLangState),
}));

const mockAuthState = {
  user: { id: 'test-user', name: 'Test User' },
  activeCompany: { id: 'test-company', legalName: 'Test Co' },
  activeCompanyId: 'test-company',
};
vi.mock('@/store/auth-store', () => ({
  useAuthStore: (selector: (s: any) => any) => selector(mockAuthState),
}));

vi.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...props }: React.PropsWithChildren<Record<string, unknown>>) => {
      const safe: Record<string, unknown> = {};
      for (const key of Object.keys(props)) {
        if (['variants', 'initial', 'animate', 'exit', 'transition', 'custom', 'layout'].includes(key)) continue;
        safe[key] = props[key];
      }
      return <div {...safe}>{children}</div>;
    },
  },
  AnimatePresence: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));

vi.mock('next/dynamic', () => ({
  default: function mockDynamic() {
    return function MockComponent(props: { formData?: {code: string; parentId: string; accountType: string; normalBalance: string}; editingAccount?: { id: string }; target?: { id: string }; onOpenChange: (open: boolean) => void }) {
      return <div role="dialog">
        <div data-testid="account-dialog-state">{JSON.stringify({ form: props.formData, edit: props.editingAccount?.id, remove: props.target?.id })}</div>
        <button onClick={() => props.onOpenChange(false)}>Close mock</button>
      </div>;
    };
  },
}));

vi.mock('@/components/spa/accounts/BalanceBadge', () => ({
  BalanceBadge: () => null,
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), info: vi.fn() },
}));

const mockFetch = vi.fn();

function setupFetchStub() { vi.stubGlobal('fetch', mockFetch); }

const mockAccounts = [
  {
    id: 'a1',
    code: '1010',
    name: 'Cash',
    accountType: 'asset',
    normalBalance: 'debit',
    isActive: true,
    balance: 5000,
    parentId: null,
    isSystem: false,
    _count: { children: 2 },
  },
  {
    id: 'a2',
    code: '1011',
    name: 'Checking',
    accountType: 'asset',
    normalBalance: 'debit',
    isActive: true,
    balance: 3000,
    parentId: 'a1',
    isSystem: false,
    _count: { children: 0 },
  },
  {
    id: 'a3',
    code: '2010',
    name: 'Accounts Payable',
    accountType: 'liability',
    normalBalance: 'credit',
    isActive: true,
    balance: -1200,
    parentId: null,
    isSystem: false,
    _count: { children: 0 },
  },
];

function setupFetchSuccess(accounts = mockAccounts) {
  mockFetch.mockImplementation((url: string) => {
    if (url.includes('/api/accounts')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ accounts }) });
    }
    return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
  });
}

describe('AccountsClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupFetchStub();
  });

  it('renders chart of accounts title', async () => {
    setupFetchSuccess();
    render(<AccountsClient />);

    await waitFor(() => {
      expect(screen.getByText('accounts.title')).toBeInTheDocument();
    });
  });

  it('renders accounts grouped by type sections', async () => {
    setupFetchSuccess();
    render(<AccountsClient />);

    await waitFor(() => {
      expect(screen.getByText('Cash')).toBeInTheDocument();
      expect(screen.getByText('Accounts Payable')).toBeInTheDocument();
    });
  });

  it('search filtering updates the fetch', async () => {
    setupFetchSuccess();
    const user = userEvent.setup();
    render(<AccountsClient />);

    await waitFor(() => {
      expect(screen.getByText('Cash')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText('accounts.searchAccounts');
    await user.clear(searchInput);
    await user.type(searchInput, 'payable');

    await waitFor(() => {
      const calls = mockFetch.mock.calls.map((c: any) => c[0]);
      expect(calls.some((url: string) => url.includes('search=payable'))).toBe(true);
    });
  });

  it('new account button is rendered', async () => {
    setupFetchSuccess();
    render(<AccountsClient />);

    await waitFor(() => {
      expect(screen.getByText('accounts.newAccount')).toBeInTheDocument();
    });
  });

  it('shows skeleton while loading', () => {
    mockFetch.mockImplementation(() => new Promise(() => {}));
    render(<AccountsClient />);

    const skeletons = document.querySelectorAll('[data-slot="skeleton"]');
    expect(skeletons.length).toBeGreaterThan(0);
  });
});

it('highlights a nested account and opens create, edit and delete without writing', async () => {
  mockFetch.mockClear();
  setupFetchStub();
  setupFetchSuccess();
  const user = userEvent.setup();
  render(<AccountsClient />);
  await screen.findByText('Cash');
  await user.click(screen.getByRole('button', { name: 'accounts.expandedView' }));
  const name = await screen.findByText('Checking');
  await user.click(name);
  const row = name.closest('[data-selected]')!;
  expect(row).toHaveAttribute('data-selected', 'true');
  expect(row).toHaveFocus();
  const form = () => JSON.parse(screen.getByTestId('account-dialog-state').textContent!);
  const close = () => user.click(screen.getByRole('button', { name: 'Close mock' }));
  await user.click(screen.getByRole('button', { name: 'accounts.newSubaccount' }));
  expect(form()).toEqual({ form: { code: '1011-01', accountType: 'asset', normalBalance: 'debit', parentId: 'a2', name: '' } });
  await close();
  (row as HTMLElement).focus();
  await user.keyboard('{Insert}');
  expect(form().form.parentId).toBe('a2');
  await close();
  (row as HTMLElement).focus();
  await user.keyboard('{Enter}');
  expect(form().edit).toBe('a2');
  await close();
  (row as HTMLElement).focus();
  await user.keyboard('{Delete}');
  expect(form().remove).toBe('a2');
  await close();
  await user.click(name);
  await user.click(screen.getByRole('button', { name: 'accounts.newAccount' }));
  expect(form().form.parentId).toBe('none');
  expect(mockFetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
});
