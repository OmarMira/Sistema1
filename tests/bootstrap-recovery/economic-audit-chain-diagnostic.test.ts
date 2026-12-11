import { createHash } from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/audit/chain-verify/route';
import { auditHistoryDigest, computeAuditHash, computeEntryHashV2, verifyAuditChain } from '@/lib/journal-hash';

type AuditRow = Parameters<typeof auditHistoryDigest>[0];
type JournalRow = Parameters<typeof computeEntryHashV2>[0] & { status: 'posted'; hashVersion: 'v2'; hash: string };
const COMPANY = 'company-chain';
const FOREIGN = 'company-other';
const ECONOMIC = 'EconomicSuggestionEmission';
const DATE = new Date('2026-01-05T10:00:00.000Z');
const state = vi.hoisted(() => ({
  audits: [] as AuditRow[],
  journals: [] as JournalRow[],
  head: null as { lastHash: string; lastEntryId: string } | null,
  provenance: [] as unknown[],
  platformRole: 'user',
  memberRole: 'company_admin' as string | null,
  userId: 'synthetic-user' as string | null,
  scans: 0,
}));

// Vitest 4's manual mock loader shares the dynamic import call stack. The
// route's parallel calls can look like a mock self-import and load real db.ts.
// Serialize entry into the real verifiers in this harness only; neither ACL,
// verifier implementation, recovery loader nor response projection is mocked.
vi.mock('@/lib/journal-hash', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/journal-hash')>();
  let previous = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = previous.then(work);
    previous = next.then(() => undefined, () => undefined);
    return next;
  }
  return { ...actual,
    verifyAuditChain: (...args: Parameters<typeof actual.verifyAuditChain>) => serial(() => actual.verifyAuditChain(...args)),
    verifyJournalChain: (...args: Parameters<typeof actual.verifyJournalChain>) => serial(() => actual.verifyJournalChain(...args)),
  };
});
vi.mock('@/lib/sessions', () => ({ getSessionUserId: async () => state.userId }));
vi.mock('@/lib/backup-runtime-maintenance', () => ({
  acquireNormalOperation: () => ({ run: <T>(work: () => T) => work(), release: () => {} }),
}));
vi.mock('@/lib/security/rate-limiter', () => ({ checkRateLimit: () => ({ allowed: true, limit: 10, remaining: 9, resetAt: 60 }) }));
vi.mock('@/lib/db', () => ({ db: {
  user: { findUnique: async () => ({ platformRole: state.platformRole }) },
  company: { findUnique: async () => ({ isActive: true }) },
  companyMember: { findUnique: async ({ where }: { where: { userId_companyId: { companyId: string } } }) =>
    where.userId_companyId.companyId === COMPANY && state.memberRole ? { id: 'member', role: state.memberRole } : null },
  auditLog: { findMany: async ({ select }: { select: Record<string, boolean> }) => {
    state.scans++;
    return state.audits.map(row => Object.fromEntries(Object.entries(row).filter(([key]) => select[key])));
  } },
  journalEntry: { findMany: async () => state.journals },
  journalChainHead: { findUnique: async () => state.head },
  $queryRawUnsafe: async () => state.provenance,
} }));

function row(id: string, fields: Partial<AuditRow> = {}): AuditRow {
  const payload = { id, companyId: COMPANY, userId: null, action: 'SYNTHETIC', entity: 'JournalEntry',
    entityId: `${id}-reference`, details: null, previousHash: null, createdAt: DATE, ...fields };
  return { ...payload, hash: 'hash' in fields ? fields.hash ?? null : computeAuditHash(payload) };
}

function economic(fields: Partial<AuditRow> = {}): AuditRow {
  // No reserved prefix assumption: indistinguishable from an ordinary ID by shape.
  return row('synthetic-row-001', { entity: ECONOMIC, entityId: 'synthetic-protected-reference',
    details: 'synthetic-private-details', ...fields });
}

function archive(entry: AuditRow, extra: { sealLess?: true; projectedUserId?: string } = {}) {
  const evidence = { id: entry.id, digest: auditHistoryDigest(entry), ...extra };
  const journalEvidence: unknown[] = [];
  state.provenance = [{ provenance: {
    schema: 2, auditEvidence: [evidence], journalEvidence,
    historyDigest: createHash('sha256').update(JSON.stringify({ audit: [evidence], journal: journalEvidence })).digest('hex'),
  } }];
}

function call(company = COMPANY) {
  return GET(new NextRequest(`http://localhost/api/audit/chain-verify?companyId=${company}`), { params: Promise.resolve({}) });
}

async function verdict() {
  const res = await call();
  expect(res.status).toBe(200);
  return res.json();
}

const hidden = { entryId: '(redacted)', entryDate: '', description: 'redacted', expectedHash: '<integrity>', actualHash: '<integrity>' };

beforeEach(() => {
  Object.assign(state, { audits: [], journals: [], head: null, provenance: [], scans: 0,
    platformRole: 'user', memberRole: 'company_admin', userId: 'synthetic-user' });
});

describe('chain-verify external audit diagnostics', () => {
  it.each([['anonymous', 401], ['viewer', 403], ['employee', 403], ['nonmember', 403], ['foreign company', 403]])(
    'rejects %s before reading chain data', async (actor, status) => {
      if (actor === 'anonymous') state.userId = null;
      if (actor === 'viewer' || actor === 'employee') state.memberRole = actor;
      if (actor === 'nonmember') state.memberRole = null;
      state.audits = [economic()];
      const res = await call(actor === 'foreign company' ? FOREIGN : COMPANY);
      expect(res.status).toBe(status);
      expect(await res.json()).not.toHaveProperty('audit');
      expect(state.scans).toBe(0);
    },
  );

  it.each(['company_admin', 'super_admin'])('redacts protected HMAC failures for %s, not for internal verification', async role => {
    if (role === 'super_admin') {
      state.platformRole = role;
      state.memberRole = null;
    }
    const entry = economic();
    state.audits = [{ ...entry, details: 'changed after signing' }];
    const internal = await verifyAuditChain();
    expect(internal.firstBreak).toMatchObject({ entryId: entry.id, actualHash: entry.hash });
    const external = (await verdict()).audit;
    expect(external).toEqual({ ...internal, firstBreak: hidden, companyRows: 1 });
    expect(state.audits).toEqual([{ ...entry, details: 'changed after signing' }]);
  });

  it('verifies original seals across companies and retains an ordinary neighbor diagnostic', async () => {
    const first = economic();
    const next = row('normal-neighbor', { entity: `${ECONOMIC}History`, previousHash: first.hash });
    const last = row('other-company', { companyId: FOREIGN, previousHash: next.hash });
    const journal = { id: 'journal-1', companyId: COMPANY, date: DATE, description: 'ordinary journal',
      reference: null, previousHash: null, lines: [], status: 'posted', hashVersion: 'v2' } as const;
    const journalHash = computeEntryHashV2({ ...journal, lines: [] });
    state.journals = [{ ...journal, lines: [], hash: journalHash }];
    state.head = { lastHash: journalHash, lastEntryId: journal.id };
    state.audits = [first, next, last];
    const valid = await verdict();
    expect(valid.audit).toEqual({ scope: 'global-audit-chain', valid: true, firstBreak: null,
      totalChecked: 3, members: 3, legacyRows: 0, companyRows: 2 });
    expect(valid.journal).toMatchObject({ valid: true, totalChecked: 1, firstBreak: null, headConsistent: true });

    state.audits[1] = { ...next, details: 'changed ordinary value' };
    const invalid = await verdict();
    expect(invalid.audit).toMatchObject({ valid: false, reasonCode: 'HASH_MISMATCH', firstBreak: {
      entryId: next.id, entryDate: '', description: `${next.entity}:${next.entityId}`,
      expectedHash: computeAuditHash(state.audits[1]), actualHash: next.hash,
    } });
  });

  it.each(['id', 'entityId', 'hash'] as const)('redacts an ordinary neighbor diagnostic that echoes protected %s', async field => {
    const protectedRow = economic();
    const neighbor = row('synthetic-neighbor', { [field === 'id' ? 'entityId' : field]: protectedRow[field],
      previousHash: protectedRow.hash });
    if (field === 'hash') {
      // Put the ordinary row first so duplicate-hash reporting selects it.
      state.audits = [neighbor, protectedRow];
    } else {
      state.audits = [protectedRow, { ...neighbor, details: 'changed' }];
    }
    expect((await verdict()).audit).toMatchObject({ valid: false,
      reasonCode: field === 'hash' ? 'DUPLICATE_MEMBER_HASH' : 'HASH_MISMATCH', firstBreak: hidden });
  });

  it('redacts a protected topology offender without changing the reason', async () => {
    state.audits = [row('normal-root'), economic()];
    expect((await verdict()).audit).toMatchObject({ valid: false, reasonCode: 'CHAIN_ROOT_COUNT', firstBreak: hidden });
  });

  it.each([false, true])('verifies archive evidence and redacts subsequent drift (seal-less=%s)', async sealLess => {
    const entry = economic({ hash: sealLess ? null : 'foreign-stored-seal' });
    archive(entry, sealLess ? { sealLess: true } : {});
    state.audits = [entry];
    expect((await verdict()).audit).toMatchObject({ valid: true, firstBreak: null, members: sealLess ? 0 : 1 });
    state.audits = [{ ...entry, details: 'changed after recovery' }];
    const internal = await verifyAuditChain({ companyId: COMPANY });
    expect(internal.firstBreak).toMatchObject({ entryId: entry.id, expectedHash: auditHistoryDigest(entry) });
    expect((await verdict()).audit).toEqual({ ...internal, firstBreak: hidden });
  });

  it('still verifies the archived attribution proof and redacts a protected failure', async () => {
    const entry = economic();
    archive(entry, { projectedUserId: 'unproven-original-actor' });
    state.audits = [entry];
    expect((await verdict()).audit).toMatchObject({ valid: false, reasonCode: 'ARCHIVE_ATTRIBUTION_MISMATCH', firstBreak: hidden });
  });

  it.each(['unknown', 'protected', 'ordinary', 'foreign'] as const)('handles missing archive membership with %s identity', async kind => {
    const entry = kind === 'ordinary' ? row('ordinary-archive-row') : kind === 'foreign' ?
      row('foreign-archive-row', { companyId: FOREIGN }) : economic();
    archive(entry);
    state.audits = kind === 'unknown' ? [] : [{ ...entry, hash: null }];
    const audit = (await verdict()).audit;
    expect(audit).toMatchObject({ valid: false, reasonCode: 'ARCHIVE_MEMBER_MISSING', firstBreak:
      kind === 'ordinary' ? { entryId: entry.id, entryDate: '', description: 'recovered audit member missing',
        expectedHash: '<archived member present>', actualHash: 'absent' } : kind === 'foreign' ?
        { entryId: '(outside the caller company)', entryDate: '', description: 'redacted (other tenant)',
          expectedHash: '<integrity>', actualHash: '<integrity>' } : hidden });
    expect((await verifyAuditChain({ companyId: COMPANY })).firstBreak?.entryId).toBe(entry.id);
  });

  it('applies the tenant boundary to ordinary seal-less archive drift', async () => {
    const entry = row('foreign-legacy', { companyId: FOREIGN, hash: null });
    archive(entry, { sealLess: true });
    state.audits = [{ ...entry, details: 'changed' }];
    expect((await verdict()).audit).toMatchObject({ valid: false, reasonCode: 'ARCHIVE_HASH_MISMATCH',
      firstBreak: { entryId: '(outside the caller company)', description: 'redacted (other tenant)' } });
  });
});
