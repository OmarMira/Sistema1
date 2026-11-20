import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { requireCompanyContext, requireCurrentUserId } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { MemoryAdapter } from './adapter';

const HISTORY = 'economic_explanation';
const PERMISSION = 'economic_suggestion_permission';
const id = z.string().trim().min(1).max(200);
const direction = z.enum(['debit', 'credit']);
const historicalInput = z.object({
  bankAccountId: id, explanation: z.string().trim().min(1).max(2000),
  transactionIds: z.array(id).min(1).max(500).refine(ids => new Set(ids).size === ids.length),
}).strict();
const criteriaInput = z.object({ explanationId: id, direction, description: z.string().trim().min(1).max(2000) }).strict();
const evidenceSchema = z.object({ transactionId: id, statementId: id, amount: z.string(), date: z.string(), description: z.string(), direction: z.enum(['debit', 'credit', 'neutral']) });
const historySchema = z.object({ format: z.literal(1), explanation: historicalInput.shape.explanation, bankAccountId: id, currency: z.string(), evidence: z.array(evidenceSchema).min(1) }).strict();

async function authorizedActor() {
  const { companyId } = requireCompanyContext();
  const userId = requireCurrentUserId();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  return { companyId, userId };
}

/** Records a fact about these movements only. It grants no future permission. */
export async function confirmEconomicExplanation(input: z.input<typeof historicalInput>) {
  const { companyId, userId } = await authorizedActor();
  const { bankAccountId, transactionIds, explanation } = historicalInput.parse(input);
  return db.$transaction(async tx => {
    // Cast the stored numeric to text before the application's Decimal-to-number conversion.
    const rows = await tx.$queryRaw<Array<{ id: string; statementId: string; amount: string; date: Date; description: string; currency: string; direction: string }>>`
      SELECT t.id, t."statementId", t.amount::text AS amount, t.date, t.description, a.currency,
             CASE WHEN t.amount < 0 THEN 'debit' WHEN t.amount > 0 THEN 'credit' ELSE 'neutral' END AS direction
        FROM "BankTransaction" t JOIN "BankStatement" s ON s.id = t."statementId"
        JOIN "BankAccount" a ON a.id = s."bankAccountId"
       WHERE t.id IN (${Prisma.join(transactionIds)}) AND a.id = ${bankAccountId}
         AND a."companyId" = ${companyId} AND s."companyId" = ${companyId}
         AND (t."companyId" IS NULL OR t."companyId" = ${companyId}) ORDER BY t.id`;
    if (rows.length !== transactionIds.length) throw new Error('Invalid movement selection for this account');
    const evidence = rows.map(row => ({ transactionId: row.id, statementId: row.statementId,
      description: row.description, date: row.date.toISOString(), amount: row.amount,
      direction: row.direction }));
    const content = historySchema.parse({ format: 1, bankAccountId, currency: rows[0].currency, explanation, evidence });
    return new MemoryAdapter(tx, fn => fn(tx)).record({ companyId, type: HISTORY, content: JSON.stringify(content), sourceAuthor: userId, sourceName: 'economic_confirmation' });
  }, { isolationLevel: 'Serializable' });
}

/** Explicit consent for an exact observed description and direction on the original account. */
export async function authorizeSuggestionPattern(input: z.input<typeof criteriaInput>) {
  const { companyId, userId } = await authorizedActor();
  const { explanationId, description, direction } = criteriaInput.parse(input);
  return db.$transaction(async tx => {
    const source = await tx.memoryItem.findFirst({ where: { id: explanationId, companyId, type: HISTORY, status: 'active' },
      select: { content: true, versions: { orderBy: { versionNumber: 'desc' }, take: 1, select: { id: true, content: true } } } });
    const version = source?.versions[0];
    if (!source || !version || version.content !== source.content) throw new Error('Active versioned explanation required');
    const history = historySchema.parse(JSON.parse(source.content));
    if (!history.evidence.some(e => e.direction === direction && e.description.trim() === description)) throw new Error('Criteria not supported by confirmed evidence');
    return new MemoryAdapter(tx, fn => fn(tx)).record({ companyId, type: PERMISSION, sourceAuthor: userId, sourceName: 'economic_pattern_consent',
      content: JSON.stringify({ format: 1, explanationId, explanationVersionId: version.id, bankAccountId: history.bankAccountId, currency: history.currency, direction, description }) });
  }, { isolationLevel: 'Serializable' });
}
