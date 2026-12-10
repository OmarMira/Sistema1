import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { db } from '@/lib/db';
import { ConflictError, ForbiddenError, ValidationError } from '@/lib/api-error';
import { createAuditLogWithRetry } from '@/lib/audit';
import { authorizedScope, economicCandidateId, hasSeal, hashParts, json } from './economic-delivered';
import { receiptSchema } from './economic-prepared';
import { readVerifiedEconomicPresentation } from './economic-presented';
import { recordEconomicEvidence, type EconomicEvidenceRow } from './economic-explanation';

const id = z.string().min(1).max(200).refine(s => s.trim() === s);
const request = z.strictObject({ companyId:id, bankAccountId:id, movementId:id, emissionId:id, candidateId:id,
  includedIds:z.array(id).min(1).max(500), excludedIds:z.array(id).max(500), idempotencyKey:id });
const entity = 'EconomicRememberAuthorization';

/** Explicit remember command, never called by preparation, presentation or local confirmation. */
export async function rememberEconomicMeaning(input: unknown) {
  const scope = await authorizedScope();
  const parsed = request.safeParse(input);
  if (!parsed.success) throw new ValidationError('Invalid remember authorization');
  const { companyId, bankAccountId, movementId, emissionId, candidateId, includedIds, excludedIds, idempotencyKey } = parsed.data;
  if (companyId !== scope.companyId) throw new ForbiddenError('Unauthorized company');
  const all = [...includedIds, ...excludedIds];
  if (!includedIds.includes(movementId) || new Set(all).size !== all.length) throw new ValidationError('Invalid movement partition');
  const included = new Set(includedIds);
  const authorizationId = `${entity}:${hashParts([entity, companyId, scope.actorId, idempotencyKey])}`;
  const decision = hashParts([bankAccountId, movementId, emissionId, candidateId, JSON.stringify(includedIds.sort()), JSON.stringify(excludedIds.sort())]);
  return db.$transaction(async tx => {
    // READ COMMITTED gives a waiter a fresh snapshot after the winner commits.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${authorizationId}, 0))`;
    const presented = await readVerifiedEconomicPresentation(tx, emissionId);
    if (!presented?.candidateIds.includes(candidateId)) throw new ValidationError('Alternative was not presented');
    // The reader holds FOR SHARE on this verified PREPARED row until our transaction ends.
    const row = await tx.auditLog.findUnique({where:{id:emissionId}});
    const snapshot = receiptSchema.parse(json(row?.details ?? ''));
    if (snapshot.companyId !== companyId || snapshot.actorId !== scope.actorId || snapshot.movementId !== movementId ||
        snapshot.suggestion.movement.bankAccountId !== bankAccountId) throw new ValidationError('Incompatible prepared movement');
    const candidate = snapshot.suggestion.candidates.find((_, i) => economicCandidateId(emissionId, i) === candidateId);
    if (!candidate) throw new ValidationError('Unknown alternative');
    const rows = await tx.$queryRaw<EconomicEvidenceRow[]>`
      SELECT t.id, t."statementId", t.amount::text AS amount, t.date, t.description, a.currency,
        CASE WHEN t.amount < 0 THEN 'debit' WHEN t.amount > 0 THEN 'credit' ELSE 'neutral' END AS direction
      FROM "BankTransaction" t JOIN "BankStatement" s ON s.id=t."statementId" JOIN "BankAccount" a ON a.id=s."bankAccountId"
      WHERE t.id IN (${Prisma.join(all)}) AND a.id=${bankAccountId} AND a."companyId"=${companyId}
        AND s."companyId"=${companyId} AND (t."companyId" IS NULL OR t."companyId"=${companyId}) ORDER BY t.id FOR SHARE OF t,s,a`;
    if (rows.length !== all.length) throw new ValidationError('Invalid movements for this account');
    const previous = await tx.auditLog.findUnique({where:{id:authorizationId}});
    if (previous) {
      if (previous.entity !== entity || previous.action !== 'REMEMBERED' || previous.companyId !== companyId ||
          previous.userId !== scope.actorId || !previous.entityId || !hasSeal(previous) || previous.details !== decision)
        throw new ConflictError('Remember authorization does not match the stored decision');
      return {knowledgeId:previous.entityId};
    }
    const fact = await recordEconomicEvidence(tx, companyId, scope.actorId, bankAccountId, candidate.explanation, rows.filter(r => included.has(r.id)));
    await createAuditLogWithRetry({id:authorizationId, companyId, userId:scope.actorId, entity, action:'REMEMBERED', entityId:fact.id, details:decision}, tx as unknown as Prisma.TransactionClient, 1);
    return {knowledgeId:fact.id};
  }, {isolationLevel:'ReadCommitted', maxWait:10000, timeout:30000});
}
