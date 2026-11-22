/**
 * T20 / S18-S19 — the AI assistant's `get_audit_logs` tool must keep its exact
 * payload now that `AuditLog.user` / `User.auditLogs` no longer exist.
 *
 * The relation was removed because `AuditLog.userId` carried `ON DELETE SET NULL`
 * (deleting an account rewrote signed audit attribution). The tool used
 * `include: { user: … }`; a freshly generated Prisma client rejects that, and the
 * tool must instead resolve the author with ONE batched read — the same precedent
 * as `GET /api/admin/audit-logs` — while keeping:
 *   - the payload keys, the row order and the `take`/tenant filter unchanged;
 *   - the label `<first> <last> (<email>)` for a known account;
 *   - the existing fallback label `Sistema` when there is no author, INCLUDING the
 *     new case where `userId` still names an account that no longer exists (the
 *     reference is no longer nulled by the database).
 *
 * The test drives the REAL `POST` handler (imported from the route module and
 * invoked as a function — no server, no port) through a fake AI transport: the
 * provider is stubbed, so no network call, key or model is used, and the tool
 * payload is asserted exactly as the assistant would have received it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const COMPANY_ID = 'company-ai-audit';

const state = vi.hoisted(() => ({
  audits: [] as Array<Record<string, unknown>>,
  users: [] as Array<Record<string, unknown>>,
  auditQueries: [] as Array<Record<string, unknown>>,
  fetchedAudits: [] as Array<Record<string, unknown>>,
  userQueries: [] as Array<Record<string, unknown>>,
  fetchBodies: [] as Array<Record<string, unknown>>,
  toolArguments: {} as Record<string, unknown>,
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
// Short-circuit the memory context lookup: this test is about the audit tool only.
vi.mock('@/lib/config-loader', () => ({ readJsonConfig: async () => ({}) }));
vi.mock('@/lib/audit', () => ({ createAuditLogWithRetry: async () => undefined }));
vi.mock('@/lib/db', () => ({
  db: {
    auditLog: {
      findMany: async (query: {
        where: { companyId?: string; entity?: { not?: string } };
        orderBy: { createdAt: 'asc' | 'desc' };
        take: number;
      }) => {
        state.auditQueries.push(query);
        const rows = state.audits
          .filter((row) => query.where.companyId === undefined || row.companyId === query.where.companyId)
          .filter((row) => row.entity !== query.where.entity?.not)
          .sort((a, b) => {
            const delta = (a.createdAt as Date).getTime() - (b.createdAt as Date).getTime();
            return query.orderBy.createdAt === 'desc' ? -delta : delta;
          })
          .slice(0, query.take)
          .map((row) => ({ ...row }));
        state.fetchedAudits.push(...rows);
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
                function: { name: 'get_audit_logs', arguments: JSON.stringify(state.toolArguments) },
              }],
            },
          }],
        }),
        text: async () => '',
      };
    }
    expect(url).toBe('https://ai.invalid/chat/completions');
    return {
      ok: true,
      status: 200,
      json: async () => ({ choices: [{ message: { role: 'assistant', content: 'Listo' } }] }),
      text: async () => '',
    };
  },
}));

const AUDIT_ROWS = [
  {
    companyId: COMPANY_ID,
    id: 'audit-live', userId: 'user-live', action: 'JOURNAL_POSTED', entity: 'JournalEntry',
    entityId: 'entry-1', details: 'det-a', createdAt: new Date('2026-01-05T10:00:00.000Z'),
  },
  {
    companyId: COMPANY_ID,
    id: 'audit-deleted', userId: 'user-deleted', action: 'COMPANY_CREATED', entity: 'Company',
    entityId: COMPANY_ID, details: null, createdAt: new Date('2026-01-05T09:00:00.000Z'),
  },
  {
    companyId: COMPANY_ID,
    id: 'audit-system', userId: null, action: 'GLOBAL_MAINTENANCE', entity: 'System',
    entityId: null, details: null, createdAt: new Date('2026-01-05T08:00:00.000Z'),
  },
];

const RESERVED_ENTITY = 'EconomicSuggestionEmission';
const RESERVED_ROWS = [AUDIT_ROWS[0].action, 'ANOTHER_ACTION'].map((action, i) => ({
  ...AUDIT_ROWS[0],
  id: `reserved-audit-${i}`,
  action,
  entity: RESERVED_ENTITY,
  entityId: `reserved-entity-${i}`,
  details: `reserved-details-${i}`,
  userId: `reserved-user-${i}`,
  createdAt: new Date(AUDIT_ROWS[0].createdAt.getTime() + (i + 1) * 1000),
}));
const OTHER_COMPANY_ROW = {
  ...AUDIT_ROWS[0],
  id: 'audit-other-company',
  companyId: 'other-company',
  userId: 'user-other-company',
  createdAt: new Date(AUDIT_ROWS[0].createdAt.getTime() + 3000),
};

/** The payload this tool has always produced for these three rows. */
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

beforeEach(async () => {
  ({ POST } = await import('@/app/api/ai-assistant/route'));
  state.audits = AUDIT_ROWS.map((row) => ({ ...row }));
  // One live author; the other reference points at an account that no longer exists.
  state.users = [{ id: 'user-live', firstName: 'Ana', lastName: 'Perez', email: 'ana@example.test' }];
  state.auditQueries.length = 0;
  state.fetchedAudits.length = 0;
  state.userQueries.length = 0;
  state.fetchBodies.length = 0;
  state.toolArguments = { limit: 3 };
});

async function expectAuditPage(
  take: number,
  visible: Array<Record<string, unknown>>,
  payload: typeof EXPECTED_PAYLOAD,
) {
  const response = await chat();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ reply: 'Listo' });
  expect(state.fetchBodies).toHaveLength(2);
  const messages = state.fetchBodies[1].messages as Array<Record<string, unknown>>;
  expect(messages.filter((message) => message.role === 'tool')).toEqual([{
    role: 'tool',
    tool_call_id: 'call-audit-1',
    name: 'get_audit_logs',
    content: JSON.stringify(payload),
  }]);
  expect(state.fetchedAudits).toEqual(visible);
  expect(state.auditQueries).toEqual([{
    where: { companyId: COMPANY_ID, entity: { not: RESERVED_ENTITY } },
    take,
    orderBy: { createdAt: 'desc' },
  }]);
}

describe('AI assistant get_audit_logs without the AuditLog.user relation', () => {
  it('keeps the exact tool payload for a known and a deleted author', async () => {
    const response = await chat();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ reply: 'Listo' });

    // Two provider turns only (tool call + answer) — no other outbound attempt.
    expect(state.fetchBodies).toHaveLength(2);
    const messages = (state.fetchBodies[1].messages ?? []) as Array<Record<string, unknown>>;
    const toolMessage = messages.find((message) => message.role === 'tool');
    expect(toolMessage).toBeDefined();
    expect(toolMessage?.name).toBe('get_audit_logs');
    // The real tool payload, exactly as the assistant receives it.
    expect(JSON.parse(String(toolMessage?.content))).toEqual(EXPECTED_PAYLOAD);

    // The listing must not depend on the removed relation…
    for (const query of state.auditQueries) expect(query).not.toHaveProperty('include');
    // …and the tenant filter, order and page size are unchanged.
    expect(state.auditQueries[0]).toMatchObject({
      where: { companyId: COMPANY_ID }, take: 3, orderBy: { createdAt: 'desc' },
    });
    // One batched author read for the whole page, not one per row.
    expect(state.userQueries).toHaveLength(1);
    expect(state.userQueries[0]).toMatchObject({
      where: { id: { in: ['user-live', 'user-deleted'] } },
      select: { id: true, firstName: true, lastName: true, email: true },
    });
  });

  it('reads no author when every row is installation-wide', async () => {
    state.audits = [{
      companyId: COMPANY_ID,
      id: 'audit-system', userId: null, action: 'GLOBAL_MAINTENANCE', entity: 'System',
      entityId: null, details: null, createdAt: new Date('2026-01-05T08:00:00.000Z'),
    }];
    const response = await chat();
    expect(response.status).toBe(200);
    const messages = (state.fetchBodies[1].messages ?? []) as Array<Record<string, unknown>>;
    const payload = JSON.parse(String(messages.find((m) => m.role === 'tool')?.content));
    expect(payload).toEqual([EXPECTED_PAYLOAD[2]]);
    // No ids to resolve -> no user query at all.
    expect(state.userQueries).toHaveLength(0);
  });

  it('returns one visible tenant row after filtering and ignores attempted tool argument overrides', async () => {
    state.audits.push(...RESERVED_ROWS, OTHER_COMPANY_ROW);
    state.toolArguments = {
      limit: 1,
      companyId: OTHER_COMPANY_ROW.companyId,
      entity: RESERVED_ENTITY,
      action: RESERVED_ROWS[1].action,
      where: { companyId: OTHER_COMPANY_ROW.companyId, entity: RESERVED_ENTITY },
      take: 99,
      skip: 99,
      orderBy: { createdAt: 'asc' },
    };

    await expectAuditPage(1, [AUDIT_ROWS[0]], [EXPECTED_PAYLOAD[0]]);
    expect(state.userQueries.map((query) => query.where)).toEqual([
      { id: { in: ['user-live'] } },
    ]);
  });

  it('uses the default limit and excludes the exact entity for every action without hiding a near-match', async () => {
    const nearMatch = { ...AUDIT_ROWS[0], entity: 'EconomicSuggestionEmissionHistory' };
    state.audits = [...RESERVED_ROWS, OTHER_COMPANY_ROW, AUDIT_ROWS[2], nearMatch, AUDIT_ROWS[1]];
    state.toolArguments = {};

    await expectAuditPage(50, [nearMatch, AUDIT_ROWS[1], AUDIT_ROWS[2]], [
      { ...EXPECTED_PAYLOAD[0], entity: nearMatch.entity },
      EXPECTED_PAYLOAD[1],
      EXPECTED_PAYLOAD[2],
    ]);
    expect(state.userQueries.map((query) => query.where)).toEqual([
      { id: { in: ['user-live', 'user-deleted'] } },
    ]);
  });
});
