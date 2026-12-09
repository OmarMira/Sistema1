import { Prisma, type AuditLog, type MemoryVersion } from '@prisma/client';
import { z } from 'zod';
import { ConflictError, NotFoundError, ValidationError } from '@/lib/api-error';
import { db } from '@/lib/db';
import { computeAuditHash } from '@/lib/journal-hash';
import { authorizedScope, deliverySchema, economicCandidateId, hasSeal, hashParts, json } from './economic-delivered';
import { receiptSchema } from './economic-prepared';
import { presentationSchema } from './economic-presented';

const entity = 'EconomicSuggestionEmission';
const inputSchema = z.strictObject({ emissionId: z.string() });
const preparedId = /^economic-suggestion-prepared:v1:[a-f0-9]{64}$/;
const boundedKey = z.string().min(1).max(200).refine(value =>
  value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value));
const unverifiable = { status: 'unverifiable' } as const;
const notFound = () => new NotFoundError('Economic suggestion emission not found');
const inconsistent = () => new ConflictError('Economic suggestion history contains an unverified acknowledgement');

type Scope = Awaited<ReturnType<typeof authorizedScope>>;
type Prepared = z.output<typeof receiptSchema>;
type HistoryTx = Pick<typeof db, '$queryRaw'>;

type Delivery = ReturnType<typeof verifyDelivery>;
type Presentation = ReturnType<typeof verifyPresentation>;

function matchesScope(receipt: Scope, scope: Scope) {
  return receipt.companyId === scope.companyId && receipt.actorId === scope.actorId && receipt.recipientId === scope.recipientId;
}

function stageId(namespace: string, emissionId: string) {
  return `${namespace}:${hashParts([namespace, emissionId])}`;
}

function verifyRow(row: AuditLog, id: string, action: string, emissionId: string, scope: Scope) {
  if (row.id !== id || row.companyId !== scope.companyId || row.userId !== scope.actorId ||
      row.entity !== entity || row.action !== action || row.entityId !== emissionId || !hasSeal(row)) throw inconsistent();
  return row;
}

function orderedSubset(ids: string[], allowed: ReadonlySet<string>) {
  return ids.every((value, i) => allowed.has(value) && (i === 0 || ids[i - 1] < value));
}

function verifyDelivery(row: AuditLog, id: string, scope: Scope, emissionId: string,
  preparedHash: string, allowed: ReadonlySet<string>) {
  const verified = verifyRow(row, id, 'DELIVERED', emissionId, scope);
  const parsed = deliverySchema.safeParse(json(verified.details));
  if (!parsed.success) throw inconsistent();
  const { format: _format, preparedHash: source, ...receipt } = parsed.data;
  if (!matchesScope(receipt, scope) || receipt.emissionId !== emissionId || source !== preparedHash ||
      receipt.deliveredAt !== row.createdAt.toISOString() || !orderedSubset(receipt.candidateIds, allowed)) throw inconsistent();
  return { hash: verified.hash, receipt: { ...receipt, id, status: 'DELIVERED' as const } };
}

function verifyPresentation(row: AuditLog, id: string, scope: Scope, emissionId: string,
  preparedHash: string, delivery: Delivery | undefined) {
  const verified = verifyRow(row, id, 'PRESENTED', emissionId, scope);
  const parsed = presentationSchema.safeParse(json(verified.details));
  if (!delivery || !parsed.success) throw inconsistent();
  const { format: _format, preparedHash: source, deliveredHash, ...receipt } = parsed.data;
  if (!matchesScope(receipt, scope) || receipt.emissionId !== emissionId || source !== preparedHash ||
      receipt.deliveryId !== delivery.receipt.id || deliveredHash !== delivery.hash ||
      receipt.presentedAt !== row.createdAt.toISOString() ||
      !orderedSubset(receipt.candidateIds, new Set(delivery.receipt.candidateIds))) throw inconsistent();
  return { ...receipt, id, status: 'PRESENTED' as const };
}

const instant = z.iso.datetime({ precision: 3 });
const lifecycleId = z.string().min(1).max(200).refine(value => value === value.trim());
const lifecycleFields = { format: z.literal(1), actorId: z.string().min(1), reason: z.string().min(1).max(2000) };
const correctionSchema = z.strictObject({ ...lifecycleFields, baseVersionId: lifecycleId, versionId: lifecycleId, correctedAt: instant });
const withdrawalFields = { ...lifecycleFields, explanationId: lifecycleId, bankAccountId: lifecycleId, withdrawnAt: instant };
const explanationWithdrawal = z.strictObject({ ...withdrawalFields, baseVersionId: lifecycleId });
const permissionWithdrawal = z.strictObject({ ...withdrawalFields, permissionId: lifecycleId,
  permissionVersionId: lifecycleId, explanationVersionId: lifecycleId });

type LifecycleEvent =
  | { action: 'CORRECTED'; id: string; explanationId: string; baseVersionId: string; versionId: string; correctedAt: string }
  | { action: 'EXPLANATION_WITHDRAWN'; id: string; explanationId: string; baseVersionId: string; withdrawnAt: string }
  | { action: 'PERMISSION_WITHDRAWN'; id: string; explanationId: string; explanationVersionId: string;
      permissionId: string; permissionVersionId: string; withdrawnAt: string };

type Correction = z.output<typeof correctionSchema>;
type VersionProof = Pick<MemoryVersion, 'id' | 'itemId' | 'versionNumber' | 'snapshot'>;
type SealedRow = AuditLog & { hash: string };
type ChainAnchor = Pick<SealedRow, 'id' | 'hash' | 'previousHash'>;
type Proven = ChainAnchor & { action: string };
type LifecycleStatus = 'VERIFIED' | 'INVALID' | 'INCOMPLETE';
const correctionSnapshot = z.object({ correction: correctionSchema.omit({ format: true }) });
const candidatePageSize = 128;
const maxCandidates = 10_000;
const lifecycleActions = new Set(['CORRECTED', 'EXPLANATION_WITHDRAWN', 'PERMISSION_WITHDRAWN']);
const linkBatchSize = 256;
const maxProofLinks = 10_000; // Per direction; the time budget is shared.
const proofBudgetMs = 8_000;

function verifiesCorrection(versions: ReadonlyMap<string, VersionProof>, explanationId: string, correction: Correction) {
  const { baseVersionId, versionId } = correction;
  const base = versions.get(baseVersionId);
  const corrected = versions.get(versionId);
  if (base?.itemId !== explanationId || corrected?.itemId !== explanationId ||
      corrected.versionNumber !== base.versionNumber + 1) return false;
  const snapshot = correctionSnapshot.safeParse(corrected.snapshot);
  if (!snapshot.success) return false;
  const binding = snapshot.data.correction;
  return binding.baseVersionId === baseVersionId && binding.versionId === versionId &&
    binding.actorId === correction.actorId && binding.correctedAt === correction.correctedAt && binding.reason === correction.reason;
}

async function correctionProofs(tx: HistoryTx, companyId: string, rows: SealedRow[]) {
  const corrections = new Map<string, Correction>();
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.action !== 'CORRECTED') continue;
    const parsed = correctionSchema.safeParse(json(row.details!));
    if (!parsed.success || parsed.data.actorId !== row.userId) continue;
    corrections.set(row.id, parsed.data);
    ids.add(parsed.data.baseVersionId);
    ids.add(parsed.data.versionId);
  }
  const proofs = ids.size ? await tx.$queryRaw<VersionProof[]>`
    SELECT v.id, v."itemId", v."versionNumber", v.snapshot FROM "MemoryVersion" v
    JOIN "MemoryItem" i ON i.id = v."itemId"
    WHERE i."companyId" = ${companyId} AND i.type = 'economic_explanation'
      AND i."sourceName" = 'economic_confirmation' AND v.id IN (${Prisma.join([...ids])})` : [];
  const versions = new Map(proofs.map(version => [version.id, version]));
  return (row: SealedRow) => {
    const correction = corrections.get(row.id);
    return correction && verifiesCorrection(versions, row.entityId!, correction) ? correction : undefined;
  };
}

function hasChainSeal(row: AuditLog): row is SealedRow {
  return row.details ? hasSeal(row) : row.hash === computeAuditHash(row);
}

// The bounded recursive lookup follows pointers, not table or timestamp order.
// LIMIT 2 detects ambiguity without materializing an arbitrary fan-out. The
// backwards direction additionally requires the already-proven child to be
// the only sealed successor of each predecessor (including batch boundaries).
async function readChainBatch(tx: HistoryTx, anchor: ChainAnchor, limit: number, backward: boolean, includeAnchor = false) {
  const edge = backward ? Prisma.sql`a.hash = w."previousHash"` : Prisma.sql`a."previousHash" = w.hash`;
  const fork = backward ? Prisma.sql`OR EXISTS (
      SELECT 1 FROM "AuditLog" sibling WHERE sibling."previousHash" = next.hash
        AND sibling.hash IS NOT NULL AND sibling.id <> w.id
    )` : Prisma.empty;
  const result = await tx.$queryRaw<Array<{ step: number; matches: number; id: string | null } & Omit<AuditLog, 'id'>>>`
    WITH RECURSIVE walk(step, id, hash, "previousHash", matches) AS (
      SELECT 0, ${anchor.id}::text, ${anchor.hash}::text, ${anchor.previousHash}::text, 1
      UNION ALL
      SELECT w.step + 1, next.id, next.hash, next."previousHash",
             CASE WHEN cardinality(neighbors.ids) > 1 ${fork} THEN 2 ELSE cardinality(neighbors.ids) END
      FROM walk w
      CROSS JOIN LATERAL (SELECT ARRAY(SELECT a.id FROM "AuditLog" a
        WHERE ${edge} AND a.hash IS NOT NULL LIMIT 2) AS ids) neighbors
      LEFT JOIN "AuditLog" next ON next.id = neighbors.ids[1] AND cardinality(neighbors.ids) = 1
      WHERE w.step < ${limit} AND w.matches = 1 ${backward ? Prisma.sql`AND w."previousHash" IS NOT NULL` : Prisma.empty}
    )
    SELECT w.step, w.matches, a.* FROM walk w LEFT JOIN "AuditLog" a ON a.id = w.id
    WHERE w.step > 0 ${includeAnchor ? Prisma.sql`OR w.step = 0` : Prisma.empty} ORDER BY w.step`;
  const rows: SealedRow[] = [];
  let stop: 'end' | 'invalid' | undefined;
  let cursor = anchor;
  for (const { step, matches, id, ...fields } of result) {
    if (matches === 0 && !backward) { stop = 'end'; break; }
    if (matches !== 1 || id === null) { stop = 'invalid'; break; }
    const row = { id, ...fields };
    // A seeded row is the walk's own start: only its seal can be checked here.
    const linked = step === 0 || (backward ? cursor.previousHash === row.hash : row.previousHash === cursor.hash);
    if (!hasChainSeal(row) || !linked) {
      stop = 'invalid';
      break;
    }
    rows.push(row);
    cursor = row;
  }
  if (backward && !cursor.previousHash && !stop) stop = 'end';
  return { rows, cursor, stop };
}

/** @internal Charge authenticated rows once, including across batch boundaries. */
export function countProofLinks(unmatched: Set<string>, ids: readonly string[], walked: number) {
  for (const id of ids) unmatched.delete(id);
  return walked + ids.length + unmatched.size;
}

async function readLifecycle(tx: HistoryTx, prepared: Prepared, source: SealedRow,
  events: LifecycleEvent[], deadline: number): Promise<LifecycleStatus> {
  const { suggestion, companyId } = prepared;
  const bankAccountId = suggestion.movement.bankAccountId;
  const supports = [...suggestion.candidates, ...suggestion.directionExclusions].flatMap(candidate => candidate.support);
  const versions = new Map<string, Set<string>>();
  const permissions = new Map<string, Set<string>>();
  const permissionKey = (permissionVersionId: string, explanationId: string, explanationVersionId: string) =>
    JSON.stringify([permissionVersionId, explanationId, explanationVersionId]);
  const mark = (index: Map<string, Set<string>>, item: string, version: string) => {
    const existing = index.get(item);
    if (existing) existing.add(version);
    else index.set(item, new Set([version]));
  };
  for (const { explanationId, explanationVersionId, permissions: grants } of supports) {
    mark(versions, explanationId, explanationVersionId);
    for (const grant of grants) mark(permissions, grant.permissionId,
      permissionKey(grant.permissionVersionId, explanationId, explanationVersionId));
  }
  if (!versions.size && !permissions.size) return 'VERIFIED';
  const targets = [...new Set([...versions.keys(), ...permissions.keys()])];
  const pending = new Set<string>();
  const preparedVersions = new Set([...versions.values()].flatMap(ids => [...ids]));
  let afterId: string | undefined;
  while (true) {
    if (performance.now() >= deadline) return 'INCOMPLETE';
    const page: Array<{ id: string }> = await tx.$queryRaw`
      SELECT id FROM "AuditLog" WHERE "companyId" = ${companyId} AND entity = ${entity}
        AND "entityId" IN (${Prisma.join(targets)}) ${afterId === undefined ? Prisma.empty : Prisma.sql`AND id > ${afterId}`}
      ORDER BY id ASC LIMIT ${candidatePageSize}`;
    for (const row of page) {
      if (pending.size === maxCandidates) return 'INCOMPLETE';
      pending.add(row.id);
    }
    if (page.length < candidatePageSize) break;
    afterId = page[page.length - 1].id;
  }
  const retired = new Set<string>();
  const superseded = new Map<string, Set<string>>();

  function project(row: SealedRow, correction: Correction | undefined) {
    const target = row.entityId!; // The scoped candidate query matched a non-null reference.
    const raw = json(row.details!);
    const id = row.id;
    switch (row.action) {
      case 'CORRECTED': {
        const known = versions.get(target);
        if (correction && known?.has(correction.baseVersionId) &&
            !superseded.get(target)?.has(correction.baseVersionId) && !known.has(correction.versionId) && !retired.has(target)) {
          const { baseVersionId, versionId, correctedAt } = correction;
          known.add(versionId);
          mark(superseded, target, baseVersionId);
          events.push({ action: row.action, id, explanationId: target, baseVersionId, versionId, correctedAt });
          return true;
        }
        break;
      }
      case 'EXPLANATION_WITHDRAWN': {
        const parsed = explanationWithdrawal.safeParse(raw);
        if (parsed.success && parsed.data.actorId === row.userId && parsed.data.explanationId === target &&
            parsed.data.bankAccountId === bankAccountId && versions.get(target)?.has(parsed.data.baseVersionId) &&
            !superseded.get(target)?.has(parsed.data.baseVersionId) && !retired.has(target)) {
          const { explanationId, baseVersionId, withdrawnAt } = parsed.data;
          retired.add(target);
          events.push({ action: row.action, id, explanationId, baseVersionId, withdrawnAt });
          return true;
        }
        break;
      }
      case 'PERMISSION_WITHDRAWN': {
        const parsed = permissionWithdrawal.safeParse(raw);
        if (parsed.success && parsed.data.actorId === row.userId && parsed.data.permissionId === target &&
            parsed.data.bankAccountId === bankAccountId && !retired.has(target)) {
          const { permissionId, permissionVersionId, explanationId, explanationVersionId, withdrawnAt } = parsed.data;
          if (permissions.get(target)?.has(permissionKey(permissionVersionId, explanationId, explanationVersionId))) {
            retired.add(target);
            events.push({ action: row.action, id, permissionId, permissionVersionId, explanationId, explanationVersionId, withdrawnAt });
            return true;
          }
        }
        break;
      }
    }
    return false;
  }

  // Keep only the pending candidate IDs and one batch of full audit rows / versions.
  // Foreign bridge rows are authenticated but never enter a receipt or event.
  let forwardLimited = false;
  let dismissed = 0;
  for (const backward of [false, true]) {
    if (!pending.size) break;
    let remaining = maxProofLinks;
    const unmatched = new Set<string>();
    // The proof direction never dictates the traversal: parents are always read
    // through the one indexed edge, and every walked link still has to pass
    // readChainBatch's HMAC, continuity and unique-edge checks.
    let anchor: ChainAnchor = source;
    let stopHash: string | undefined;
    let needed = Infinity;
    let connected = !backward;
    if (backward) {
      if (!source.previousHash) break;
      stopHash = source.previousHash;
      // Only establish which branch holds the ancestry, plus the row the
      // authenticated walk has to start from. No link is proven here.
      const probe = await tx.$queryRaw<Proven[]>`
        WITH RECURSIVE successors(id, hash, "previousHash", action) AS (
          SELECT a.id, a.hash, a."previousHash", a.action FROM "AuditLog" a
            WHERE a.id IN (${Prisma.join([...pending])}) AND a.hash IS NOT NULL
          UNION
          SELECT child.id, child.hash, child."previousHash", child.action
          FROM successors s CROSS JOIN LATERAL (SELECT c.id, c.hash, c."previousHash", c.action
            FROM "AuditLog" c WHERE c."previousHash" = s.hash AND c.hash IS NOT NULL LIMIT 2) child
          WHERE s.hash <> ${stopHash}
        )
        SELECT id, hash, "previousHash", action FROM successors LIMIT ${maxProofLinks + 1}`;
      if (performance.now() >= deadline) return 'INCOMPLETE';
      if (probe.length > maxProofLinks) return 'INCOMPLETE';
      if (!probe.some(row => row.hash === stopHash)) {
        // The branch is provably not ancestry, and a row that can never project
        // an event is not evidence: it must not hold the receipt pending while
        // the walk that would have reached it stays unaffordable.
        for (const row of probe) if (!lifecycleActions.has(row.action) && pending.delete(row.id)) dismissed++;
        break;
      }
      for (const row of probe) unmatched.add(row.id);
      // Order the proven path from the receipt's predecessor back to its oldest
      // row; the walk is seeded there and authenticates that exact path.
      const linked = new Map(probe.map(row => [row.hash, row] as const));
      const path: ChainAnchor[] = [];
      for (let hash: string | null = stopHash; hash && linked.has(hash) && path.length < maxProofLinks;) {
        const row: Proven = linked.get(hash)!;
        path.push(row);
        hash = row.previousHash;
      }
      anchor = path[path.length - 1];
      // Steps left before the receipt's predecessor: the walk must stop there and
      // never charge the receipt's own successors against the link budget.
      needed = path.length - 1;
      // Neither the receipt's predecessor nor any proven path row may be
      // ambiguous: one path-scoped scan, never one lookup per link.
      const ambiguous = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM "AuditLog" WHERE "previousHash" = ${stopHash} AND hash IS NOT NULL AND id <> ${source.id}
        UNION ALL SELECT hash AS id FROM "AuditLog"
          WHERE hash IS NOT NULL AND hash IN (${Prisma.join(path.map(row => row.hash))})
          GROUP BY hash HAVING count(*) > 1 LIMIT 1`;
      if (ambiguous.length) return 'INVALID';
    }
    while (remaining > 0 && (pending.size || !connected)) {
      if (performance.now() >= deadline) return 'INCOMPLETE';
      const batch = await readChainBatch(tx, anchor, Math.min(remaining, linkBatchSize, needed), false, backward);
      if (backward && countProofLinks(unmatched, batch.rows.map(row => row.id), maxProofLinks - remaining) > maxProofLinks) {
        return batch.stop === 'invalid' ? 'INVALID' : 'INCOMPLETE';
      }
      // Nothing past the receipt's predecessor belongs to the receipt's ancestry.
      const reached = stopHash === undefined ? -1 : batch.rows.findIndex(row => row.hash === stopHash);
      const walked = reached < 0 ? batch.rows : batch.rows.slice(0, reached + 1);
      const relevant = walked.filter(row => {
        if (!pending.delete(row.id)) return false;
        return row.action === 'PERMISSION_WITHDRAWN' ? permissions.has(row.entityId!) :
          (row.action === 'EXPLANATION_WITHDRAWN' || row.action === 'CORRECTED') && versions.has(row.entityId!);
      });
      const correction = await correctionProofs(tx, companyId, relevant);
      for (const row of relevant) {
        // An already-withdrawn item or permission cannot legitimately support the emission.
        if (!row.details || (backward ? row.action !== 'CORRECTED' || !correction(row) : !project(row, correction(row)))) {
          return 'INVALID';
        }
        if (backward) preparedVersions.delete(correction(row)!.versionId);
      }
      if (batch.stop === 'invalid') return 'INVALID';
      if (reached >= 0) connected = true;
      if (!pending.size && connected) return 'VERIFIED';
      if (backward && connected) break;
      if (batch.stop === 'end') break;
      remaining -= batch.rows.length;
      needed -= batch.rows.length - (backward ? 1 : 0);
      anchor = batch.cursor;
    }
    // A backward proof that stopped before the receipt stays unproven.
    if (!connected) return 'INCOMPLETE';
    if (!backward && remaining === 0) forwardLimited = true;
  }
  if (performance.now() >= deadline || (pending.size && forwardLimited)) return 'INCOMPLETE';
  // A disconnected row is not evidence. A corrected version in the sealed
  // receipt, however, still needs its own pre-emission correction proof.
  if ((pending.size || dismissed) && preparedVersions.size) {
    const missing = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "MemoryVersion" WHERE id IN (${Prisma.join([...preparedVersions])})
        AND "versionNumber" > 1 LIMIT 1`;
    if (missing.length) return 'INVALID';
  }
  return 'VERIFIED';
}

/** Internal, recipient-only read of one sealed emission; never refreshes its contents. */
export async function readEconomicSuggestionHistory(input: z.input<typeof inputSchema>) {
  const scope = await authorizedScope();
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError('Invalid economic suggestion history input');
  const { emissionId } = parsed.data;
  if (!preparedId.test(emissionId)) throw notFound();
  const events: LifecycleEvent[] = [];
  let receipts: Awaited<ReturnType<typeof readReceipts>> | undefined;
  let deadline = Infinity;
  try {
    return await db.$transaction(async tx => {
      deadline = performance.now() + proofBudgetMs;
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const { snapshot, source, result } = await readReceipts(tx);
      receipts = { snapshot, source, result };
      // Leave headroom under the unchanged interactive transaction timeout.
      await tx.$executeRaw`SET LOCAL statement_timeout = '1500ms'`;
      const status = await readLifecycle(tx, snapshot, source, events, deadline);
      return { ...result, lifecycle: { status, events } };
    }, { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 10_000 });
  } catch (err) {
    // A cancelled proof statement aborts the transaction. Return only evidence
    // already acquired in that snapshot, after Prisma has rolled it back.
    if (receipts && err instanceof Prisma.PrismaClientKnownRequestError &&
        ((err.code === 'P2010' && err.meta?.code === '57014') || (err.code === 'P2028' && performance.now() >= deadline))) {
      return { ...receipts.result, lifecycle: { status: 'INCOMPLETE' as const, events } };
    }
    throw err;
  }

  async function readReceipts(tx: HistoryTx & Pick<typeof db, 'auditLog'>) {
    const row = await tx.auditLog.findFirst({ where: { id: emissionId, entity, action: 'PREPARED',
      companyId: scope.companyId, userId: scope.actorId } });
    if (!row || !hasSeal(row)) throw notFound();
    const decoded = receiptSchema.safeParse(json(row.details));
    if (!decoded.success || !matchesScope(decoded.data, scope)) throw notFound();
    const { format: _format, requestFingerprint: _fingerprint, ...prepared } = decoded.data;
    const { movementId, suggestion } = prepared;
    if (!boundedKey.safeParse(movementId).success || movementId !== row.entityId ||
        movementId !== suggestion.movement.transactionId) throw notFound();

    // Same ownership invariant as PREPARED replay: check the current movement
    // chain and the original signed account, not equality of live content.
    const [movement] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT t.id FROM "BankTransaction" t
        JOIN "BankStatement" s ON s.id = t."statementId"
        JOIN "BankAccount" a ON a.id = s."bankAccountId"
       WHERE t.id = ${movementId} AND a."companyId" = ${scope.companyId}
         AND s."companyId" = ${scope.companyId}
         AND (t."companyId" IS NULL OR t."companyId" = ${scope.companyId})
         AND EXISTS (SELECT 1 FROM "BankAccount" original
                      WHERE original.id = ${suggestion.movement.bankAccountId}
                        AND original."companyId" = ${scope.companyId})`;
    if (!movement) throw notFound();

    const candidateIds = suggestion.candidates.map((_, i) => economicCandidateId(emissionId, i));
    const deliveryId = stageId('economic-suggestion-delivered:v1', emissionId);
    const presentationId = stageId('economic-suggestion-presented:v1', emissionId);
    const acknowledgements = await tx.auditLog.findMany({ where: { companyId: scope.companyId, OR: [
      { id: { in: [deliveryId, presentationId] } },
      { userId: scope.actorId, entity, entityId: emissionId, action: { in: ['DELIVERED', 'PRESENTED'] } },
    ] }, take: 3 });
    if (acknowledgements.some(ack => ack.id !== deliveryId && ack.id !== presentationId)) throw inconsistent();
    const deliveryRow = acknowledgements.find(ack => ack.id === deliveryId);
    const presentationRow = acknowledgements.find(ack => ack.id === presentationId);
    const delivered = deliveryRow && verifyDelivery(deliveryRow, deliveryId, scope, emissionId, row.hash, new Set(candidateIds));
    const presented: Presentation | undefined = presentationRow &&
      verifyPresentation(presentationRow, presentationId, scope, emissionId, row.hash, delivered);
    const result = {
      prepared: { ...prepared, id: emissionId, status: 'PREPARED' as const, candidateIds,
        preparedAt: unverifiable, retryKey: unverifiable },
      delivery: delivered ? { status: 'delivered' as const, receipt: delivered.receipt } : { status: 'absent' as const },
      // Coverage concerns receipt membership only: it says nothing about reading or acceptance.
      presentation: presented && delivered ? {
        status: presented.candidateIds.length < delivered.receipt.candidateIds.length ? 'partial' as const : 'presented' as const,
        coverageOfPrepared: presented.candidateIds.length < candidateIds.length ? 'partial' as const : 'full' as const,
        receipt: presented,
      } : { status: 'absent' as const },
    };
    return { result, snapshot: decoded.data, source: row };
  }
}
