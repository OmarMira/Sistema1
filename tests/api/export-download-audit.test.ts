import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { generateHash } from '@/lib/reports/integrity';

const mocks = vi.hoisted(() => ({
  write: vi.fn(),
  lines: vi.fn(),
  entries: vi.fn(),
  bank: vi.fn(),
  entitlement: vi.fn(),
}));
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({ companyId: 'company-1', userId: 'user-1' }) }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: mocks.entitlement }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: mocks.write }));
vi.mock('@/lib/db', () => ({
  db: {
    journalLine: { findMany: mocks.lines },
    journalEntry: { findMany: mocks.entries },
    bankAccount: { findFirst: mocks.bank },
    company: { findUnique: vi.fn().mockResolvedValue({ legalName: 'Synthetic business', logo: null }) },
    user: { findUnique: vi.fn().mockResolvedValue({ firstName: 'Test', lastName: 'User' }) },
  },
}));

import { GET as csv } from '@/app/api/export/csv/route';
import { GET as print } from '@/app/api/export/pdf/route';

const params = { params: Promise.resolve({}) };
const download = (format: string, query: string) =>
  new NextRequest('http://localhost/api/export/' + format + '?' + query);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.write.mockReset().mockResolvedValue(undefined);
  mocks.entitlement.mockReset().mockResolvedValue(undefined);
  mocks.lines.mockResolvedValue([]);
  mocks.entries.mockResolvedValue([]);
  mocks.bank.mockResolvedValue(null);
});

describe.each([['csv', 'csv', csv], ['pdf', 'print', print]] as const)(
  'direct %s export audit', (pathname, format, get) => {
    it('records authenticated actor, format, applied period and exact response hash', async () => {
      const response = await get(download(pathname, 'type=transactions&startDate=2025-01-01&endDate=2025-12-31&companyId=spoof&note=not-audited'), params);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('private, no-store');
      const raw = Buffer.from(await response.arrayBuffer()).toString('utf8');
      expect(mocks.write).toHaveBeenCalledExactlyOnceWith({
        companyId: 'company-1',
        userId: 'user-1',
        action: 'REPORT_EXPORTED',
        entity: 'Company',
        entityId: 'company-1',
        details: JSON.stringify({
          type: 'transactions', format, startDate: '2025-01-01', endDate: '2025-12-31', hash: generateHash(raw),
        }),
      });
    });

    it('withholds the document when audit persistence fails', async () => {
      const failure = new Error('Synthetic audit failure');
      mocks.write.mockRejectedValueOnce(failure);
      await expect(get(download(pathname, 'type=trial_balance&asOfDate=2025-12-31'), params)).rejects.toBe(failure);
      expect(mocks.write).toHaveBeenCalledTimes(1);
    });

    it('does not audit missing bank account errors as successful exports', async () => {
      const response = await get(download(pathname, 'type=reconciliation'), params);
      expect(response.headers.get('content-disposition')).toContain('error.');
      expect(mocks.write).not.toHaveBeenCalled();
    });

    it('does not audit requests denied before generation', async () => {
      const denial = new Error('Synthetic entitlement denial');
      mocks.entitlement.mockRejectedValueOnce(denial);
      await expect(get(download(pathname, 'type=trial_balance'), params)).rejects.toBe(denial);
      expect(mocks.write).not.toHaveBeenCalled();
    });
  },
);

vi.mock('@/lib/reports/aggregation', () => ({ aggregateFinancialData: vi.fn().mockResolvedValue({}) }));
vi.mock('@/lib/reports/export-csv', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/reports/export-csv')>()), exportToCSVContent: vi.fn().mockReturnValue('Synthetic report') }));
import { GET as aggregateReport } from '@/app/api/reports/export/route';
import { aggregateFinancialData } from '@/lib/reports/aggregation';
import { exportToCSVContent } from '@/lib/reports/export-csv';

describe('aggregate report audit', () => {
  const aggregate = (format: string) => aggregateReport(new NextRequest(
    'http://localhost/api/reports/export?type=trial_balance&format=' + format + '&startDate=2025-01-01&endDate=2025-12-31',
  ), params);

  it('keeps the report hash and records the export after rendering', async () => {
    mocks.write.mockImplementationOnce(async () => {
      expect(exportToCSVContent).toHaveBeenCalledTimes(1);
    });
    const response = await aggregate('csv');
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('Synthetic report');
    const event = mocks.write.mock.calls[0]?.[0];
    expect(event).toMatchObject({ companyId: 'company-1', userId: 'user-1', action: 'REPORT_EXPORTED' });
    expect(JSON.parse(event.details)).toMatchObject({ format: 'csv', hash: response.headers.get('X-Integrity-Hash') });
    expect(response.headers.get('cache-control')).toBe('private, no-store');
  });

  it('rejects unsupported formats before querying or auditing', async () => {
    expect((await aggregate('unsupported')).status).toBe(400);
    expect(aggregateFinancialData).not.toHaveBeenCalled();
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it('withholds the report when audit persistence fails', async () => {
    const failure = new Error('Synthetic audit failure');
    mocks.write.mockRejectedValueOnce(failure);
    await expect(aggregate('csv')).rejects.toBe(failure);
  });
});
