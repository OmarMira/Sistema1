import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { csvCell } from '@/lib/csv-cell';
import { escapeHtml } from '@/lib/html-escape';
import { recordDirectReportExport } from '@/lib/reports/direct-export-audit';
import { accountantCsv, accountantPrint, prepareAccountantHandoff } from '@/lib/reports/accountant-handoff';

const MAX_ROWS = 50_000;
const isoDay = (value: Date) => value.toISOString().slice(0, 10);
const parse = (value: string | null) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isNaN(date.getTime()) || isoDay(date) !== value ? null : date;
};
function cents(value: { toString(): string }) {
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.toString());
  if (!match) throw new RangeError('Amount precision');
  const [, sign, units, fraction = ''] = match;
  const result = Number(BigInt(sign + units + fraction.padEnd(2, '0')));
  if (!Number.isSafeInteger(result)) throw new RangeError('Amount precision');
  return result;
}

export async function exportAccountantHandoff(
  actor: { companyId: string; userId: string }, format: 'csv' | 'print', params: URLSearchParams,
) {
  const start = parse(params.get('startDate'));
  const end = parse(params.get('endDate'));
  if (!start || !end || start > end) {
    return NextResponse.json({ error: 'Elegí un período válido para el informe.' }, { status: 400 });
  }
  const endExclusive = new Date(end.getTime() + 86_400_000);
  const { companyId } = actor;
  const requestedAccount = params.get('bankAccountId');
  const dateRange = { gte: start, lt: endExclusive };
  const statementScope = { companyId, ...(requestedAccount ? { bankAccountId: requestedAccount } : {}) };
  const [company, accounts, statements, items] = await Promise.all([
    db.company.findUnique({ where: { id: companyId }, select: { legalName: true } }),
    db.bankAccount.findMany({
      where: { companyId, ...(requestedAccount ? { id: requestedAccount } : {}) },
      select: { id: true, accountName: true, bankName: true, currency: true },
      orderBy: { id: 'asc' }, take: MAX_ROWS + 1,
    }),
    db.bankStatement.findMany({
      where: { ...statementScope, bankAccount: { companyId }, startDate: { lt: endExclusive }, endDate: { gte: start } },
      select: { id: true, bankAccountId: true, startDate: true, endDate: true, openingBalance: true, closingBalance: true },
      take: MAX_ROWS + 1,
    }),
    db.bankTransaction.findMany({
      where: { date: dateRange, statement: { ...statementScope, bankAccount: { companyId } } },
      select: {
        id: true, date: true, amount: true, description: params.get('includeDescriptions') === '1',
        isReconciled: true, status: true, statement: { select: { id: true, bankAccountId: true } },
        glAccount: { select: { companyId: true, code: true, name: true } },
      },
      orderBy: [{ date: 'asc' }, { id: 'asc' }], take: MAX_ROWS + 1,
    }),
  ]);
  if (!company || (requestedAccount && accounts.length === 0)) {
    return NextResponse.json({ error: 'No se encontró la empresa o la cuenta.' }, { status: 404 });
  }
  if ([accounts, statements, items].some(rows => rows.length > MAX_ROWS)) {
    return NextResponse.json({ code: 'EXPORT_TOO_LARGE', error: 'Acotá el período del informe.' }, { status: 413 });
  }

  let report: ReturnType<typeof prepareAccountantHandoff>;
  try {
    const statementByBank = new Map<string, Parameters<typeof prepareAccountantHandoff>[0]['banks'][number]['statements']>();
    for (const row of statements) {
      const entry = {
        id: row.id, start: isoDay(row.startDate), end: isoDay(row.endDate),
        openingCents: cents(row.openingBalance), closingCents: cents(row.closingBalance),
      };
      const bucket = statementByBank.get(row.bankAccountId);
      if (bucket) bucket.push(entry);
      else statementByBank.set(row.bankAccountId, [entry]);
    }
    report = prepareAccountantHandoff({
      company: company.legalName, start: isoDay(start), end: isoDay(end),
      includeDescriptions: params.get('includeDescriptions') === '1',
      banks: accounts.map((row) => ({
        id: row.id, label: [row.bankName, row.accountName].filter(Boolean).join(' · '),
        currency: row.currency, statements: statementByBank.get(row.id) ?? [],
      })),
      movements: items.map((row) => ({
        id: row.id, date: isoDay(row.date), amountCents: cents(row.amount), description: row.description ?? '',
        bankId: row.statement.bankAccountId, statementId: row.statement.id,
        ledgerAccount: row.glAccount?.companyId === companyId ? row.glAccount.code + ' · ' + row.glAccount.name : null,
        reconciled: row.isReconciled,
        pendingReason: ['unreviewed', 'pending_review', 'suspense'].includes(row.status) ? 'classification'
          : row.status !== 'ignored' && !row.isReconciled ? 'reconciliation' : null,
        statusNote: row.status === 'ignored' ? 'Ignorado' : undefined,
      })),
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return NextResponse.json({ error: 'Un importe del informe no se pudo representar con precisión.' }, { status: 422 });
  }

  const contents = format === 'csv' ? accountantCsv(report, csvCell) : accountantPrint(report, escapeHtml);
  await recordDirectReportExport(actor, 'accountant_handoff', format, contents, params);
  const filename = `informe-contable-${isoDay(start)}_${isoDay(end)}.${format === 'csv' ? 'csv' : 'html'}`;
  return new NextResponse(contents, { headers: {
    'Cache-Control': 'private, no-store',
    'Content-Type': format === 'csv' ? 'text/csv; charset=utf-8' : 'text/html; charset=utf-8',
    'Content-Disposition': `${format === 'csv' ? 'attachment' : 'inline'}; filename="${filename}"`,
  } });
}
