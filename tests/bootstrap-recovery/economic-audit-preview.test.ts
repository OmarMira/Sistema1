import bcrypt from 'bcryptjs';
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST as preview } from '@/app/api/backup/restore/preview/route';
import { POST as download } from '@/app/api/backup/[filename]/route';
import { openPortableContainer } from '@/lib/backup-portable';
import { delegate, RESTORE_MODELS, validateRestoreSource, type Row, type Tables } from '@/lib/backup-validation';
import { computeAuditHash } from '@/lib/journal-hash';
import { COMPANY_ID, OPEN_CONTEXT, OWNER, OWNER_VERIFIED_AT, SOURCE_PASSWORD, companyRow, localText, makeSnapshot } from './helpers';

const io = vi.hoisted(() => ({
  session: vi.fn(), company: vi.fn(), member: vi.fn(), user: vi.fn(), owners: vi.fn(),
  transaction: vi.fn(), read: vi.fn(), config: vi.fn(), audit: vi.fn(),
}));
vi.mock('@/lib/sessions', () => ({ getSessionUserId: io.session }));
vi.mock('@/lib/backup-runtime-maintenance', () => ({
  acquireNormalOperation: () => ({ run: (work: () => unknown) => work(), release: () => {} }),
}));
vi.mock('@/lib/security/rate-limiter', () => ({
  checkRateLimit: () => ({ allowed: true, limit: 100, remaining: 99, resetAt: 0 }),
}));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));
vi.mock('@/lib/db', () => ({
  db: {
    company: { findUnique: io.company }, companyMember: { findUnique: io.member },
    user: { findUnique: io.user, findMany: io.owners },
  },
  withCompanyBackupTransaction: io.transaction,
}));
vi.mock('@/lib/backup-storage', () => ({ readBackupText: io.read, readCompanyConfig: io.config }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: io.audit }));

const filename = `${COMPANY_ID}_synthetic.json`;
const path = '/api/backup/restore/preview';
const context = { params: Promise.resolve({ filename }) };
const base = (pathname: string) => ({
  url: `http://localhost${pathname}`,
  headers: { 'x-company-id': COMPANY_ID },
});
function json(body: unknown, pathname = path) {
  const { url, headers } = base(pathname);
  return new NextRequest(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

const event = {
  id: 'synthetic-emission-row-id', companyId: COMPANY_ID, userId: OWNER.id,
  entity: 'EconomicSuggestionEmission', action: 'SYNTHETIC_SUGGESTION_EMITTED',
  entityId: 'synthetic-emission-subject-id', details: JSON.stringify({ private: 'synthetic-emission-detail' }),
  previousHash: null, createdAt: OWNER_VERIFIED_AT,
};
const emission = { ...event, hash: computeAuditHash(event) };
// Same action, different entity: the entity alone determines visibility.
const ordinary = { ...emission, id: 'ordinary-audit-id', entity: 'JournalEntry', entityId: 'ordinary-entry-id', hash: null };
const scope = 'database-only; runtime configuration and external assets are not written';
let snapshot: ReturnType<typeof makeSnapshot>;
let text: string;
let destination: Tables;

beforeEach(() => {
  vi.resetAllMocks();
  snapshot = makeSnapshot({ auditLogs: [emission, ordinary] });
  text = localText(snapshot);
  destination = { Company: [companyRow(COMPANY_ID, OPEN_CONTEXT.companyLegalName)], User: [OWNER] };
  io.session.mockResolvedValue('synthetic-member');
  io.company.mockResolvedValue({ isActive: true });
  io.member.mockResolvedValue({ id: 'synthetic-membership', role: 'company_admin' });
  io.user.mockResolvedValue({ platformRole: 'user' });
  io.config.mockReturnValue(null);
  io.read.mockReturnValue({ data: text, size: Buffer.byteLength(text) });
  io.transaction.mockImplementation(async (run) => run(Object.fromEntries(
    [...Object.values(RESTORE_MODELS), 'JournalChainHead'].map((model) => [
      delegate(model), { findMany: async () => destination[model] ?? [] },
    ]),
  )));
});

function expected(visibleAuditIds: string[], blockers: string[] = []) {
  const populatedIds: Record<string, string[]> = { company: [COMPANY_ID], users: [OWNER.id], auditLogs: visibleAuditIds };
  return {
    companyId: COMPANY_ID,
    checksum: snapshot.manifest.integrity!.digest,
    counts: { ...snapshot.manifest.recordCounts, auditLogs: visibleAuditIds.length },
    ids: Object.fromEntries(Object.keys(RESTORE_MODELS).map((section) => [section, populatedIds[section] ?? []])),
    blockers,
    scope,
  };
}

async function expectJson(response: Response, status: number, body: unknown) {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual(body);
}

describe('economic audit privacy in restore preview', () => {
  it.each(['filename', 'data'] as const)('returns the exact projected response for %s', async (input) => {
    const response = await preview(json(input === 'filename' ? { filename, data: 'ignored' } : { data: text }), context);
    await expectJson(response, 200, expected([ordinary.id]));
    if (input === 'filename') expect(io.read).toHaveBeenCalledExactlyOnceWith(filename);
    else expect(io.read).not.toHaveBeenCalled();
    expect(io.transaction).toHaveBeenCalledTimes(1);
  });

  it('keeps zero visible events as count 0 and an empty list', async () => {
    snapshot = makeSnapshot({ auditLogs: [emission] });
    await expectJson(await preview(json({ data: localText(snapshot) }), context), 200, expected([]));
  });

  it('preserves the ordinary preview, role bypass, and both fixed blockers', async () => {
    snapshot = makeSnapshot({ auditLogs: [ordinary] });
    io.user.mockResolvedValue({ platformRole: 'super_admin' });
    io.member.mockResolvedValue(null);
    io.config.mockReturnValue({ config: 'synthetic' });
    destination.Company[0].logo = '/synthetic-logo.png';
    await expectJson(await preview(json({ data: localText(snapshot) }), context), 200, expected([ordinary.id], [
      'RESTORE_FILES_REQUIRED: target company configuration differs; coordinated file recovery is not implemented',
      'RESTORE_ASSETS_REQUIRED: source/destination company logo bytes are not in v2',
    ]));
    expect(io.member).not.toHaveBeenCalled();
  });

  it.each(['employee', 'viewer', 'nonmember'])('denies %s before reading a snapshot', async (role) => {
    io.member.mockResolvedValue(role === 'nonmember' ? null : { id: 'synthetic-membership', role });
    await expectJson(await preview(json({ filename }), context), 403, { error: 'Forbidden', code: 'FORBIDDEN' });
    expect(io.read).not.toHaveBeenCalled();
    expect(io.transaction).not.toHaveBeenCalled();
  });

  it('requires a session', async () => {
    io.session.mockResolvedValue(null);
    await expectJson(await preview(json({ filename }), context), 401, { error: 'Unauthorized', code: 'UNAUTHORIZED' });
    expect(io.read).not.toHaveBeenCalled();
  });

  it('preserves filename precedence, invalid/name-not-found errors, and rejects non-text input', async () => {
    for (const invalid of [null, '', 'other-company_synthetic.json', `${COMPANY_ID}_../synthetic.json`, `${COMPANY_ID}_synthetic.backup`]) {
      await expectJson(await preview(json({ filename: invalid, data: text }), context), 400,
        { error: 'Invalid filename', code: 'INVALID_BACKUP_FILENAME' });
    }
    expect(io.read).not.toHaveBeenCalled();
    io.read.mockReturnValue(null);
    await expectJson(await preview(json({ filename }), context), 404,
      { error: 'Backup file not found', code: 'BACKUP_FILE_NOT_FOUND' });
    await expectJson(await preview(json({ data: snapshot }), context), 400, { error: 'data required' });
    expect(io.transaction).not.toHaveBeenCalled();
  });

  it('does not echo text from an unreadable stored snapshot', async () => {
    const corruptText = 'synthetic-emission-detail';
    io.read.mockReturnValue({ data: corruptText, size: Buffer.byteLength(corruptText) });
    await expectJson(await preview(json({ filename }), context), 400, { error: 'Invalid backup JSON' });
    expect(io.transaction).not.toHaveBeenCalled();
  });

  it('still checks the full audit rows during source and destination admission', async () => {
    const tampered = makeSnapshot({ auditLogs: [{ ...emission, details: 'changed after audit HMAC' }] });
    await expectJson(await preview(json({ data: localText(tampered) }), context), 400,
      { error: 'ValidationError: RESTORE_CHAIN: audit HMAC/key mismatch' });
    expect(io.transaction).not.toHaveBeenCalled();
    destination.AuditLog = [{ ...emission, companyId: 'other-synthetic-company' }];
    await expectJson(await preview(json({ filename }), context), 400,
      { error: 'ValidationError: RESTORE_ID_CONFLICT: AuditLog' });
    expect(io.audit).not.toHaveBeenCalled();
  });

  it('keeps stored rows and the actual owner-authorized encrypted download complete', async () => {
    const passwordHash = bcrypt.hashSync(SOURCE_PASSWORD, 4);
    io.user.mockImplementation(async ({ select }) => select.passwordHash ? { passwordHash } : { platformRole: 'user' });
    io.owners.mockResolvedValue([{
      ...OWNER, platformRole: 'super_admin', isActive: true, legacyUser: false,
      createdAt: new Date(OWNER_VERIFIED_AT), emailVerifiedAt: new Date(OWNER_VERIFIED_AT),
      companyMemberships: [{ companyId: COMPANY_ID }],
    }]);
    const downloadPath = `/api/backup/${filename}`;
    await expectJson(await download(json({ password: 'incorrect-synthetic-password' }, downloadPath), context), 400, {
      code: 'RECOVERY_PASSWORD_MISMATCH',
      error: 'RECOVERY_PASSWORD_MISMATCH: The password does not match the source owner account',
    });
    expect(io.audit).not.toHaveBeenCalled();
    const response = await download(json({ password: SOURCE_PASSWORD }, downloadPath), context);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.recoveryProtected).toBe(true);
    const encrypted = Buffer.from(body.data, 'base64').toString('utf8');
    expect(encrypted).not.toContain(emission.id);
    const { payload } = openPortableContainer(encrypted, SOURCE_PASSWORD, OPEN_CONTEXT);
    const fullRows: Row[] = [emission, ordinary];
    expect(payload.snapshot.data.auditLogs).toEqual(fullRows);
    expect(payload.snapshot.manifest.recordCounts.auditLogs).toBe(2);
    expect(validateRestoreSource(COMPANY_ID, text).tables.AuditLog).toEqual(fullRows);
  });
});
