import { createAuditLogWithRetry } from '@/lib/audit';
import { generateHash } from '@/lib/reports/integrity';

export async function recordDirectReportExport(
  actor: { companyId: string; userId: string },
  type: string,
  format: 'csv' | 'print',
  contents: string,
  params: URLSearchParams,
) {
  const dateScope = type === 'trial_balance'
    ? { asOfDate: params.get('asOfDate') }
    : type === 'transactions' || type === 'accountant_handoff'
      ? { startDate: params.get('startDate'), endDate: params.get('endDate') }
      : {};
  await createAuditLogWithRetry({
    ...actor,
    action: 'REPORT_EXPORTED',
    entity: 'Company',
    entityId: actor.companyId,
    details: JSON.stringify({ type, format, ...dateScope, hash: generateHash(contents) }),
  });
}
