import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const COMPANY_ID = 'company-ai-audit';
const RESERVED_ENTITY = 'EconomicSuggestionEmission';
const PRIVATE_MARKER = 'synthetic-private-';

type AuditRow = {
  id: string;
  companyId: string | null;
  userId: string | null;
  action: string;
  entity: string;
  entityId: string | null;
  details: string | null;
  createdAt: Date;
};

type AuditQuery = {
  where: { companyId: string; entity?: { not: string } };
  take: number;
  orderBy: { createdAt: 'asc' | 'desc' };
};

const state = vi.hoisted(() => ({
  audits: [] as AuditRow[],
  users: [] as Array<Record<string, unknown>>,
  auditQueries: [] as AuditQuery[],
  retrievedAudits: [] as AuditRow[],
  userQueries: [] as Array<Record<string, unknown>>,
  fetchBodies: [] as Array<Record<string, unknown>>,
  toolArgs: {} as Record<string, unknown>,
}));

vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({
  requireCompanyContext: () => ({ userId: 'user-actor', companyId: COMPANY_ID }),
}));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: async () => undefined }));
vi.mock('@/lib/ai-config', () => ({
  getAiConfig: async () => ({
    apiKey: 'synthetic-ai-key-not-a-credential',
    baseUrl: 'https://ai.invalid',
    model: 'synthetic-model',
  }),
}));
vi.mock('@/lib/ai-quota', () => ({
  assertAiCallAllowed: async () => undefined,
  reserveAiCall: async () => ({}),
  settleAiCall: async () => undefined,
  extractTotalTokens: () => undefined,
}));
vi.mock('@/lib/config-loader', () => ({ readJsonConfig: async () => ({}) }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: async () => undefined }));
vi.mock('@/lib/db', () => ({
  db: {
    auditLog: {
      findMany: async (query: AuditQuery) => {
        state.auditQueries.push(query);
        const { where, take, orderBy } = query;
        // Model the Prisma query boundary: filter and order before taking the page.
        const rows = state.audits
          .filter((row) => row.companyId === where.companyId && row.entity !== where.entity?.not)
          .sort((a, b) => (orderBy.createdAt === 'desc' ? -1 : 1) * (a.createdAt.getTime() - b.createdAt.getTime()))
          .slice(0, take)
          .map((row) => ({ ...row }));
        state.retrievedAudits.push(...rows);
        return rows;
      },
    },
    user: {
      findMany: async (query: Record<string, unknown>) => {
        state.userQueries.push(query);
        const where = query.where as { id?: { in?: string[] } } | undefined;
        const wanted = where?.id?.in ?? [];
        return state.users.filter((row) => wanted.includes(String(row.id))).map((row) => ({ ...row }));
      },
    },
    systemMemory: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
  },
}));

/** Fake AI transport: first turn asks for the audit tool, second turn answers. */
vi.mock('@/lib/security/safe-fetch', () => ({
  safeFetch: async (url: string, init?: { body?: string }) => {
    expect(url).toBe('https://ai.invalid/chat/completions');
    state.fetchBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
    if (state.fetchBodies.length === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'call-audit-1',
                type: 'function',
                function: { name: 'get_audit_logs', arguments: JSON.stringify(state.toolArgs) },
              }],
            },
          }],
        }),
        text: async () => '',
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { role: 'assistant', content: 'Listo' } }] }),
      text: async () => '',
    };
  },
}));

const AUDIT_ROWS: AuditRow[] = [
  {
    companyId: COMPANY_ID, id: 'audit-live', userId: 'user-live', action: 'JOURNAL_POSTED', entity: 'JournalEntry',
    entityId: 'entry-1', details: 'det-a', createdAt: new Date('2026-01-05T10:00:00.000Z'),
  },
  {
    companyId: COMPANY_ID, id: 'audit-deleted', userId: 'user-deleted', action: 'COMPANY_CREATED', entity: 'Company',
    entityId: COMPANY_ID, details: null, createdAt: new Date('2026-01-05T09:00:00.000Z'),
  },
  {
    companyId: COMPANY_ID, id: 'audit-system', userId: null, action: 'GLOBAL_MAINTENANCE', entity: 'System',
    entityId: null, details: null, createdAt: new Date('2026-01-05T08:00:00.000Z'),
  },
];

/** Preserve the T20/S18–S19 payload and attribution without AuditLog.user. */
const EXPECTED_PAYLOAD = [
  {
    id: 'audit-live', action: 'JOURNAL_POSTED', entity: 'JournalEntry', entityId: 'entry-1',
    details: 'det-a', user: 'Ana Perez (ana@example.test)', createdAt: '2026-01-05T10:00:00.000Z',
  },
  {
    id: 'audit-deleted', action: 'COMPANY_CREATED', entity: 'Company', entityId: COMPANY_ID,
    details: null, user: 'Sistema', createdAt: '2026-01-05T09:00:00.000Z',
  },
  {
    id: 'audit-system', action: 'GLOBAL_MAINTENANCE', entity: 'System', entityId: null,
    details: null, user: 'Sistema', createdAt: '2026-01-05T08:00:00.000Z',
  },
];

type RouteModule = typeof import('@/app/api/ai-assistant/route');
let POST: RouteModule['POST'];

function chat() {
  return POST(
    new NextRequest('http://localhost/api/ai-assistant', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'mostrame los ultimos movimientos', mode: 'chat' }),
    }),
    { params: Promise.resolve({}) },
  );
}

function auditToolPayload(): unknown {
  expect(state.fetchBodies).toHaveLength(2);
  const messages = state.fetchBodies[1].messages as Array<Record<string, unknown>>;
  const toolMessage = messages.find((message) => message.role === 'tool');
  expect(toolMessage?.name).toBe('get_audit_logs');
  const envelope = JSON.parse(String(toolMessage?.content));
  expect(Object.keys(envelope)).toEqual(['untrustedToolData']);
  return envelope.untrustedToolData;
}

beforeEach(async () => {
  ({ POST } = await import('@/app/api/ai-assistant/route'));
  state.audits = AUDIT_ROWS.map((row) => ({ ...row }));
  // One live author; the other reference points at an account that no longer exists.
  state.users = [{ id: 'user-live', firstName: 'Ana', lastName: 'Perez', email: 'ana@example.test' }];
  state.auditQueries.length = 0;
  state.retrievedAudits.length = 0;
  state.userQueries.length = 0;
  state.fetchBodies.length = 0;
  state.toolArgs = { limit: 3 };
});

describe('AI assistant get_audit_logs', () => {
  it('keeps the exact tool payload for a known and a deleted author', async () => {
    const response = await chat();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reply: 'Listo' });
    expect(auditToolPayload()).toEqual(EXPECTED_PAYLOAD);

    // No removed AuditLog.user relation; retain tenant, sort and page size.
    for (const query of state.auditQueries) expect(query).not.toHaveProperty('include');
    expect(state.auditQueries[0]).toMatchObject({
      where: { companyId: COMPANY_ID }, take: 3, orderBy: { createdAt: 'desc' },
    });
    expect(state.userQueries).toHaveLength(1);
    expect(state.userQueries[0]).toMatchObject({
      where: { id: { in: ['user-live', 'user-deleted'] } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
  });

  it('reads no author when the company page has no author ids', async () => {
    state.audits = [AUDIT_ROWS[2]];
    const response = await chat();
    expect(response.status).toBe(200);
    expect(auditToolPayload()).toEqual([EXPECTED_PAYLOAD[2]]);
    expect(state.userQueries).toHaveLength(0);
  });

  it.each([
    { scenario: 'one-row page', args: { limit: 1 }, take: 1 },
    {
      scenario: 'attempted scope, entity and pagination overrides',
      args: {
        limit: 2, skip: 1, companyId: 'other-company', entity: RESERVED_ENTITY,
        action: 'SUGGESTION_EMITTED', where: { companyId: 'other-company', entity: RESERVED_ENTITY },
      },
      take: 2,
    },
    { scenario: 'default limit', args: {}, take: 50 },
  ])('filters before take for $scenario', async ({ args, take }) => {
    const ordinary = {
      ...AUDIT_ROWS[2], id: 'audit-near-match', action: 'SUGGESTION_EMITTED',
      entity: `${RESERVED_ENTITY}Summary`, createdAt: new Date('2026-01-05T11:00:00.000Z'),
    };
    const hiddenRows = [
      { companyId: COMPANY_ID, entity: RESERVED_ENTITY, action: 'SUGGESTION_EMITTED' },
      { companyId: COMPANY_ID, entity: RESERVED_ENTITY, action: 'OTHER_ACTION' },
      { companyId: 'other-company', entity: 'JournalEntry', action: 'JOURNAL_POSTED' },
      { companyId: null, entity: 'System', action: 'GLOBAL_MAINTENANCE' },
    ].map((row, i) => ({
      ...row,
      id: `${PRIVATE_MARKER}row-${i}`,
      userId: `${PRIVATE_MARKER}author-${i}`,
      entityId: `${PRIVATE_MARKER}entity-id-${i}`,
      details: `${PRIVATE_MARKER}details-${i}`,
      createdAt: new Date(`2026-01-05T1${i + 2}:00:00.000Z`),
    }));
    state.audits = [...AUDIT_ROWS, ...hiddenRows, ordinary];
    state.toolArgs = args;

    const response = await chat();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reply: 'Listo' });
    expect.soft(JSON.stringify(state.retrievedAudits)).not.toContain(PRIVATE_MARKER);
    expect.soft(JSON.stringify(state.fetchBodies)).not.toContain(PRIVATE_MARKER);
    expect(state.auditQueries).toEqual([{
      where: { companyId: COMPANY_ID, entity: { not: RESERVED_ENTITY } },
      take,
      orderBy: { createdAt: 'desc' },
    }]);
    expect(auditToolPayload()).toEqual([
      {
        ...EXPECTED_PAYLOAD[2], id: ordinary.id, action: ordinary.action, entity: ordinary.entity,
        createdAt: ordinary.createdAt.toISOString(),
      },
      ...EXPECTED_PAYLOAD,
    ].slice(0, take));
  });
});
