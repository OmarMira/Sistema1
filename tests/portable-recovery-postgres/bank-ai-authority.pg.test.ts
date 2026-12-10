// All data is synthetic. The dedicated runner permits only a disposable Docker PostgreSQL database.
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import layout from '@/lib/bank-profiles/boa-standard.json';
import { createBankProfileProposal, decideBankProfileProposal, getBankProfileProposal, resolveApprovedBankProfile } from '@/lib/services/bank-profile-proposal.service';
import { getDailyTokenUsage, recordAiTokenUsage, reserveAiCall, settleAiCall } from '@/lib/ai-quota';

const now = new Date('2026-01-01T12:00:00Z');
const synthetic = () => `synthetic-${randomUUID()}`;
afterEach(() => vi.unstubAllEnvs());

describe('bank AI governance on disposable PostgreSQL', () => {
  it('serializes concurrent reservations and records existing in-flight usage', async () => {
    vi.stubEnv('AI_DISABLED', '0');
    vi.stubEnv('AI_DAILY_TOKEN_BUDGET', '100');
    const companyId = synthetic();
    const results = await Promise.allSettled([reserveAiCall(companyId, now), reserveAiCall(companyId, now)]);
    const accepted = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(accepted).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (accepted[0].status !== 'fulfilled' || rejected[0].status !== 'rejected') throw new Error('Unexpected result');
    expect(rejected[0].reason).toMatchObject({ code: 'AI_DAILY_BUDGET_EXCEEDED' });
    expect(await getDailyTokenUsage(companyId, now, true)).toBe(100);
    await recordAiTokenUsage(companyId, 7, now);
    await settleAiCall(accepted[0].value, 12);
    expect(await getDailyTokenUsage(companyId, now, true)).toBe(19);
    await expect(settleAiCall(accepted[0].value, 12)).rejects.toMatchObject({ code: 'AI_QUOTA_UNAVAILABLE' });
    expect(await getDailyTokenUsage(companyId, now, true)).toBe(19);
  });

  it('serializes concurrent accounting and retains capacity when usage is missing', async () => {
    vi.stubEnv('AI_DISABLED', '0');
    vi.stubEnv('AI_DAILY_TOKEN_BUDGET', '100');
    const companyId = synthetic();
    await Promise.all([recordAiTokenUsage(companyId, 4, now), recordAiTokenUsage(companyId, 7, now)]);
    expect(await getDailyTokenUsage(companyId, now, true)).toBe(11);
    const reservation = await reserveAiCall(companyId, now);
    await settleAiCall(reservation, 0);
    expect(await getDailyTokenUsage(companyId, now, true)).toBe(100);
    await expect(reserveAiCall(companyId, now)).rejects.toMatchObject({ code: 'AI_DAILY_BUDGET_EXCEEDED' });
  });

  it('rolls back both profile activation and proposal decision when audit insertion fails', async () => {
    const company = await db.company.create({ data: { legalName: synthetic(), entityType: 'BUSINESS', taxId: synthetic() } });
    const proposal = { bankId: synthetic(), bankName: 'Synthetic', fingerprints: ['synthetic-pattern'], config: layout, requiresReview: true, isActive: false, id: synthetic(), createdAt: now, updatedAt: now };
    const created = await createBankProfileProposal({ companyId: company.id, userId: synthetic(), statementDigest: 'a'.repeat(64), proposal });
    await db.$executeRaw`CREATE FUNCTION bank_ai_test_reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW."action" = 'BANK_PROFILE_APPROVED' THEN RAISE EXCEPTION 'synthetic audit failure'; END IF; RETURN NEW; END $$`;
    await db.$executeRaw`CREATE TRIGGER bank_ai_test_reject_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION bank_ai_test_reject_audit()`;
    try {
      await expect(decideBankProfileProposal({ companyId: company.id, userId: synthetic(), approvalId: created.approvalId, digest: created.digest, decision: 'accept' })).rejects.toThrow();
      expect(await getBankProfileProposal({ companyId: company.id, approvalId: created.approvalId })).toMatchObject({ status: 'OK', digest: created.digest });
      expect(await db.bankProfile.count({ where: { companyId: company.id, bankId: proposal.bankId } })).toBe(0);
      expect(await db.auditLog.count({ where: { companyId: company.id, action: 'BANK_PROFILE_APPROVED', entityId: created.approvalId } })).toBe(0);
    } finally {
      await db.$executeRaw`DROP TRIGGER bank_ai_test_reject_audit ON "AuditLog"`;
      await db.$executeRaw`DROP FUNCTION bank_ai_test_reject_audit()`;
    }
  });

  it('accepts a reviewed proposal once and binds it to its company and statement', async () => {
    const company = await db.company.create({ data: { legalName: synthetic(), entityType: 'BUSINESS', taxId: synthetic() } });
    const proposal = { bankId: synthetic(), bankName: 'Synthetic', fingerprints: ['synthetic-pattern'], config: layout, requiresReview: true, isActive: false, id: synthetic(), createdAt: now, updatedAt: now };
    const created = await createBankProfileProposal({ companyId: company.id, userId: synthetic(), statementDigest: 'a'.repeat(64), proposal });
    expect(await getBankProfileProposal({ companyId: synthetic(), approvalId: created.approvalId })).toEqual({ status: 'NOT_FOUND' });
    expect(await getBankProfileProposal({ companyId: company.id, approvalId: created.approvalId })).toMatchObject({ status: 'OK', digest: created.digest });
    const decision = { companyId: company.id, userId: synthetic(), approvalId: created.approvalId, digest: created.digest, decision: 'accept' as const };
    const outcomes = await Promise.all([decideBankProfileProposal(decision), decideBankProfileProposal(decision)]);
    expect(outcomes.map((x) => x.status).sort()).toEqual(['ACCEPTED', 'NOT_PENDING']);
    expect(await resolveApprovedBankProfile({ companyId: company.id, approvalId: created.approvalId, statementDigest: 'a'.repeat(64) })).toMatchObject({ bankId: proposal.bankId, isActive: true });
    expect(await resolveApprovedBankProfile({ companyId: company.id, approvalId: created.approvalId, statementDigest: 'b'.repeat(64) })).toBeNull();
    expect(await db.bankProfile.count({ where: { companyId: company.id, bankId: proposal.bankId } })).toBe(1);
    expect(await db.auditLog.count({ where: { companyId: company.id, action: 'BANK_PROFILE_APPROVED', entityId: created.approvalId } })).toBe(1);
  });
});
