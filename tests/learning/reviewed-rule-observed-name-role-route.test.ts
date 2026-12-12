// R3-002 — the REAL POST /api/bank-rules handler, against a real database.
//
// `tests/learning/reviewed-rule-observed-name-role.test.ts` validates a local
// mirror of the route's enum parsing, so the route's own parsing and its
// `observedNameRole` write were unproved. This file drives the exported handler
// with a real authenticated session and reads the column back from PostgreSQL,
// following tests/integration/bank-rules-fase3.test.ts.

import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/bank-rules/route';
import {
  createTestUser,
  createTestCompany,
  createTestCompanyMember,
  createTestGlAccount,
  clearDatabase,
} from '../helpers/factories';
import { createSession } from '@/lib/sessions';
import { db } from '@/lib/db';

type Session = { companyId: string; glAccountId: string; token: string };

async function arrange(): Promise<Session> {
  const user = await createTestUser('r3-002-observed-name-role@example.com');
  const company = await createTestCompany('R3-002 Observed Name Role Co');
  await createTestCompanyMember(user.id, company.id);
  const token = await createSession(user.id);
  const glAccount = await createTestGlAccount({
    companyId: company.id,
    code: '6000',
    name: 'Rent Expense',
  });
  return { companyId: company.id, glAccountId: glAccount.id, token };
}

function postRule(session: Session, extra: Record<string, unknown>) {
  return POST(
    new NextRequest('http://localhost/api/bank-rules', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        companyId: session.companyId,
        name: 'Reviewed rent rule',
        transactionDirection: 'debit',
        debitGlAccountId: session.glAccountId,
        conditions: [{ field: 'description', operator: 'contains', value: 'RENTA' }],
        priority: 10,
        ...extra,
      }),
    }),
    { params: Promise.resolve({}) },
  );
}

/** The persisted column, read back from PostgreSQL for one company. */
async function persistedRoles(companyId: string) {
  return db.bankRule.findMany({
    where: { companyId },
    select: { id: true, observedNameRole: true },
    orderBy: { createdAt: 'asc' },
  });
}

describe('POST /api/bank-rules persists observedNameRole (real handler, real database)', () => {
  beforeEach(async () => {
    await clearDatabase();
  });

  afterEach(async () => {
    await clearDatabase();
  });

  it.each(['PAYER', 'PAYEE', 'MENTIONED_ONLY', 'MIXED', 'UNKNOWN'] as const)(
    'persists a valid %s on the created BankRule',
    async (role) => {
      const session = await arrange();

      const res = await postRule(session, { observedNameRole: role });

      expect(res.status).toBe(201);
      const created = await res.json();
      expect(created.data.id).toEqual(expect.any(String));

      const rows = await persistedRoles(session.companyId);
      expect(rows).toHaveLength(1);
      expect(rows[0].id).toBe(created.data.id);
      expect(rows[0].observedNameRole).toBe(role);
    },
  );

  it('stores null when the request carries no observedNameRole', async () => {
    const session = await arrange();

    const res = await postRule(session, {});

    expect(res.status).toBe(201);
    const rows = await persistedRoles(session.companyId);
    expect(rows).toHaveLength(1);
    expect(rows[0].observedNameRole).toBeNull();
  });

  it.each(['SENDER', 'payee', '', 42])(
    'ignores an unrecognised observedNameRole (%s) instead of failing the request',
    async (role) => {
      const session = await arrange();

      const res = await postRule(session, { observedNameRole: role });

      expect(res.status).toBe(201);
      expect(await res.json()).not.toHaveProperty('error');
      const rows = await persistedRoles(session.companyId);
      expect(rows).toHaveLength(1);
      expect(rows[0].observedNameRole).toBeNull();
    },
  );

  it('keeps the invalid intent contract: 400 and no rule written', async () => {
    const session = await arrange();

    const res = await postRule(session, { observedNameRole: 'PAYEE', intent: 'NOT_AN_INTENT' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Invalid intent value' });
    expect(await db.bankRule.count({ where: { companyId: session.companyId } })).toBe(0);
  });
});
