// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import es from '@/i18n/locales/es';
import en from '@/i18n/locales/en';
import {
  AuthorityConflictSection,
  type AuthorityConflictItem,
} from '@/components/import/AuthorityConflictSection';
import type { GlAccountOption } from '@/components/spa/journal/AccountSelector';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
}));

vi.mock('sonner', () => ({
  toast: toastMocks,
}));

const tFn = vi.fn((key: string) => key);
vi.mock('@/store/language-store', () => ({
  useLanguageStore: (selector: (s: { t: (key: string) => string }) => unknown) =>
    selector({ t: tFn }),
}));

vi.mock('@/components/spa/journal/AccountSelector', () => ({
  AccountSelector: ({
    accounts,
    value,
    onChange,
  }: {
    accounts: GlAccountOption[];
    value: string | null;
    onChange: (id: string | null) => void;
  }) => (
    <select
      data-testid="conflict-manual-gl-select"
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value || null)}
    >
      <option value="">--</option>
      {accounts.map((a) => (
        <option key={a.id} value={a.id}>
          {a.code} {a.name}
        </option>
      ))}
    </select>
  ),
}));

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const ACCOUNTS: GlAccountOption[] = [
  { id: 'gl-rule', code: '6010', name: 'Rule Expense A', accountType: 'expense', normalBalance: 'debit' },
  { id: 'gl-pat', code: '6020', name: 'Pattern Expense B', accountType: 'expense', normalBalance: 'debit' },
  { id: 'gl-manual', code: '6030', name: 'Manual Expense C', accountType: 'expense', normalBalance: 'debit' },
];

function makeConflict(overrides?: Partial<AuthorityConflictItem>): AuthorityConflictItem {
  return {
    approvalId: 'app-1',
    status: 'pending',
    requestedBy: 'user-1',
    requestedAt: '2026-01-15T10:00:00.000Z',
    conflictReason: 'rule_vs_authorized_pattern',
    transaction: {
      id: 'tx-conflict-1',
      importHash: 'hash-1',
      statementId: 'stmt-1',
      bankAccountId: 'bank-1',
      date: '2026-01-15T00:00:00.000Z',
      amount: -250,
      description: 'APEX LOAN 999',
      reference: null,
      glAccountId: null,
      matchedRuleId: null,
      journalEntryId: null,
      isReconciled: false,
      isIgnored: false,
    },
    ruleCandidate: {
      engineMode: 'precedence',
      status: 'matched',
      matchedRuleId: 'rule-1',
      glAccountId: 'gl-rule',
      candidateRuleIds: ['rule-1'],
      reason: 'matched',
    },
    knowledgeCandidate: {
      kind: 's10_authorized_pattern',
      entityId: 'ent-1',
      memoryItemId: 'pat-1',
      authorizedPatternId: 'pat-1',
      glAccountId: 'gl-pat',
    },
    validity: {
      movementEligible: true,
      canApplyRule: true,
      canApplyPattern: true,
      staleReasons: [],
    },
    ...overrides,
  };
}

const fetchMock = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

describe('AuthorityConflictSection (A–F, J)', () => {
  it('A & B & C: shows conflict with both proposals, exposes all 3 decisions, and sends ZERO POSTs until confirmed', async () => {
    const onStateChange = vi.fn();
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ conflicts: [makeConflict()] }),
    });

    const user = userEvent.setup();
    render(
      <AuthorityConflictSection
        companyId="company-1"
        accounts={ACCOUNTS}
        onConflictStateChange={onStateChange}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('authority-conflict-item')).toBeInTheDocument();
    });

    expect(screen.getByText('APEX LOAN 999')).toBeInTheDocument();
    expect(screen.getByTestId('conflict-rule-gl')).toHaveTextContent('6010 Rule Expense A');
    expect(screen.getByTestId('conflict-pattern-gl')).toHaveTextContent('6020 Pattern Expense B');
    expect(onStateChange).toHaveBeenLastCalledWith({
      status: 'loaded',
      transactionIds: ['tx-conflict-1'],
    });

    // Click each option without clicking Confirm — ZERO POST requests must occur
    await user.click(screen.getByTestId('conflict-choose-rule-app-1'));
    expect(screen.getByTestId('confirm-conflict-resolution-btn')).toBeEnabled();

    await user.click(screen.getByTestId('conflict-choose-pattern-app-1'));
    expect(screen.getByTestId('confirm-conflict-resolution-btn')).toBeEnabled();

    await user.click(screen.getByTestId('conflict-choose-manual-app-1'));
    expect(screen.getByTestId('confirm-conflict-resolution-btn')).toBeDisabled();
    await user.selectOptions(screen.getByTestId('conflict-manual-gl-select'), 'gl-manual');
    expect(screen.getByTestId('confirm-conflict-resolution-btn')).toBeEnabled();

    const postCalls = fetchMock.mock.calls.filter((c) => c[1]?.method === 'POST');
    expect(postCalls).toHaveLength(0);
    // Forbidden non-executable decisions are not offered
    expect(screen.queryByText(/MARK_OBSOLETE|\bCANCEL\b/)).not.toBeInTheDocument();
  });

  it.each([
    {
      name: 'APPLY_RULE',
      chooseId: 'conflict-choose-rule-app-1',
      expectedBody: { decision: 'APPLY_RULE' },
    },
    {
      name: 'APPLY_PATTERN',
      chooseId: 'conflict-choose-pattern-app-1',
      expectedBody: { decision: 'APPLY_PATTERN' },
    },
    {
      name: 'MANUAL_GL',
      chooseId: 'conflict-choose-manual-app-1',
      selectGl: 'gl-manual',
      expectedBody: { decision: 'MANUAL_GL', glAccountId: 'gl-manual' },
    },
  ])('D & E: confirming $name posts to /resolve, refreshes conflicts, and notifies host', async (tc) => {
    const onResolved = vi.fn();
    let resolved = false;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.includes('/api/import/authority-conflicts/app-1/resolve')) {
        resolved = true;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            decision: tc.expectedBody.decision,
            approval: { id: 'app-1', status: 'resolved' },
            transaction: { id: 'tx-conflict-1' },
          }),
        };
      }
      if (url.includes('/api/import/authority-conflicts')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ conflicts: resolved ? [] : [makeConflict()] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const user = userEvent.setup();
    render(
      <AuthorityConflictSection
        companyId="company-1"
        accounts={ACCOUNTS}
        onConflictResolved={onResolved}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId(tc.chooseId)).toBeInTheDocument();
    });

    await user.click(screen.getByTestId(tc.chooseId));
    if (tc.selectGl) {
      await user.selectOptions(screen.getByTestId('conflict-manual-gl-select'), tc.selectGl);
    }
    await user.click(screen.getByTestId('confirm-conflict-resolution-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('authority-conflicts-empty')).toBeInTheDocument();
    });

    const postCall = fetchMock.mock.calls.find((c) => c[1]?.method === 'POST');
    expect(postCall?.[0]).toBe(
      '/api/import/authority-conflicts/app-1/resolve?companyId=company-1',
    );
    expect(JSON.parse(String(postCall?.[1]?.body))).toEqual(tc.expectedBody);
    expect(toastMocks.success).toHaveBeenCalledWith('banks.authorityConflicts.resolvedSuccess');
    expect(onResolved).toHaveBeenCalledTimes(1);
  });

  it('F: stale or 409/403 conflict failure shows error, never declares success, and keeps conflict locked', async () => {
    const staleConflict = makeConflict({
      validity: {
        movementEligible: true,
        canApplyRule: false,
        canApplyPattern: true,
        staleReasons: ['rule_missing_or_inactive'],
      },
    });
    const onResolved = vi.fn();

    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: false,
          status: 409,
          json: async () => ({ code: 'CONFLICT_STALE', error: 'Conflict is stale' }),
        };
      }
      if (url.includes('/api/import/authority-conflicts')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ conflicts: [staleConflict] }),
        };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });

    const user = userEvent.setup();
    render(
      <AuthorityConflictSection
        companyId="company-1"
        accounts={ACCOUNTS}
        onConflictResolved={onResolved}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('conflict-stale-notice')).toBeInTheDocument();
    });
    expect(screen.getByTestId('conflict-choose-rule-app-1')).toBeDisabled();

    // Attempt APPLY_PATTERN and get 409 CONFLICT_STALE -> no success, conflict stays visible
    await user.click(screen.getByTestId('conflict-choose-pattern-app-1'));
    await user.click(screen.getByTestId('confirm-conflict-resolution-btn'));

    await waitFor(() => {
      expect(toastMocks.error).toHaveBeenCalledWith('banks.authorityConflicts.staleError');
    });
    expect(toastMocks.success).not.toHaveBeenCalled();
    expect(screen.getByTestId('authority-conflict-item')).toBeInTheDocument();
    expect(onResolved).not.toHaveBeenCalled();
  });

  it('F2: 403 access error keeps conflict pending and reports accessError', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return {
          ok: false,
          status: 403,
          json: async () => ({ error: 'Forbidden' }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ conflicts: [makeConflict()] }),
      };
    });

    const user = userEvent.setup();
    render(<AuthorityConflictSection companyId="company-1" accounts={ACCOUNTS} />);

    await waitFor(() => {
      expect(screen.getByTestId('conflict-choose-rule-app-1')).toBeInTheDocument();
    });
    await user.click(screen.getByTestId('conflict-choose-rule-app-1'));
    await user.click(screen.getByTestId('confirm-conflict-resolution-btn'));

    await waitFor(() => {
      expect(toastMocks.error).toHaveBeenCalledWith('Forbidden');
    });
    expect(toastMocks.success).not.toHaveBeenCalled();
    expect(screen.getByTestId('authority-conflict-item')).toBeInTheDocument();
  });

  it('J: all i18n keys used by AuthorityConflictSection resolve cleanly in both es and en locales', () => {
    const src = readFileSync(
      join(process.cwd(), 'src/components/import/AuthorityConflictSection.tsx'),
      'utf8',
    );
    const keys = new Set([...src.matchAll(/\bt\(\s*(['"])([^'"]+)\1/g)].map((m) => m[2]));
    const resolveKey = (obj: unknown, key: string): unknown =>
      key.split('.').reduce<unknown>((acc, part) => (acc as Record<string, unknown>)?.[part], obj);

    const missing: string[] = [];
    for (const key of keys) {
      if (typeof resolveKey(es, key) !== 'string') missing.push(`${key} [es]`);
      if (typeof resolveKey(en, key) !== 'string') missing.push(`${key} [en]`);
    }
    expect(keys.size).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });
});
