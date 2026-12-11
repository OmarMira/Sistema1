import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createTestUser, createTestCompany, createTestCompanyMember, clearDatabase } from '../helpers/factories';
import { createSession } from '@/lib/sessions';
import { createTestGlAccount } from '../helpers/factories';
import { db } from '@/lib/db';
import { initializeDefaultCompanyModuleEntitlements } from '@/lib/services/module-entitlement-initialization';

// ─── Route handlers under test ──────────────────────────────────
import { POST as postContext } from '@/app/api/learning/context/route';
import { POST as postClassify } from '@/app/api/learning/classify-entity/route';
import { PATCH as patchEntityContext } from '@/app/api/entity-context/[id]/route';
import { POST as postEntities } from '@/app/api/learning/entities/route';

// ─── Helper: build auth headers + company context ────────────────
async function makeAuthRequest(
  method: string,
  url: string,
  body: unknown,
  token: string,
  companyId: string,
): Promise<NextRequest> {
  return new NextRequest(url, {
    method,
    headers: {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
      'x-company-id': companyId,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe('Role validation — any role string is now accepted', () => {
  let userId: string;
  let companyId: string;
  let token: string;
  let glAccountId: string;
  let entityId: string;

  beforeEach(async () => {
    await clearDatabase();
    const user = await createTestUser('role-val-test@example.com');
    userId = user.id;
    const company = await createTestCompany('Role Validation Co');
    companyId = company.id;
    await initializeDefaultCompanyModuleEntitlements(db, companyId);
    await createTestCompanyMember(userId, companyId);
    token = await createSession(user.id);

    // Create a GL account for routes that need it
    const gl = await createTestGlAccount({
      companyId,
      code: '4010',
      name: 'Cuentas por Cobrar',
      accountType: 'revenue',
    });
    glAccountId = gl.id;

    // Create a valid entity context for PATCH route
    const postReq = await makeAuthRequest(
      'POST',
      'http://localhost/api/learning/entities',
      { pattern: 'TEST ENTITY', role: 'CLIENTE' },
      token,
      companyId,
    );
    const postRes = await postEntities(postReq, { params: Promise.resolve({}) });
    const postBody = await postRes.json();
    entityId = postBody.data?.id;
  });

  afterEach(async () => {
    await clearDatabase();
  });

  // ── Route 1: POST /api/learning/context ──────────────────────
  it('POST /api/learning/context accepts custom role', async () => {
    const req = await makeAuthRequest(
      'POST',
      'http://localhost/api/learning/context',
      { companyId, pattern: 'SOME PATTERN', role: 'FIDEICOMISO', glAccountId },
      token,
      companyId,
    );
    const res = await postContext(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.role).toBe('FIDEICOMISO');
  });

  // ── Route 2: POST /api/learning/classify-entity ──────────────
  it('POST /api/learning/classify-entity accepts custom role', async () => {
    const req = await makeAuthRequest(
      'POST',
      'http://localhost/api/learning/classify-entity',
      { pattern: 'SOME PATTERN', role: 'PLATAFORMA' },
      token,
      companyId,
    );
    const res = await postClassify(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.role).toBe('PLATAFORMA');
  });

  // ── Route 3: PATCH /api/entity-context/[id] ─────────────────
  it('PATCH /api/entity-context/[id] accepts custom role', async () => {
    const req = await makeAuthRequest(
      'PATCH',
      `http://localhost/api/entity-context/${entityId}`,
      { role: 'INVERSOR' },
      token,
      companyId,
    );
    const res = await patchEntityContext(req, { params: Promise.resolve({ id: entityId }) });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.role).toBe('INVERSOR');
  });

  // ── Route 4: POST /api/learning/entities ────────────────────
  it('POST /api/learning/entities accepts custom role', async () => {
    const req = await makeAuthRequest(
      'POST',
      'http://localhost/api/learning/entities',
      { pattern: 'NEW ENTITY', role: 'CUSTOM_ROLE' },
      token,
      companyId,
    );
    const res = await postEntities(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.role).toBe('CUSTOM_ROLE');
  });

  // ── createRule validation: 400 + VALIDATION_ERROR ─────────────
  it('returns 400 VALIDATION_ERROR when createRule=true and GL account does not exist', async () => {
    // classify-entity/route.ts:44 — rule creation requires an explicit movement
    // direction, otherwise the route answers 400 without a typed error code.
    const req = await makeAuthRequest(
      'POST',
      'http://localhost/api/learning/classify-entity',
      {
        pattern: 'NONEXISTENT GL',
        role: 'PROVEEDOR',
        glAccountCode: '9999',
        intent: 'OPERATING_EXPENSE',
        transactionDirection: 'debit',
        createRule: true,
      },
      token,
      companyId,
    );
    const res = await postClassify(req, { params: Promise.resolve({}) });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(body.error).toContain('GL account not found');
  });

  // ── createRule conflict: 409 + CONFLICT + atomicity ───────────
  it('returns 409 CONFLICT when rule exists for same signature with different GL account, and rolls back', async () => {
    const req1 = await makeAuthRequest(
      'POST',
      'http://localhost/api/learning/classify-entity',
      {
        pattern: 'DUP RULE TEST',
        role: 'PROVEEDOR',
        glAccountCode: '4010',
        intent: 'OPERATING_EXPENSE',
        transactionDirection: 'debit',
        createRule: true,
      },
      token,
      companyId,
    );
    const res1 = await postClassify(req1, { params: Promise.resolve({}) });
    expect(res1.status).toBe(200);

    // BR-03: a rule created through classify-entity is inactive by default, and an
    // INACTIVE match with a different GL account is a `requires-decision` outcome.
    // The typed conflict below (entity-classifier.ts:158-160) is the ACTIVE-rule
    // contract, so activation is set up explicitly — activation is a separate
    // permission and never implied by rule creation.
    const created = await db.bankRule.findFirstOrThrow({
      where: { companyId, conditionValue: { contains: 'dup rule test' } },
    });
    await db.bankRule.update({ where: { id: created.id }, data: { isActive: true } });

    await createTestGlAccount({ companyId, code: '4020', name: 'Otra cuenta', accountType: 'expense' });
    const req2 = await makeAuthRequest(
      'POST',
      'http://localhost/api/learning/classify-entity',
      {
        pattern: 'DUP RULE TEST',
        role: 'PROVEEDOR',
        glAccountCode: '4020',
        intent: 'OPERATING_EXPENSE',
        transactionDirection: 'debit',
        createRule: true,
      },
      token,
      companyId,
    );
    const res2 = await postClassify(req2, { params: Promise.resolve({}) });
    expect(res2.status).toBe(409);
    const body = await res2.json();
    expect(body.code).toBe('CONFLICT');

    const rules = await db.bankRule.findMany({
      where: { companyId, conditionValue: { contains: 'dup rule test' } },
    });
    expect(rules).toHaveLength(1);
    expect(rules[0].glAccountId).toBe(glAccountId);
  });
});
