import { createHash, timingSafeEqual } from 'node:crypto';
import { Prisma, type AuditLog } from '@prisma/client';
import { z } from 'zod';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/api-error';
import { createAuditLogWithRetry } from '@/lib/audit';
import { requireCompanyContext, requireCurrentUserId } from '@/lib/context-storage';
import { db } from '@/lib/db';
import { computeAuditHash } from '@/lib/journal-hash';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyRole } from '@/lib/rbac';
import { receiptSchema as preparedSchema } from './economic-prepared';

const ENTITY = 'EconomicSuggestionEmission';
const ACTION = 'DELIVERED';
const NAMESPACE = 'economic-suggestion-delivered:v1';
const CANDIDATE_NAMESPACE = 'economic-suggestion-candidate:v1';
const digest = z.string().length(64).regex(/^[a-f0-9]{64}$/);
const key = z.string().min(1).max(200).refine(value =>
  value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value));
const candidateIdsSchema = z.array(z.string().length(CANDIDATE_NAMESPACE.length + 65)
  .regex(/^economic-suggestion-candidate:v1:[a-f0-9]{64}$/));
const inputSchema = z.strictObject({ emissionId: key, candidateIds: candidateIdsSchema });
const deliverySchema = z.strictObject({
  format: z.literal(1), emissionId: key, preparedHash: digest,
  companyId: z.string(), actorId: z.string(), recipientId: z.string(),
  candidateIds: candidateIdsSchema, deliveredAt: z.iso.datetime({ precision: 3 }),
});

type Scope = { companyId: string; actorId: string; recipientId: string };
type Input = z.input<typeof inputSchema>;

function hashParts(parts: readonly (string | number)[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** Address a zero-based ordinal in the received PREPARED `candidates` array only. */
export function economicCandidateId(emissionId: string, ordinal: number): string {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new RangeError('Invalid economic candidate ordinal');
  return `${CANDIDATE_NAMESPACE}:${hashParts([CANDIDATE_NAMESPACE, emissionId, ordinal])}`;
}

async function authorizedScope(): Promise<Scope> {
  const { companyId } = requireCompanyContext();
  const actorId = requireCurrentUserId();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  return { companyId, actorId, recipientId: actorId };
}

function hasSeal(row: AuditLog): row is AuditLog & { hash: string; details: string } {
  return !!row.details && row.hash !== null && digest.safeParse(row.hash).success &&
    (row.previousHash === null || digest.safeParse(row.previousHash).success) &&
    timingSafeEqual(Buffer.from(row.hash, 'hex'), Buffer.from(computeAuditHash(row), 'hex'));
}

function json(details: string): unknown {
  try { return JSON.parse(details); } catch { return undefined; }
}

function matchesScope(details: Scope, scope: Scope) {
  return details.companyId === scope.companyId && details.actorId === scope.actorId &&
    details.recipientId === scope.recipientId;
}

async function lockSource(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, emissionId: string, scope: Scope) {
  // SHARE holds the validated row unchanged through sealing, but lets concurrent
  // acknowledgements contend on the persisted receipt PK (and normal audit lock).
  const [row] = await tx.$queryRaw<AuditLog[]>`
    SELECT * FROM "AuditLog"
    WHERE id = ${emissionId} AND "companyId" = ${scope.companyId} AND "userId" = ${scope.actorId}
    FOR SHARE`;
  const notFound = () => new NotFoundError('Economic suggestion emission not found');
  if (!row || row.id !== emissionId || row.entity !== ENTITY || row.action !== 'PREPARED' ||
      !/^economic-suggestion-prepared:v1:[a-f0-9]{64}$/.test(row.id) || !hasSeal(row)) throw notFound();
  const parsed = preparedSchema.safeParse(json(row.details));
  if (!parsed.success || !matchesScope(parsed.data, scope) || !key.safeParse(parsed.data.movementId).success ||
      parsed.data.movementId !== row.entityId ||
      parsed.data.suggestion.movement.transactionId !== row.entityId) throw notFound();
  return { hash: row.hash, candidates: parsed.data.suggestion.candidates };
}

function verifiedDelivery(row: AuditLog, id: string, scope: Scope, emissionId: string,
  sourceHash: string, requested: string[], allowed: Set<string>) {
  const conflict = () => new ConflictError('Economic suggestion acknowledgement does not match a verified receipt');
  if (row.id !== id || row.companyId !== scope.companyId || row.userId !== scope.actorId ||
      row.entity !== ENTITY || row.action !== ACTION || row.entityId !== emissionId || !hasSeal(row)) throw conflict();
  const parsed = deliverySchema.safeParse(json(row.details));
  if (!parsed.success) throw conflict();
  const { candidateIds, deliveredAt, preparedHash, format: _format, ...binding } = parsed.data;
  if (binding.emissionId !== emissionId || !matchesScope(binding, scope) || preparedHash !== sourceHash ||
      deliveredAt !== row.createdAt.toISOString() ||
      !candidateIds.every((value, i) => allowed.has(value) && (i === 0 || candidateIds[i - 1] < value)) ||
      candidateIds.length !== requested.length || !candidateIds.every((value, i) => value === requested[i])) throw conflict();
  return { ...binding, id, status: ACTION, candidateIds, deliveredAt };
}

function isIdCollision(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' &&
    Array.isArray(error.meta?.target) && error.meta.target.length === 1 && error.meta.target[0] === 'id';
}

// Internal primitives shared with PRESENTED; the DELIVERED write path is unchanged.
export { authorizedScope, candidateIdsSchema, deliverySchema, digest, hasSeal, hashParts, isIdCollision, json };

/** Read and hold both sources in the presentation transaction, in delivery lock order. */
export async function lockVerifiedEconomicDelivery(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>, emissionId: string, scope: Scope,
) {
  const prepared = await lockSource(tx, emissionId, scope);
  const id = `${NAMESPACE}:${hashParts([NAMESPACE, emissionId])}`;
  const [row] = await tx.$queryRaw<AuditLog[]>`SELECT * FROM "AuditLog" WHERE id = ${id} FOR SHARE`;
  if (!row) throw new NotFoundError('Economic suggestion delivery not found');
  const allowed = new Set(prepared.candidates.map((_, ordinal) => economicCandidateId(emissionId, ordinal)));
  // Use the stored set as the expectation, not the requested presentation
  // subset. The unchanged verifier still checks metadata, seal and membership.
  const snapshot = deliverySchema.safeParse(row.details === null ? undefined : json(row.details));
  const receipt = verifiedDelivery(row, id, scope, emissionId, prepared.hash,
    snapshot.success ? snapshot.data.candidateIds : [], allowed);
  return { deliveryId: receipt.id, deliveredHash: digest.parse(row.hash),
    preparedHash: prepared.hash, candidateIds: receipt.candidateIds };
}

/** Internal recipient acknowledgement only; uses the sealed snapshot, not live suggestions. */
export async function acknowledgeEconomicSuggestion(input: Input) {
  const scope = await authorizedScope();
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError('Invalid economic suggestion acknowledgement input');
  const { emissionId } = parsed.data;
  const candidateIds = [...parsed.data.candidateIds].sort();
  if (new Set(candidateIds).size !== candidateIds.length) {
    throw new ValidationError('Duplicate economic suggestion candidate IDs');
  }
  const id = `${NAMESPACE}:${hashParts([NAMESPACE, emissionId])}`;
  const transact = (activeScope: Scope, collision?: unknown) => db.$transaction(async tx => {
    const source = await lockSource(tx, emissionId, activeScope);
    const allowed = new Set(source.candidates.map((_, ordinal) => economicCandidateId(emissionId, ordinal)));
    if (!candidateIds.every(value => allowed.has(value))) {
      throw new ValidationError('Candidate IDs do not belong to this prepared emission');
    }
    const [existing] = await tx.$queryRaw<AuditLog[]>`SELECT * FROM "AuditLog" WHERE id = ${id} FOR SHARE`;
    const verify = (row: AuditLog) => verifiedDelivery(row, id, activeScope, emissionId, source.hash, candidateIds, allowed);
    if (existing) return verify(existing);
    if (collision !== undefined) throw collision;

    // Supply the same server instant to the signed payload and the actual
    // insert: the audit HMAC does not directly cover createdAt, and relying on
    // Prisma's independent default can produce a different timestamp.
    const createdAt = new Date();
    const details = JSON.stringify(deliverySchema.parse({ format: 1, ...activeScope, emissionId,
      preparedHash: source.hash, candidateIds, deliveredAt: createdAt.toISOString() }));
    // Adapt only the production writer's raw-query and audit delegate surface;
    // every operation still runs on the same locked transaction.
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
    // The transaction that lost the PK race is aborted. Reauthorize and verify
    // the committed winner and its locked source in a fresh transaction.
    return transact(await authorizedScope(), error);
  }
}
