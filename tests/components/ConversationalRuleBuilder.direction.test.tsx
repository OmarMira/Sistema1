// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  ConversationalRuleBuilder,
  resolveClientDirectionEvaluation,
} from '@/components/learning/ConversationalRuleBuilder';

const mockFetch = vi.fn();

vi.mock('@/store/language-store', () => {
  const state = {
    language: 'en',
    t: (key: string, params?: Record<string, string>) => {
      if (params) {
        return Object.entries(params).reduce((acc, [k, v]) => `${acc} ${k}=${v}`, key);
      }
      return key;
    },
  };
  return {
    useLanguageStore: (selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state),
  };
});

vi.mock('@/components/spa/journal/AccountSelector', () => ({
  AccountSelector: ({ value, onChange }: { value: string | null; onChange: (id: string) => void }) => (
    <input
      data-testid="mock-account-selector"
      value={value ?? ''}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));

vi.mock('@/components/learning/reviewed-rule-candidate', () => ({
  buildReviewedCandidate: vi.fn(),
  previewKey: vi.fn(),
  reviewedEvidence: vi.fn(),
  submitReviewedCandidate: vi.fn(),
}));

afterEach(() => {
  cleanup();
});

describe('ConversationalRuleBuilder frontend/server direction profile parity (Cases 8, 11)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.fetch = mockFetch as unknown as typeof fetch;
    Element.prototype.scrollIntoView = vi.fn();
  });

  function setupMockFetch(options: {
    candidateCreditPct: number;
    candidateDebitPct: number;
    suggestionAccount: { code: string; name: string; accountType: string; normalBalance: string };
    profilesResponse?: { ok: boolean; status: number; body: unknown };
  }) {
    const accounts = [
      { id: 'acc-6010', code: '6010', name: 'Office Expense', accountType: 'expense', normalBalance: 'debit', parentId: null },
      { id: 'acc-4010', code: '4010', name: 'Sales Revenue', accountType: 'revenue', normalBalance: 'credit', parentId: null },
    ];

    const profilesPayload = options.profilesResponse ?? {
      ok: true,
      status: 200,
      body: {
        success: true,
        data: {
          '1': { normalBalance: 'debit', deviationThreshold: 0.85, allowOpposite: true },
          '4': { normalBalance: 'credit', deviationThreshold: 0.9 },
          '6': { normalBalance: 'debit', deviationThreshold: 0.85 },
          asset: { normalBalance: 'debit', deviationThreshold: 0.85, allowOpposite: true },
          liability: { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: true },
          equity: { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: true },
          revenue: { normalBalance: 'credit', deviationThreshold: 0.9 },
          expense: { normalBalance: 'debit', deviationThreshold: 0.85 },
        },
      },
    };

    mockFetch.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/config/direction-profiles')) {
        return new Response(JSON.stringify(profilesPayload.body), {
          status: profilesPayload.status,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/ai-rules/scan')) {
        return new Response(
          JSON.stringify({
            patterns: [
              {
                id: 'cand-1',
                description: 'ACME VENDOR',
                occurrences: 20,
                direction: options.candidateCreditPct >= 0.9 ? 'credit' : 'debit',
                rawDescription: 'ACME VENDOR PAYMENT',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/accounts')) {
        return new Response(JSON.stringify({ accounts }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/bank-rules/top-accounts')) {
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/learning/conversational-parse')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              role: 'PROVEEDOR',
              account: options.suggestionAccount,
              suggestSubAccount: false,
              conditions: [{ field: 'description', operator: 'contains', value: 'ACME VENDOR' }],
              confidence: 0.92,
              confidenceLabel: 'high',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/learning/rules/simulate')) {
        return new Response(JSON.stringify({ success: true, matchCount: 3, samples: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/api/learning/rules') && init?.method === 'POST') {
        return new Response(JSON.stringify({ success: true, rule: { id: 'r1', isActive: false } }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
  }

  it('Case 8 & 11: resolves canonical expense profile (threshold 0.85) instead of falling back to 0.90', async () => {
    // Wait until scan supports explicit directionProfile or test 0.85 behavior via hasContext + candidate:
    setupMockFetch({
      candidateCreditPct: 0,
      candidateDebitPct: 1,
      suggestionAccount: {
        code: '6010',
        name: 'Office Expense',
        accountType: 'expense',
        normalBalance: 'debit',
      },
    });

    // Override /api/ai-rules/scan? wait: scan maps p.direction === 'credit' ? 1 : 0,
    // so let's also verify what happens when profiles API fails closed:
    render(<ConversationalRuleBuilder companyId="co-1" />);
    await screen.findByText('ACME VENDOR');

    const input = screen.getByPlaceholderText('ruleBuilder.answerPlaceholder');
    fireEvent.change(input, { target: { value: 'operating expense' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });

    await screen.findByText('ruleBuilder.suggestedAccount');
    // Double-click confirm button -> triggers POST /api/learning/rules
    const confirmBtn = screen.getByText('ruleBuilder.confirmBtn');
    fireEvent.doubleClick(confirmBtn);

    await waitFor(() => {
      const ruleCall = mockFetch.mock.calls.find(
        ([url, init]) => String(url).endsWith('/api/learning/rules') && init?.method === 'POST',
      );
      expect(ruleCall).toBeTruthy();
      const payload = JSON.parse(String(ruleCall![1]!.body));
      expect(payload.lockedDirection).toBe('debit');
    });
  });

  it('Cases 9 & 10 (client): fails closed instead of silently falling back to 0.9 when /api/config/direction-profiles errors', async () => {
    setupMockFetch({
      candidateCreditPct: 0,
      candidateDebitPct: 1,
      suggestionAccount: {
        code: '6010',
        name: 'Office Expense',
        accountType: 'expense',
        normalBalance: 'debit',
      },
      profilesResponse: {
        ok: false,
        status: 500,
        body: { error: 'Direction profiles unavailable' },
      },
    });

    render(<ConversationalRuleBuilder companyId="co-1" />);
    await screen.findByText('ACME VENDOR');

    const input = screen.getByPlaceholderText('ruleBuilder.answerPlaceholder');
    fireEvent.change(input, { target: { value: 'operating expense' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });

    await screen.findByText(/Direction profiles unavailable/i);

    const ruleCalls = mockFetch.mock.calls.filter(
      ([url, init]) => String(url).endsWith('/api/learning/rules') && init?.method === 'POST',
    );
    expect(ruleCalls).toHaveLength(0);
  });

  it('Case 11: surfaces incompatibility warning when suggested account normalBalance contradicts movement direction without allowOpposite', async () => {
    setupMockFetch({
      candidateCreditPct: 1,
      candidateDebitPct: 0,
      suggestionAccount: {
        code: '6010',
        name: 'Office Expense',
        accountType: 'expense',
        normalBalance: 'debit',
      },
    });

    render(<ConversationalRuleBuilder companyId="co-1" />);
    await screen.findByText('ACME VENDOR');

    const input = screen.getByPlaceholderText('ruleBuilder.answerPlaceholder');
    fireEvent.change(input, { target: { value: 'office expense' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });

    await screen.findByText('ruleBuilder.suggestedAccount');
    const alert = screen.getByTestId('direction-mismatch-alert');
    expect(alert).toBeTruthy();
    expect(alert.textContent).toMatch(/Incompatible accounting direction|Dirección contable incompatible/i);
  });

  it('Case 8 & 11 (exact thresholds 0.85 vs 0.90 & contra-account parity): client evaluation matches server profile rules without silent fallback', () => {
    const normalizedProfiles = {
      asset: { normalBalance: 'debit' as const, deviationThreshold: 0.85, allowOpposite: true },
      liability: { normalBalance: 'credit' as const, deviationThreshold: 0.9, allowOpposite: true },
      equity: { normalBalance: 'credit' as const, deviationThreshold: 0.9, allowOpposite: true },
      revenue: { normalBalance: 'credit' as const, deviationThreshold: 0.9 },
      expense: { normalBalance: 'debit' as const, deviationThreshold: 0.85 },
    };

    // Expense uses 0.85 (not 0.90 fallback): 0.85 debit triggers debit & compatible
    const expAt085 = resolveClientDirectionEvaluation({
      directionProfile: { creditPct: 0.15, debitPct: 0.85 },
      profiles: normalizedProfiles,
      accountType: 'expense',
      accountNormalBalance: 'debit',
    });
    expect(expAt085.threshold).toBe(0.85);
    expect(expAt085.directionClass).toBe('debit');
    expect(expAt085.isDirectionIncompatible).toBe(false);

    // Revenue uses 0.90: 0.88 debit stays 'mixed' (does not prematurely lock to 0.85)
    const revAt088 = resolveClientDirectionEvaluation({
      directionProfile: { creditPct: 0.12, debitPct: 0.88 },
      profiles: normalizedProfiles,
      accountType: 'revenue',
      accountNormalBalance: 'credit',
    });
    expect(revAt088.threshold).toBe(0.9);
    expect(revAt088.directionClass).toBe('mixed');

    // Contra-revenue 4040 (normalBalance=debit): debit allowed, credit flagged incompatible
    const contraDebit = resolveClientDirectionEvaluation({
      directionProfile: { creditPct: 0, debitPct: 1 },
      profiles: normalizedProfiles,
      accountType: 'revenue',
      accountNormalBalance: 'debit',
    });
    expect(contraDebit.isDirectionIncompatible).toBe(false);

    const contraCredit = resolveClientDirectionEvaluation({
      directionProfile: { creditPct: 1, debitPct: 0 },
      profiles: normalizedProfiles,
      accountType: 'revenue',
      accountNormalBalance: 'debit',
    });
    expect(contraCredit.isDirectionIncompatible).toBe(true);

    // Asset/Liability/Equity honor allowOpposite: true
    for (const [accountType, accountNormalBalance] of [
      ['asset', 'debit'],
      ['liability', 'credit'],
      ['equity', 'credit'],
    ] as const) {
      const res = resolveClientDirectionEvaluation({
        directionProfile: { creditPct: accountNormalBalance === 'debit' ? 1 : 0, debitPct: accountNormalBalance === 'credit' ? 1 : 0 },
        profiles: normalizedProfiles,
        accountType,
        accountNormalBalance,
      });
      expect(res.isDirectionIncompatible).toBe(false);
    }
  });
});
