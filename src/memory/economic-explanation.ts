import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/api-error';
import { createAuditLogWithRetry } from '@/lib/audit';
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
const permissionSchema = criteriaInput.extend({ format: z.literal(1), explanationVersionId: id,
  bankAccountId: historySchema.shape.bankAccountId, currency: historySchema.shape.currency });
const suggestionInput = z.object({ transactionId: id }).strict();
const historySource = 'economic_confirmation';
const permissionSource = 'economic_pattern_consent';
const currentVersion = { orderBy: { versionNumber: 'desc' }, take: 1,
  select: { id: true, content: true, versionNumber: true } } as const;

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
    return recordEconomicEvidence(tx, companyId, userId, bankAccountId, explanation, rows);
  }, { isolationLevel: 'Serializable' });
}

/** Internal transaction-bound writer; callers validate scope and load evidence from the database. */
export type EconomicEvidenceRow = { id: string; statementId: string; amount: string; date: Date; description: string; currency: string; direction: string };
export function recordEconomicEvidence(tx: ConstructorParameters<typeof MemoryAdapter>[0], companyId: string,
  userId: string, bankAccountId: string, explanation: string, rows: EconomicEvidenceRow[]) {
  const evidence = rows.map(row => ({ transactionId: row.id, statementId: row.statementId,
    description: row.description, date: row.date.toISOString(), amount: row.amount,
    direction: row.direction }));
  const content = historySchema.parse({ format: 1, bankAccountId, currency: rows[0].currency, explanation, evidence });
  return new MemoryAdapter(tx, fn => fn(tx)).record({ companyId, type: HISTORY, content: JSON.stringify(content), sourceAuthor: userId, sourceName: historySource });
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
    const permission = { format: 1, explanationId, explanationVersionId: version.id, bankAccountId: history.bankAccountId,
      currency: history.currency, direction, description } satisfies z.infer<typeof permissionSchema>;
    return new MemoryAdapter(tx, fn => fn(tx)).record({ companyId, type: PERMISSION, sourceAuthor: userId,
      sourceName: permissionSource, content: JSON.stringify(permission) });
  }, { isolationLevel: 'Serializable' });
}

type Evidence = z.infer<typeof evidenceSchema>;
type Direction = z.infer<typeof direction>;
type Support = {
  explanationId: string;
  explanationVersionId: string;
  evidence: Evidence[];
  permissions: { permissionId: string; permissionVersionId: string }[];
};
type Candidate = { explanation: string; support: Support[] };
type DirectionExclusion = Candidate & { permittedDirection: Direction };

function parseStored<T>(schema: z.ZodType<T>, content: string): T | undefined {
  let value: unknown;
  try { value = JSON.parse(content); } catch { return undefined; }
  const result = schema.safeParse(value);
  return result.success ? result.data : undefined;
}

const exactId = z.string().min(1).max(200).refine(value => value === value.trim());
const correctionInput = z.strictObject({
  explanationId: exactId, bankAccountId: exactId, baseVersionId: exactId,
  explanation: historicalInput.shape.explanation, reason: z.string().trim().min(1).max(2000),
});
const correctionSource = historySchema.extend({ evidence: z.array(evidenceSchema.strict()).min(1) });

/** Corrects a reviewed version without changing its evidence or granting new consent. */
export async function correctEconomicExplanation(input: z.input<typeof correctionInput>) {
  const { companyId, userId } = await authorizedActor();
  const parsed = correctionInput.safeParse(input);
  if (!parsed.success) throw new ValidationError('Invalid economic explanation correction input');
  const { explanationId, bankAccountId, baseVersionId, explanation, reason } = parsed.data;
  const notFound = () => new NotFoundError('Economic explanation not found');

  return db.$transaction(async tx => {
    const [item] = await tx.$queryRaw<Array<{ content: string }>>`
      SELECT content FROM "MemoryItem" WHERE id = ${explanationId} AND "companyId" = ${companyId}
        AND type = ${HISTORY} AND status = 'active' AND "sourceName" = ${historySource}
      FOR UPDATE`;
    if (!item) throw notFound();
    const source = parseStored(correctionSource, item.content);
    if (!source) throw new ConflictError('Invalid stored economic explanation');
    if (source.bankAccountId !== bankAccountId) throw notFound();
    const account = await tx.bankAccount.findFirst({ where: { id: bankAccountId, companyId, currency: source.currency },
      select: { id: true } });
    if (!account) throw notFound();

    // Separate statement: a correction that waited on the item sees the winner's committed version.
    const latest = await tx.memoryVersion.findFirst({ where: { itemId: explanationId },
      orderBy: currentVersion.orderBy, select: currentVersion.select });
    if (!latest || latest.id !== baseVersionId || latest.content !== item.content) {
      throw new ConflictError('Economic explanation version is no longer current');
    }

    const content = JSON.stringify({ ...source, explanation });
    const now = new Date();
    const versionId = randomUUID();
    const correction = { actorId: userId, correctedAt: now.toISOString(), reason, baseVersionId, versionId };
    const updated = await tx.memoryItem.update({ where: { id: explanationId }, data: { content, updatedAt: now } });
    await tx.memoryVersion.create({ data: { id: versionId, itemId: explanationId, content,
      versionNumber: latest.versionNumber + 1, createdAt: now,
      snapshot: { ...updated, createdAt: updated.createdAt.toISOString(), updatedAt: now.toISOString(),
        sourceObservedAt: updated.sourceObservedAt?.toISOString() ?? null, correction },
    } });
    // Generic audit readers already exclude the reserved economic entity.
    await createAuditLogWithRetry({ companyId, userId, entity: 'EconomicSuggestionEmission', action: 'CORRECTED',
      entityId: explanationId, details: JSON.stringify({ format: 1, ...correction }),
    }, tx as unknown as Prisma.TransactionClient, 1);
    return { explanationId, versionId };
  }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 10_000 });
}

const explanationWithdrawalInput = correctionInput.pick({
  explanationId: true, bankAccountId: true, baseVersionId: true, reason: true,
});

/** Stops direct and permission-based reuse without rewriting versions, grants or receipts. */
export async function withdrawEconomicExplanation(input: z.input<typeof explanationWithdrawalInput>) {
  const { companyId, userId } = await authorizedActor();
  const parsed = explanationWithdrawalInput.safeParse(input);
  if (!parsed.success) throw new ValidationError('Invalid economic explanation withdrawal input');
  const { explanationId, bankAccountId, baseVersionId, reason } = parsed.data;
  const notFound = () => new NotFoundError('Economic explanation not found');

  return db.$transaction(async tx => {
    const [item] = await tx.$queryRaw<Array<{ content: string; status: 'active' | 'forgotten' }>>`
      SELECT content, status FROM "MemoryItem" WHERE id = ${explanationId} AND "companyId" = ${companyId}
        AND type = ${HISTORY} AND "sourceName" = ${historySource} AND status IN ('active', 'forgotten')
      FOR UPDATE`;
    if (!item) throw notFound();
    const source = parseStored(correctionSource, item.content);
    if (!source) throw new ConflictError('Invalid stored economic explanation');
    if (source.bankAccountId !== bankAccountId) throw notFound();
    const account = await tx.bankAccount.findFirst({ where: { id: bankAccountId, companyId, currency: source.currency },
      select: { id: true } });
    if (!account) throw notFound();

    // Recheck the reviewed version after taking the same item lock as correction.
    const latest = await tx.memoryVersion.findFirst({ where: { itemId: explanationId },
      orderBy: currentVersion.orderBy, select: currentVersion.select });
    if (!latest || latest.id !== baseVersionId || latest.content !== item.content) {
      throw new ConflictError('Economic explanation version is no longer current');
    }
    if (item.status === 'forgotten') return { explanationId, baseVersionId, changed: false };

    const now = new Date();
    // Suggestion reads only active histories, including when resolving permissions.
    await tx.memoryItem.update({ where: { id: explanationId }, data: { status: 'forgotten', updatedAt: now } });
    await createAuditLogWithRetry({ companyId, userId, entity: 'EconomicSuggestionEmission', action: 'EXPLANATION_WITHDRAWN',
      entityId: explanationId, details: JSON.stringify({ format: 1, explanationId, baseVersionId, bankAccountId,
        actorId: userId, reason, withdrawnAt: now.toISOString() }),
    }, tx as unknown as Prisma.TransactionClient, 1);
    return { explanationId, baseVersionId, changed: true };
  }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 10_000 });
}

const withdrawalInput = z.strictObject({
  permissionId: exactId, permissionVersionId: exactId, bankAccountId: exactId,
  reason: correctionInput.shape.reason,
});

/** Withdraws one grant without changing the explanation or either version history. */
export async function withdrawSuggestionPermission(input: z.input<typeof withdrawalInput>) {
  const { companyId, userId } = await authorizedActor();
  const parsed = withdrawalInput.safeParse(input);
  if (!parsed.success) throw new ValidationError('Invalid economic suggestion permission withdrawal input');
  const { permissionId, permissionVersionId, bankAccountId, reason } = parsed.data;
  const notFound = () => new NotFoundError('Economic suggestion permission not found');

  return db.$transaction(async tx => {
    const [item] = await tx.$queryRaw<Array<{ content: string; status: 'active' | 'forgotten' }>>`
      SELECT content, status FROM "MemoryItem" WHERE id = ${permissionId} AND "companyId" = ${companyId}
        AND type = ${PERMISSION} AND "sourceName" = ${permissionSource} AND status IN ('active', 'forgotten')
      FOR UPDATE`;
    if (!item) throw notFound();
    const permission = parseStored(permissionSchema, item.content);
    if (!permission) throw new ConflictError('Invalid stored economic suggestion permission');
    if (permission.bankAccountId !== bankAccountId) throw notFound();
    const account = await tx.bankAccount.findFirst({ where: { id: bankAccountId, companyId, currency: permission.currency },
      select: { id: true } });
    if (!account) throw notFound();

    const grant = await tx.memoryVersion.findFirst({ where: { itemId: permissionId },
      orderBy: currentVersion.orderBy, select: currentVersion.select });
    if (!grant || grant.id !== permissionVersionId || grant.versionNumber !== 1 || grant.content !== item.content) {
      throw new ConflictError('Economic suggestion permission version does not match');
    }

    // A correction can supersede the referenced explanation version without invalidating withdrawal.
    const { explanationId, explanationVersionId } = permission;
    const version = await tx.memoryVersion.findFirst({ where: { id: explanationVersionId, itemId: explanationId,
      item: { companyId, type: HISTORY, sourceName: historySource } }, select: { content: true } });
    const history = version && parseStored(correctionSource, version.content);
    if (!history || history.bankAccountId !== bankAccountId || history.currency !== permission.currency
      || !history.evidence.some(e => e.direction === permission.direction && e.description.trim() === permission.description)) {
      throw new ConflictError('Invalid economic explanation version for suggestion permission');
    }

    if (item.status === 'forgotten') return { permissionId, permissionVersionId, changed: false };

    const now = new Date();
    await tx.memoryItem.update({ where: { id: permissionId }, data: { status: 'forgotten', updatedAt: now } });
    await createAuditLogWithRetry({ companyId, userId, entity: 'EconomicSuggestionEmission', action: 'PERMISSION_WITHDRAWN',
      entityId: permissionId, details: JSON.stringify({ format: 1, permissionId, permissionVersionId,
        explanationId, explanationVersionId, bankAccountId, actorId: userId, reason, withdrawnAt: now.toISOString() }),
    }, tx as unknown as Prisma.TransactionClient, 1);
    return { permissionId, permissionVersionId, changed: true };
  }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 10_000 });
}

/** Reads exact Step 2 consent. Distinct matching meanings remain pending for human review. */
export async function suggestEconomicMeaning(input: z.input<typeof suggestionInput>) {
  const { companyId } = await authorizedActor();
  const { transactionId } = suggestionInput.parse(input);
  return db.$transaction(async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const [row] = await tx.$queryRaw<Array<Omit<Evidence, 'transactionId' | 'date'> & {
      date: Date; bankAccountId: string; currency: string;
    }>>`
      SELECT t."statementId", t.amount::text AS amount, t.date, t.description, a.id AS "bankAccountId", a.currency,
             CASE WHEN t.amount < 0 THEN 'debit' WHEN t.amount > 0 THEN 'credit' ELSE 'neutral' END AS direction
        FROM "BankTransaction" t JOIN "BankStatement" s ON s.id = t."statementId"
        JOIN "BankAccount" a ON a.id = s."bankAccountId"
       WHERE t.id = ${transactionId} AND a."companyId" = ${companyId} AND s."companyId" = ${companyId}
         AND (t."companyId" IS NULL OR t."companyId" = ${companyId})`;
    if (!row) throw new Error('Movement not found');
    const { bankAccountId, currency, date, ...observed } = row;
    const movement = { transactionId, bankAccountId, currency, date: date.toISOString(), ...observed };
    const candidates = new Map<string, Candidate>();
    const exclusions = new Map<string, DirectionExclusion>();

    // Specific human decisions do not require a future-use permission.
    const histories = await tx.memoryItem.findMany({
      where: { companyId, type: HISTORY, status: 'active', sourceName: historySource },
      select: { id: true, content: true, versions: currentVersion }, orderBy: { id: 'asc' },
    });
    const historyById = new Map(histories.flatMap(item => {
      const version = item.versions[0];
      if (!version || version.content !== item.content) return [];
      const history = parseStored(historySchema, version.content);
      if (!history || history.bankAccountId !== bankAccountId || history.currency !== currency) return [];
      const evidence = history.evidence.filter(e => e.transactionId === transactionId);
      if (evidence.length) {
        const direct = candidates.get(history.explanation) ?? { explanation: history.explanation, support: [] };
        direct.support.push({ explanationId: item.id, explanationVersionId: version.id, evidence, permissions: [] });
        candidates.set(history.explanation, direct);
      }
      return [[item.id, { history, versionId: version.id }] as const];
    }));
    if (candidates.size > 0) {
      const conflict = candidates.size > 1;
      return { movement, status: 'pending', reason: conflict ? 'conflict' : 'already_confirmed',
        candidates: conflict ? [...candidates.values()] : [], directionExclusions: [] } as const;
    }

    if (movement.direction !== 'neutral') {
      const permissions = await tx.memoryItem.findMany({
        where: { companyId, type: PERMISSION, status: 'active', sourceName: permissionSource }, orderBy: { id: 'asc' },
        select: { id: true, content: true, versions: currentVersion },
      });
      const applicable = permissions.flatMap(item => {
        const version = item.versions[0];
        // Step 2 issues consent by recording a new item. Generic edits aren't new consent.
        if (!version || version.versionNumber !== 1 || version.content !== item.content) return [];
        const permission = parseStored(permissionSchema, version.content);
        if (!permission || permission.bankAccountId !== bankAccountId || permission.currency !== currency
          || permission.description !== movement.description.trim()) return [];
        return [{ permission, permissionId: item.id, permissionVersionId: version.id }];
      });

      for (const { permission, permissionId, permissionVersionId } of applicable) {
        const source = historyById.get(permission.explanationId);
        if (!source || source.versionId !== permission.explanationVersionId) continue;
        const { explanation, evidence } = source.history;
        const supportingEvidence = evidence.filter(e => e.direction === permission.direction
          && e.description.trim() === permission.description);
        if (supportingEvidence.length === 0) continue;

        let candidate: Candidate;
        if (permission.direction === movement.direction) {
          candidate = candidates.get(explanation) ?? { explanation, support: [] };
          candidates.set(explanation, candidate);
        } else {
          // Only label the opposite direction once scope, description, consent and evidence all match.
          const exclusion = exclusions.get(explanation) ?? { explanation, support: [], permittedDirection: permission.direction };
          exclusions.set(explanation, exclusion);
          candidate = exclusion;
        }
        let support = candidate.support.find(s => s.explanationVersionId === source.versionId);
        if (!support) {
          support = { explanationId: permission.explanationId, explanationVersionId: source.versionId,
            evidence: supportingEvidence, permissions: [] };
          candidate.support.push(support);
        }
        support.permissions.push({ permissionId, permissionVersionId });
      }
    }

    const details = { movement, candidates: [...candidates.values()], directionExclusions: [...exclusions.values()] };
    if (candidates.size > 1) return { ...details, status: 'pending', reason: 'conflict' } as const;
    if (candidates.size === 1) return { ...details, status: 'suggested', reason: 'exact_match' } as const;
    if (exclusions.size > 0) return { ...details, status: 'excluded', reason: 'opposite_direction' } as const;
    return { ...details, status: 'pending', reason: 'no_exact_match' } as const;
  }, { isolationLevel: 'RepeatableRead' });
}
