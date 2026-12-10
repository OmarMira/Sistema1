import type { AuditLog, Prisma } from '@prisma/client';
import { z } from 'zod';
import { ConflictError, ValidationError } from '@/lib/api-error';
import { createAuditLogWithRetry } from '@/lib/audit';
import { db } from '@/lib/db';
import {
  authorizedScope, candidateIdsSchema, digest, hasSeal, hashParts, isIdCollision, json, lockVerifiedEconomicDelivery,
} from './economic-delivered';

const ENTITY = 'EconomicSuggestionEmission';
const ACTION = 'PRESENTED';
const NAMESPACE = 'economic-suggestion-presented:v1';
const inputSchema = z.strictObject({
  emissionId: z.string().regex(/^economic-suggestion-prepared:v1:[a-f0-9]{64}$/),
  candidateIds: candidateIdsSchema,
});
export const presentationSchema = inputSchema.extend({
  format: z.literal(1),
  deliveryId: z.string().regex(/^economic-suggestion-delivered:v1:[a-f0-9]{64}$/),
  preparedHash: digest, deliveredHash: digest,
  companyId: z.string(), actorId: z.string(), recipientId: z.string(),
  presentedAt: z.iso.datetime({ precision: 3 }),
});

type Scope = Awaited<ReturnType<typeof authorizedScope>>;

type Delivery = Awaited<ReturnType<typeof lockVerifiedEconomicDelivery>>;
function verifyPresentation(row: AuditLog, id: string, emissionId: string, activeScope: Scope,
  source: Omit<Delivery, 'candidateIds'>, allowed: Set<string>, candidateIds?: string[]) {
  const conflict = () => new ConflictError('Economic suggestion presentation does not match a verified receipt');
  if (row.id !== id || row.entity !== ENTITY || row.action !== ACTION || row.entityId !== emissionId ||
      row.companyId !== activeScope.companyId || row.userId !== activeScope.actorId || !hasSeal(row)) throw conflict();
  const parsed = presentationSchema.safeParse(json(row.details));
  if (!parsed.success) throw conflict();
  const { format: _format, preparedHash, deliveredHash, ...receipt } = parsed.data;
  if (receipt.emissionId !== emissionId || receipt.deliveryId !== source.deliveryId ||
      preparedHash !== source.preparedHash || deliveredHash !== source.deliveredHash ||
      receipt.companyId !== activeScope.companyId || receipt.actorId !== activeScope.actorId ||
      receipt.recipientId !== activeScope.recipientId || receipt.presentedAt !== row.createdAt.toISOString() ||
      !receipt.candidateIds.every((v, i, ids) => allowed.has(v) && (!i || ids[i - 1] < v)) ||
      (candidateIds !== undefined && (receipt.candidateIds.length !== candidateIds.length ||
      !receipt.candidateIds.every((value, i) => value === candidateIds[i])))) throw conflict();
  return { ...receipt, id, status: ACTION };
}

/** Locks and verifies existing receipts only; a missing presentation is not an acknowledgement. */
export async function readVerifiedEconomicPresentation(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, emissionId: string) {
  const scope = await authorizedScope();
  if (!inputSchema.shape.emissionId.safeParse(emissionId).success) throw new ValidationError('Invalid economic emission ID');
  const source = await lockVerifiedEconomicDelivery(tx, emissionId, scope);
  const id = `${NAMESPACE}:${hashParts([NAMESPACE, emissionId])}`;
  const [existing] = await tx.$queryRaw<AuditLog[]>`SELECT * FROM "AuditLog" WHERE id = ${id} FOR SHARE`;
  return existing ? verifyPresentation(existing, id, emissionId, scope, source, new Set(source.candidateIds)) : null;
}

/** A sealed record of what was shown, not what the recipient read or accepted. */
export async function presentEconomicSuggestion(input: z.input<typeof inputSchema>) {
  const scope = await authorizedScope();
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError('Invalid economic suggestion presentation input');
  const { emissionId } = parsed.data;
  const candidateIds = [...parsed.data.candidateIds].sort();
  if (new Set(candidateIds).size !== candidateIds.length) {
    throw new ValidationError('Duplicate economic suggestion candidate IDs');
  }
  const id = `${NAMESPACE}:${hashParts([NAMESPACE, emissionId])}`;

  const transact = (activeScope: Scope, collision?: unknown) => db.$transaction(async tx => {
    const { candidateIds: delivered, ...source } = await lockVerifiedEconomicDelivery(tx, emissionId, activeScope);
    const allowed = new Set(delivered);
    if (!candidateIds.every(value => allowed.has(value))) {
      throw new ValidationError('Candidate IDs were not delivered for this emission');
    }

    const verify = (row: AuditLog) => verifyPresentation(row, id, emissionId, activeScope, source, allowed, candidateIds);

    const [existing] = await tx.$queryRaw<AuditLog[]>`SELECT * FROM "AuditLog" WHERE id = ${id} FOR SHARE`;
    if (existing) return verify(existing);
    if (collision !== undefined) throw collision;

    // Sign the original instant in details; createdAt itself is not HMAC-covered.
    const createdAt = new Date();
    const details = JSON.stringify(presentationSchema.parse({ format: 1, ...activeScope, ...source,
      emissionId, candidateIds, presentedAt: createdAt.toISOString() }));
    const auditWriterTx = {
      $executeRaw: tx.$executeRaw,
      $queryRaw: tx.$queryRaw,
      auditLog: {
        create: ({ data }: Prisma.AuditLogCreateArgs) => tx.auditLog.create({ data: { ...data, createdAt } }),
        update: tx.auditLog.update,
      },
    } as unknown as Prisma.TransactionClient;
    return verify(await createAuditLogWithRetry({ id, companyId: activeScope.companyId, userId: activeScope.actorId,
      entity: ENTITY, action: ACTION, entityId: emissionId, details }, auditWriterTx, 1));
  }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 10_000 });

  try {
    return await transact(scope);
  } catch (error) {
    if (!isIdCollision(error)) throw error;
    // The failed insert aborted its transaction. Reauthorize, relock and verify.
    return transact(await authorizedScope(), error);
  }
}
