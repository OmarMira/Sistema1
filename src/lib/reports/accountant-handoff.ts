type Day = string;
type Coverage = { id: string; start: Day; end: Day; openingCents: number; closingCents: number };
type Bank = { id: string; label: string; currency: string; statements: Coverage[] };
type Movement = {
  id: string; statementId: string; bankId: string; date: Day; amountCents: number;
  description: string; ledgerAccount: string | null; reconciled: boolean;
  pendingReason: "classification" | "reconciliation" | null;
  statusNote?: string;
};
const DAY = 86_400_000;
function day(value: Day): number {
  const time = Date.parse(value + 'T00:00:00Z');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(time) ||
      new Date(time).toISOString().slice(0, 10) !== value) throw new Error('Fecha inválida.');
  return time;
}
const date = (time: number): Day => new Date(time).toISOString().slice(0, 10);

export function prepareAccountantHandoff(input: {
  company: string; start: Day; end: Day; banks: Bank[]; movements: Movement[];
  includeDescriptions?: boolean;
}) {
  const first = day(input.start), last = day(input.end);
  if (last < first) throw new Error('El fin del período es anterior al inicio.');
  const byBank = new Map(input.banks.map(bank => [bank.id, bank]));
  const datesByBank = new Map(input.banks.map(bank => [bank.id, new Map(bank.statements.map(row => [row.id, row]))]));
  const scopedByBank = new Map<string, { cents: bigint; count: number; missingSource: boolean }>();
  const rows = input.movements.filter(row => {
    const bank = byBank.get(row.bankId), when = day(row.date);
    return !!bank && when >= first && when <= last;
  }).map(row => {
    const bank = byBank.get(row.bankId)!;
    if (!Number.isSafeInteger(row.amountCents)) throw new RangeError('Importe sin precisión de centavos.');
    const source = datesByBank.get(row.bankId)?.get(row.statementId);
    const sourceMismatch = !source || day(row.date) < day(source.start) || day(row.date) > day(source.end);
    const totals = scopedByBank.get(row.bankId) ?? { cents: BigInt(0), count: 0, missingSource: false };
    totals.cents += BigInt(row.amountCents);
    totals.count++;
    totals.missingSource ||= sourceMismatch;
    scopedByBank.set(row.bankId, totals);
    return { id: row.id, statementId: row.statementId, date: row.date, amountCents: row.amountCents,
      bank: bank.label, currency: bank.currency, ledgerAccount: row.ledgerAccount,
      ...(input.includeDescriptions === true ? { description: row.description } : {}),
      pendingReason: row.pendingReason, statusNote: sourceMismatch ? 'Fecha fuera del extracto disponible' : row.statusNote, reconciled: row.reconciled };
  }).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const coverage = input.banks.map(bank => {
    const statements = bank.statements.map(source => ({ ...source, a: day(source.start), b: day(source.end) }))
      .filter(({ a, b }) => b >= first && a <= last).sort((a, b) => a.a - b.a || a.b - b.b);
    const missing = [] as Array<{ start: Day; end: Day }>;
    let cursor = first;
    for (const source of statements) {
      if (source.a > cursor) missing.push({ start: date(cursor), end: date(source.a - DAY) });
      cursor = Math.max(cursor, source.b + DAY);
    }
    if (cursor <= last) missing.push({ start: date(cursor), end: date(last) });
    const totals = scopedByBank.get(bank.id) ?? { cents: BigInt(0), count: 0, missingSource: false };
    const signedCents = Number(totals.cents);
    if (!Number.isSafeInteger(signedCents)) throw new RangeError('Total sin precisión de centavos.');
    const openingBoundary = statements.filter(source => source.a === first);
    const closingBoundary = statements.filter(source => source.b === last);
    const openingStatementCents = openingBoundary.length === 1 ? openingBoundary[0].openingCents : null;
    const closingStatementCents = closingBoundary.length === 1 ? closingBoundary[0].closingCents : null;
    const overlap = statements.some((row, i) => i > 0 && statements[i - 1].b >= row.a);
    const comparable = openingStatementCents !== null && closingStatementCents !== null &&
      !overlap && !totals.missingSource && missing.length === 0 && statements.every(row => row.a >= first && row.b <= last);
    const closingComputedCents = comparable ? openingStatementCents + signedCents : null;
    if (closingComputedCents !== null && !Number.isSafeInteger(closingComputedCents)) throw new RangeError('Saldo sin precisión de centavos.');
    const differenceFromStatementCents = closingComputedCents !== null && closingStatementCents !== null
      ? closingComputedCents - closingStatementCents : null;
    return { bank: bank.label, currency: bank.currency, missing, movementCount: totals.count, signedCents,
      openingStatementCents, closingStatementCents, closingComputedCents, differenceFromStatementCents,
      balanceSource: comparable ? 'opening_plus_imported_movements' as const : 'not_comparable' as const };
  });
  return { company: input.company, start: input.start, end: input.end, coverage,
    movements: rows.filter(row => row.pendingReason === null), pending: rows.filter(row => row.pendingReason !== null) };
}

type Handoff = ReturnType<typeof prepareAccountantHandoff>;
const exactAmount = (cents: number) => (cents / 100).toFixed(2);
type Cell = string | { cents: number };
function displayRows(report: Handoff): Cell[][] {
  const detail = (row: Handoff['pending'][number]): Cell[] => [
    row.pendingReason === null ? 'Movimiento' : 'Pendiente',
    row.bank, row.currency, row.date, { cents: row.amountCents }, row.ledgerAccount ?? '',
    row.id, row.statementId, row.description ?? '',
    [row.pendingReason === 'classification' ? 'Clasificación pendiente' :
      row.pendingReason === 'reconciliation' ? 'Conciliación pendiente' : null, row.statusNote].filter(Boolean).join('; '),
  ];
  return [
    ['Empresa', report.company], ['Período', report.start, report.end],
    ['Sección','Cuenta bancaria','Moneda','Fecha','Importe','Cuenta contable','ID movimiento','ID extracto','Descripción','Estado'],
    ...report.coverage.flatMap(row => {
      const money = (n: number | null): Cell => n === null ? 'No comparable' : { cents: n };
      return [
        ['Total de movimientos importados',row.bank,row.currency,'',{cents:row.signedCents}],
        ['Saldo inicial del extracto',row.bank,row.currency,report.start,money(row.openingStatementCents)],
        ['Saldo final del extracto',row.bank,row.currency,report.end,money(row.closingStatementCents)],
        ['Saldo calculado con movimientos importados',row.bank,row.currency,report.end,money(row.closingComputedCents)],
        ['Diferencia: saldo calculado menos extracto',row.bank,row.currency,report.end,money(row.differenceFromStatementCents)],
        ...row.missing.map(gap => ['Días sin extracto',row.bank,row.currency,gap.start,'','','','','',`Hasta ${gap.end}`]),
      ] as Cell[][];
    }),
    ...report.movements.map(detail), ...report.pending.map(detail),
  ];
}
export function accountantCsv(report: Handoff, csvCell: (value: string) => string) {
  return '\uFEFF' + displayRows(report).map(row => row.map(cell =>
    typeof cell === 'string' ? csvCell(cell) : exactAmount(cell.cents)).join(',')).join('\r\n');
}
export function accountantPrint(report: Handoff, escapeHtml: (value: string) => string) {
  const rows = displayRows(report).map(row => '<tr>' + row.map(cell => {
    const value = typeof cell === 'string' ? cell : exactAmount(cell.cents);
    const keepTogether = typeof cell !== 'string' || /^\d{4}-\d{2}-\d{2}$/u.test(value);
    return (keepTogether ? '<td class="print-value">' : '<td>') + escapeHtml(value) + '</td>';
  }).join('') + '</tr>').join('');
  return '<!doctype html><html lang="es"><meta charset="utf-8"><title>Informe para contabilidad</title>' +
    '<style>body{font:12px system-ui;margin:1rem}table{border-collapse:collapse;width:100%}td{border:1px solid #aaa;padding:.25rem;overflow-wrap:anywhere}.print-value{white-space:nowrap;overflow-wrap:normal;font-variant-numeric:tabular-nums}tr{break-inside:avoid}</style>' +
    '<h1>Informe para contabilidad</h1><p>Saldo calculado no equivale a saldo de libros. Sin determinación tributaria.</p><table>' + rows + '</table></html>';
}
