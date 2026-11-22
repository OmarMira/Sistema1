import { createHash } from 'node:crypto';
import { Prisma, type AuditLog } from '@prisma/client';
import { z } from 'zod';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/api-error';
import { createAuditLogWithRetry } from '@/lib/audit';
import { requireCompanyContext, requireCurrentUserId } from '@/lib/context-storage';
import { db } from '@/lib/db';
import { computeAuditHash } from '@/lib/journal-hash';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { requireCompanyRole } from '@/lib/rbac';
import { suggestEconomicMeaning } from './economic-explanation';

const ENTITY = 'EconomicSuggestionEmission';
const ACTION = 'PREPARED';
const NAMESPACE = 'economic-suggestion-prepared:v1';
const boundedKey = z.string().min(1).max(200).refine(value =>
  value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value));
const inputSchema = z.strictObject({ movementId: boundedKey, retryKey: boundedKey });

// This is the stored v1 format, independent of future changes to the suggestion engine.
const text = z.string();
const direction = z.enum(['debit', 'credit']);
const evidence = z.strictObject({ transactionId: text, statementId: text, date: text,
  description: text, amount: text, direction: z.enum(['debit', 'credit', 'neutral']) });
const support = z.strictObject({ explanationId: text, explanationVersionId: text,
  evidence: z.array(evidence), permissions: z.array(z.strictObject({ permissionId: text, permissionVersionId: text })) });
const alternative = z.strictObject({ explanation: text, support: z.array(support) });
const suggestionFields = {
  movement: evidence.extend({ bankAccountId: text.min(1), currency: text }),
  candidates: z.array(alternative),
  directionExclusions: z.array(alternative.extend({ permittedDirection: direction })),
};
const suggestion = z.discriminatedUnion('status', [
  z.strictObject({ ...suggestionFields, status: z.literal('suggested'), reason: z.literal('exact_match') }),
  z.strictObject({ ...suggestionFields, status: z.literal('excluded'), reason: z.literal('opposite_direction') }),
  z.strictObject({ ...suggestionFields, status: z.literal('pending'), reason: z.enum(['conflict', 'already_confirmed', 'no_exact_match']) }),
]);
const digest = /^[a-f0-9]{64}$/;
export const receiptSchema = z.strictObject({
  format: z.literal(1), companyId: text, actorId: text, recipientId: text, movementId: text,
  requestFingerprint: text.regex(digest), suggestion,
});

type Request = z.input<typeof inputSchema>;
type StoredReceipt = z.output<typeof receiptSchema>;
type ReceiptRequest = Omit<StoredReceipt, 'format' | 'suggestion'>;

function hashParts(parts: readonly string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

async function authorizedScope() {
  const { companyId } = requireCompanyContext();
  const actorId = requireCurrentUserId();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  return { companyId, actorId, recipientId: actorId };
}

function verifiedReceipt(row: AuditLog, id: string, request: ReceiptRequest) {
  const conflict = () => new ConflictError('Retry key does not identify a verified receipt for this request');
  if (row.id !== id || row.companyId !== request.companyId || row.userId !== request.actorId ||
      row.entity !== ENTITY || row.action !== ACTION || row.entityId !== request.movementId || !row.details ||
      !row.hash || (row.previousHash !== null && !digest.test(row.previousHash)) ||
      row.hash !== computeAuditHash(row)) throw conflict();

  let raw: unknown;
  try { raw = JSON.parse(row.details); } catch { throw conflict(); }
  const decoded = receiptSchema.safeParse(raw);
  if (!decoded.success) throw conflict();
  const { companyId, actorId, recipientId, movementId, requestFingerprint, suggestion } = decoded.data;
  if (companyId !== request.companyId || actorId !== request.actorId || recipientId !== request.recipientId ||
      movementId !== request.movementId || requestFingerprint !== request.requestFingerprint ||
      suggestion.movement.transactionId !== movementId) throw conflict();

  return { id, status: ACTION, companyId, actorId, recipientId, movementId, suggestion };
}

async function replay(row: AuditLog, id: string, request: ReceiptRequest) {
  const receipt = verifiedReceipt(row, id, request);
  // Recheck tenant ownership only; do not read the current suggestion or refresh
  // any of the original evidence. Check both the live chain and the stored account.
  const [movement] = await db.$queryRaw<Array<{ id: string }>>`
    SELECT t.id FROM "BankTransaction" t
      JOIN "BankStatement" s ON s.id = t."statementId"
      JOIN "BankAccount" a ON a.id = s."bankAccountId"
     WHERE t.id = ${request.movementId} AND a."companyId" = ${request.companyId}
       AND s."companyId" = ${request.companyId}
       AND (t."companyId" IS NULL OR t."companyId" = ${request.companyId})
       AND EXISTS (SELECT 1 FROM "BankAccount" original
                    WHERE original.id = ${receipt.suggestion.movement.bankAccountId}
                      AND original."companyId" = ${request.companyId})`;
  if (!movement) throw new NotFoundError('Movement not found');
  return receipt;
}

/** Internal preparation only: no delivery, accounting mutation or client-supplied content. */
export async function prepareEconomicSuggestion(input: Request) {
  const scope = await authorizedScope();
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError('Invalid economic suggestion preparation input');
  const { movementId, retryKey } = parsed.data;
  const keyParts = [NAMESPACE, scope.companyId, scope.actorId, scope.recipientId, retryKey];
  // Intentionally omit movementId from the PK so reuse for another movement collides.
  const id = `${NAMESPACE}:${hashParts(['key', ...keyParts])}`;
  const request = { ...scope, movementId, requestFingerprint: hashParts(['request', ...keyParts, movementId]) };
  const existing = await db.auditLog.findUnique({ where: { id } });
  if (existing) return replay(existing, id, request);

  // The engine owns an independent read-only transaction. Finish it before
  // acquiring the global audit lock; the writer's transaction only seals the row.
  const snapshot = await suggestEconomicMeaning({ transactionId: movementId });
  const details = JSON.stringify(receiptSchema.parse({ format: 1, ...request, suggestion: snapshot }));
  let row: AuditLog;
  try {
    row = await createAuditLogWithRetry({ id, companyId: scope.companyId, userId: scope.actorId,
      action: ACTION, entity: ENTITY, entityId: movementId, details }, undefined, 1);
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002' ||
        !Array.isArray(error.meta?.target) || error.meta.target.length !== 1 || error.meta.target[0] !== 'id') throw error;
    // The losing transaction is aborted. Reauthorize and read the committed
    // winner outside it, never treating P2002 itself as proof of idempotency.
    await authorizedScope();
    const winner = await db.auditLog.findUnique({ where: { id } });
    if (!winner) throw error;
    return replay(winner, id, request);
  }
  return verifiedReceipt(row, id, request);
}