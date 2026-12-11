// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BankProfilePreviewDialog } from '@/components/import/BankProfilePreviewDialog';
vi.mock('@/store/language-store', () => ({ useLanguageStore: (selector: Function) => selector({ t: (key: string) => key }) }));
afterEach(cleanup);

describe('pending bank profile preview', () => {
  it('shows the preview and allows an explicit accept, reject or cancel decision', () => {
    const onDecision = vi.fn(); const onClose = vi.fn();
    render(<BankProfilePreviewDialog open busy={false} onClose={onClose} onDecision={onDecision} preview={{
      bankName: 'Synthetic', transactionCount: 2, openingBalance: 100, closingBalance: 75, inflows: 50, outflows: 75,
      mathValid: true, warnings: ['Synthetic warning'], proposal: { config: { layoutType: 'SINGLE_AMOUNT_COLUMN' }, fingerprints: ['Synthetic'] },
    }} />);
    expect(screen.getByText('Synthetic')).toBeTruthy();
    expect(screen.getByText('Synthetic warning')).toBeTruthy();
    expect(screen.getByText('SINGLE_AMOUNT_COLUMN')).toBeTruthy();
    expect(screen.getByText('100')).toBeTruthy();
    expect(screen.getByText('50')).toBeTruthy();
    expect(screen.getAllByText('75')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'importPage.profileApprove' }));
    fireEvent.click(screen.getByRole('button', { name: 'importPage.profileReject' }));
    fireEvent.click(screen.getByRole('button', { name: 'common.cancel' }));
    expect(onDecision.mock.calls).toEqual([['accept'], ['reject']]);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
