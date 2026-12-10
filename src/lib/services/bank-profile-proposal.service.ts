import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Prisma } from '@prisma/client';
import { db } from '@/lib/db';
import { BankProfileConfigSchema, type BankProfileTyped } from '@/lib/bank-profile-schema';
import { invalidateProfileCache } from '@/lib/bank-profile-service';
import { createAuditLogWithRetry } from '@/lib/audit';

const ACTION = 'bank_profile_proposal';
const proposalSchema = z.object({
  companyId: z.string().trim().min(1),
  statementDigest: z.string().regex(/^[a-f0-9]{64}$/),
  bankId: z.string().trim().min(1),
  bankName: z.string().trim().min(1),
  fingerprints: z.array(z.string().trim().min(1)).min(1),
  config: BankProfileConfigSchema,
  priorProfileDigest: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
}).strict();
type Proposal = z.infer<typeof proposalSchema>;
type ProfileSnapshot = {
  id: string; bankName: string; fingerprints: string; config: string;
  isActive: boolean; requiresReview: boolean;
};

// JSONB does not preserve object key order, so bind the decision to a canonical
// representation rather than the incidental ordering returned by PostgreSQL.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value)).digest('hex');
}
function snapshot(profile: ProfileSnapshot | null): ProfileSnapshot | null {
  if (!profile) return null;
  return { id: profile.id, bankName: profile.bankName, fingerprints: profile.fingerprints,
    config: profile.config, isActive: profile.isActive, requiresReview: profile.requiresReview };
}

/** Record only the structured proposal and the document digest, never its text. */
export async function createBankProfileProposal(input: {
  companyId: string; userId: string; statementDigest: string; proposal: BankProfileTyped;
}): Promise<{ approvalId: string; digest: string }> {
  if (!input.userId.trim()) throw new Error('Missing proposal requester');
  const { proposal } = input;
  const candidate = proposalSchema.parse({
    companyId: input.companyId, statementDigest: input.statementDigest, bankId: proposal.bankId,
    bankName: proposal.bankName, fingerprints: proposal.fingerprints,
    config: proposal.config, priorProfileDigest: null,
  });
  const existing = await db.bankProfile.findUnique({
    where: { bankId_companyId: { bankId: candidate.bankId, companyId: candidate.companyId } },
  });
  const prior = snapshot(existing);
  const payload: Proposal = { ...candidate, priorProfileDigest: prior ? digest(prior) : null };
  const row = await db.pendingApproval.create({ data: {
    companyId: payload.companyId, requestedBy: input.userId, action: ACTION,
    status: 'pending', payload: payload as Prisma.InputJsonValue,
  } });
  return { approvalId: row.id, digest: digest(payload) };
}

/** Return exactly what the reviewer must inspect; the caller authorizes access. */
export async function getBankProfileProposal(input: { companyId: string; approvalId: string }): Promise<
  { status: 'OK'; digest: string; proposal: Proposal } | { status: 'NOT_FOUND' | 'INVALID_PROPOSAL' }
> {
  if (!input.companyId.trim() || !input.approvalId.trim()) return { status: 'NOT_FOUND' };
  const row = await db.pendingApproval.findFirst({ where: {
    id: input.approvalId, companyId: input.companyId, action: ACTION, status: 'pending',
  } });
  if (!row) return { status: 'NOT_FOUND' };
  const parsed = proposalSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.companyId !== input.companyId || canonical(parsed.data) !== canonical(row.payload)) {
    return { status: 'INVALID_PROPOSAL' };
  }
  return { status: 'OK', digest: digest(row.payload), proposal: parsed.data };
}

/** Resolve an immutable parsing snapshot only for the reviewed PDF and tenant. */
export async function resolveApprovedBankProfile(input: {
  companyId: string; approvalId: string; statementDigest: string;
}): Promise<BankProfileTyped | null> {
  if (!input.companyId.trim() || !input.approvalId.trim() || !/^[a-f0-9]{64}$/.test(input.statementDigest)) return null;
  const row = await db.pendingApproval.findFirst({ where: {
    id: input.approvalId, companyId: input.companyId, action: ACTION, status: 'accepted',
  } });
  if (!row || row.companyId !== input.companyId || row.action !== ACTION || row.status !== 'accepted') return null;
  const parsed = proposalSchema.safeParse(row.payload);
  if (!parsed.success || parsed.data.companyId !== input.companyId || parsed.data.statementDigest !== input.statementDigest
    || canonical(parsed.data) !== canonical(row.payload)) return null;
  const candidate = parsed.data;
  const profile = await db.bankProfile.findUnique({ where: {
    bankId_companyId: { bankId: candidate.bankId, companyId: input.companyId },
  } });
  if (!profile || profile.companyId !== input.companyId || !profile.isActive || profile.requiresReview
    || profile.bankName !== candidate.bankName) return null;
  try {
    const config = BankProfileConfigSchema.parse(JSON.parse(profile.config));
    const fingerprints = z.array(z.string()).parse(JSON.parse(profile.fingerprints));
    if (canonical(config) !== canonical(candidate.config) || canonical(fingerprints) !== canonical(candidate.fingerprints)) return null;
    return { id: profile.id, bankId: profile.bankId, bankName: profile.bankName, fingerprints,
      config, isActive: true, requiresReview: false, createdAt: profile.createdAt, updatedAt: profile.updatedAt };
  } catch {
    return null;
  }
}

type DecisionResult = { status: 'ACCEPTED' | 'REJECTED' | 'NOT_FOUND' | 'NOT_PENDING' | 'STALE_PROPOSAL' | 'STALE_PROFILE' | 'INVALID_INPUT' };
class StaleProfileError extends Error {}

/** The caller must enforce company role and entitlement before invoking this. */
export async function decideBankProfileProposal(input: {
  companyId: string; userId: string; approvalId: string; digest: string; decision: 'accept' | 'reject';
}): Promise<DecisionResult> {
  if (!input.companyId.trim() || !input.userId.trim() || !input.approvalId.trim() || !/^[a-f0-9]{64}$/.test(input.digest)
    || (input.decision !== 'accept' && input.decision !== 'reject')) return { status: 'INVALID_INPUT' };
  let bankId: string | undefined;
  let result: DecisionResult;
  try {
    result = await db.$transaction(async (tx): Promise<DecisionResult> => {
      const row = await tx.pendingApproval.findFirst({ where: {
        id: input.approvalId, companyId: input.companyId, action: ACTION,
      } });
      if (!row) return { status: 'NOT_FOUND' };
      if (row.status !== 'pending') return { status: 'NOT_PENDING' };
      const parsed = proposalSchema.safeParse(row.payload);
      if (!parsed.success || parsed.data.companyId !== input.companyId
        || canonical(parsed.data) !== canonical(row.payload) || digest(row.payload) !== input.digest) {
        return { status: 'STALE_PROPOSAL' };
      }
      const payload = parsed.data;
      let current: ProfileSnapshot | null = null;
      if (input.decision === 'accept') {
        current = snapshot(await tx.bankProfile.findUnique({ where: {
          bankId_companyId: { bankId: payload.bankId, companyId: input.companyId },
        } }));
        if ((current ? digest(current) : null) !== payload.priorProfileDigest) return { status: 'STALE_PROFILE' };
      }
      // Compare both state and the exact stored JSON: a changed payload cannot
      // be consumed even if it changed after the read above.
      const consumed = await tx.pendingApproval.updateMany({ where: {
        id: row.id, companyId: input.companyId, action: ACTION, status: 'pending',
        payload: { equals: row.payload as Prisma.InputJsonValue },
      }, data: { status: input.decision === 'accept' ? 'accepted' : 'rejected' } });
      if (consumed.count !== 1) return { status: 'NOT_PENDING' };
      const auditDecision = () => createAuditLogWithRetry({
        companyId: input.companyId, userId: input.userId,
        action: input.decision === 'accept' ? 'BANK_PROFILE_APPROVED' : 'BANK_PROFILE_REJECTED',
        entity: 'PendingApproval', entityId: row.id,
        details: JSON.stringify({ proposalDigest: input.digest, bankId: payload.bankId }),
      }, tx as unknown as Prisma.TransactionClient, 1);
      if (input.decision === 'reject') {
        await auditDecision();
        return { status: 'REJECTED' };
      }
      const data = { bankName: payload.bankName, fingerprints: JSON.stringify(payload.fingerprints),
        config: JSON.stringify(payload.config), isActive: true, requiresReview: false };
      if (current) {
        const updated = await tx.bankProfile.updateMany({ where: {
          id: current.id, bankId: payload.bankId, companyId: input.companyId,
          bankName: current.bankName, fingerprints: current.fingerprints, config: current.config,
          isActive: current.isActive, requiresReview: current.requiresReview,
        }, data });
        // Throw inside the transaction so the consumed decision rolls back too.
        if (updated.count !== 1) throw new StaleProfileError();
      } else {
        try {
          await tx.bankProfile.create({ data: { companyId: input.companyId, bankId: payload.bankId, ...data } });
        } catch (error) {
          if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') throw new StaleProfileError();
          throw error;
        }
      }
      await auditDecision();
      bankId = payload.bankId;
      return { status: 'ACCEPTED' };
    });
  } catch (error) {
    if (error instanceof StaleProfileError) {
      return { status: 'STALE_PROFILE' };
    }
    throw error;
  }
  if (result.status === 'ACCEPTED' && bankId) invalidateProfileCache(bankId, input.companyId);
  return result;
}
