import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseConversationalContext, parseWithAI, resolveGLAccount } from '@/lib/services/conversational-service';

vi.mock('@/lib/db', () => ({
  db: {
    glAccount: { findFirst: vi.fn(), findUnique: vi.fn() },
    companyKnowledge: { findMany: vi.fn().mockResolvedValue([]) },
  },
}));

vi.mock('@/memory/entity-resolution', () => ({
  resolveEntity: vi.fn().mockResolvedValue({ status: 'UNKNOWN' }),
}));

vi.mock('@/memory/classification-knowledge', () => ({
  createAdapter: vi.fn(() => ({ getByType: vi.fn() })),
  lookupTreatment: vi.fn().mockResolvedValue({ status: 'NOT_FOUND' }),
  matchAuthorizedPattern: vi.fn().mockResolvedValue({ kind: 'no_match' as const }),
}));

vi.mock('@/lib/services/audit-service', () => ({
  safeAuditLog: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/services/entity-context-service', () => ({ findContext: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/ai-config', () => ({ getAiConfig: vi.fn().mockResolvedValue({}) }));
vi.mock('@/lib/ai-quota', () => ({ assertAiCallAllowed: vi.fn(), recordAiTokenUsage: vi.fn(), extractTotalTokens: () => 0 }));

vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { db } from '@/lib/db';
import { logger } from '@/lib/logger';
import { findContext } from '@/lib/services/entity-context-service';
import { resolveEntity } from '@/memory/entity-resolution';
import { lookupTreatment } from '@/memory/classification-knowledge';

describe('parseConversationalContext — engine-based flow (real engine)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AI_API_KEY;
    delete process.env.AI_BASE_URL;
    delete process.env.AI_MODEL;
  });

  it('debe resolver el nombre de la cuenta desde la BD cuando existe el código', async () => {
    const accounts: Record<string, any> = {
      '4000': { id: 'gl-4000', code: '4000', name: 'Revenue', companyId: 'company-1', isActive: true },
    };
    (db.glAccount.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
      ({ where }: any) => Promise.resolve(accounts[where.code] ?? null),
    );

    const result = await parseConversationalContext(
      'company-1',
      'gasto de materiales',
      'compra de materiales para oficina', undefined, undefined, undefined, 'debit',
    );

    expect(db.glAccount.findFirst).toHaveBeenCalled();
    expect(result.role).toBe('GASTO_OPERATIVO');
    expect(result.glAccountCode).toBe('5000');
    expect(result.glAccountId).toBeNull();
    expect(result.account.name).toBe('Cuenta No Clasificada');
  });

  it('debe usar el nombre de la BD cuando el código existe en la BD', async () => {
    const accounts: Record<string, any> = {
      '5000': { id: 'gl-5000', code: '5000', name: 'Cost of Goods Sold', companyId: 'company-1', isActive: true },
    };
    (db.glAccount.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
      ({ where }: any) => Promise.resolve(accounts[where.code] ?? null),
    );

    const result = await parseConversationalContext(
      'company-1',
      'gasto de oficina',
      'compra de suministros', undefined, undefined, undefined, 'debit',
    );

    expect(result.glAccountCode).toBe('5000');
    expect(result.glAccountId).toBe('gl-5000');
    expect(result.account.name).toBe('Cost of Goods Sold');
  });

  it('includes all contract fields including confidence/reasoning in the response', async () => {
    const accounts: Record<string, any> = {
      '5000': { id: 'gl-5000', code: '5000', name: 'Cost of Goods Sold', companyId: 'company-1', isActive: true },
    };
    (db.glAccount.findFirst as ReturnType<typeof vi.fn>).mockImplementation(
      ({ where }: any) => Promise.resolve(accounts[where.code] ?? null),
    );

    const result = await parseConversationalContext(
      'company-1',
      'gasto de oficina',
      'compra de suministros', undefined, undefined, undefined, 'debit',
    );

    expect(result).toHaveProperty('role');
    expect(result).toHaveProperty('glAccountCode');
    expect(result).toHaveProperty('glAccountId');
    expect(result).toHaveProperty('suggestSubAccount');
    expect(result).toHaveProperty('subAccountName');
    expect(result).toHaveProperty('account');
    expect(result).toHaveProperty('conditions');
    expect(result).toHaveProperty('confidence');
    expect(result).toHaveProperty('confidenceLabel');
    expect(result).toHaveProperty('explanation');
    expect(result).toHaveProperty('uncertaintyReasons');
    expect(typeof result.confidence).toBe('number');
    expect(['high', 'medium', 'low']).toContain(result.confidenceLabel);
    expect(typeof result.explanation).toBe('string');
    expect(Array.isArray(result.uncertaintyReasons)).toBe(true);
  });
});

describe('parseWithAI', () => {
  it('should return parsed result on successful API call', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  role: 'SOCIO',
                  glAccountCode: '3010',
                  suggestSubAccount: false,
                  subAccountName: null,
                }),
              },
            },
          ],
        }),
    }) as unknown as typeof globalThis.fetch;

    const result = await parseWithAI('test pattern', 'test input', {
      apiKey: 'test-key',
      baseUrl: 'https://test.ai',
      model: 'test-model',
      fetch: mockFetch,
      readAssistantConfig: () => ({ systemInstruction: 'test', temperature: 0.1, maxTokens: 300 }),
    });

    expect(result.role).toBe('SOCIO');
    expect(result.glAccountCode).toBe('3010');
    expect(result.suggestSubAccount).toBe(false);
    expect(result.subAccountName).toBeNull();
  });

  it('should throw on non-ok response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
    }) as unknown as typeof globalThis.fetch;

    await expect(
      parseWithAI('test', 'test', {
        apiKey: 'key',
        baseUrl: 'https://test.ai',
        model: 'model',
        fetch: mockFetch,
        readAssistantConfig: () => ({}),
      }),
    ).rejects.toThrow('AI API returned status 400');
  });

  it('should throw on malformed JSON response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: () =>
        Promise.resolve({
          choices: [{ message: { content: 'not valid json' } }],
        }),
    }) as unknown as typeof globalThis.fetch;

    await expect(
      parseWithAI('test', 'test', {
        apiKey: 'key',
        baseUrl: 'https://test.ai',
        model: 'model',
        fetch: mockFetch,
        readAssistantConfig: () => ({}),
      }),
    ).rejects.toThrow();
  });

  it('should throw on timeout (AbortError)', async () => {
    const abortError = new Error('The operation was aborted');
    abortError.name = 'AbortError';
    const mockFetch = vi.fn().mockRejectedValue(abortError) as unknown as typeof globalThis.fetch;

    await expect(
      parseWithAI('test', 'test', {
        apiKey: 'key',
        baseUrl: 'https://test.ai',
        model: 'model',
        fetch: mockFetch,
        readAssistantConfig: () => ({}),
      }),
    ).rejects.toThrow('The operation was aborted');
  });

  it('should return proposedEntity when AI response includes it', async () => {
    const mockFetch: typeof globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                role: 'PROVEEDOR',
                glAccountCode: '5000',
                suggestSubAccount: false,
                subAccountName: null,
                proposedEntity: {
                  canonicalName: 'Amazon',
                  entityType: 'company',
                },
              }),
            },
          },
        ],
      }),
    }) as Response;

    const result = await parseWithAI('AMAZON MKTP US', 'compra en amazon', {
      apiKey: 'test-key',
      baseUrl: 'https://test.ai',
      model: 'test-model',
      fetch: mockFetch,
      readAssistantConfig: () => ({ systemInstruction: 'test', temperature: 0.1, maxTokens: 300 }),
    });

    expect(result.proposedEntity).toEqual({
      canonicalName: 'Amazon',
      entityType: 'company',
    });
  });

  it('should return proposedEntity null when AI does not include it', async () => {
    const mockFetch: typeof globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                role: 'GASTO_OPERATIVO',
                glAccountCode: '5000',
                suggestSubAccount: false,
                subAccountName: null,
                // no proposedEntity
              }),
            },
          },
        ],
      }),
    }) as Response;

    const result = await parseWithAI('gasto random', 'compra random', {
      apiKey: 'test-key',
      baseUrl: 'https://test.ai',
      model: 'test-model',
      fetch: mockFetch,
      readAssistantConfig: () => ({ systemInstruction: 'test', temperature: 0.1, maxTokens: 300 }),
    });

    expect(result.proposedEntity).toBeNull();
  });

  it('should return proposedEntity null when AI returns malformed proposedEntity', async () => {
    const mockFetch: typeof globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                role: 'PROVEEDOR',
                glAccountCode: '5000',
                suggestSubAccount: false,
                subAccountName: null,
                proposedEntity: {
                  // missing canonicalName
                  entityType: 'company',
                },
              }),
            },
          },
        ],
      }),
    }) as Response;

    const result = await parseWithAI('AMAZON MKTP US', 'compra en amazon', {
      apiKey: 'test-key',
      baseUrl: 'https://test.ai',
      model: 'test-model',
      fetch: mockFetch,
      readAssistantConfig: () => ({ systemInstruction: 'test', temperature: 0.1, maxTokens: 300 }),
    });

    expect(result.proposedEntity).toBeNull();
  });

  it('should throw on missing configuration (empty env vars)', async () => {
    await expect(
      parseWithAI('test', 'test', {
        apiKey: '',
        baseUrl: '',
        model: '',
      }),
    ).rejects.toThrow('AI not configured');
  });
});

describe('resolveGLAccount', () => {
  it('should return account when code is found in DB', async () => {
    const mockDb = {
      glAccount: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'gl-4000',
          code: '4000',
          name: 'Revenue',
        }),
      },
    };

    const result = await resolveGLAccount('company-1', '4000', { db: mockDb as any });

    expect(result.glAccountId).toBe('gl-4000');
    expect(result.account.name).toBe('Revenue');
    expect(mockDb.glAccount.findFirst).toHaveBeenCalledWith({
      where: { companyId: 'company-1', code: '4000', isActive: true },
    });
  });

  it('should return null id when code is not found in DB', async () => {
    const mockDb = {
      glAccount: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
    };

    const result = await resolveGLAccount('company-1', '9999', { db: mockDb as any });

    expect(result.glAccountId).toBeNull();
    expect(result.account.name).toBe('Cuenta No Clasificada');
  });

  it('should handle DB errors gracefully and log a warning', async () => {
    const mockDb = {
      glAccount: {
        findFirst: vi.fn().mockRejectedValue(new Error('DB connection failed')),
      },
    };

    const result = await resolveGLAccount('company-1', '4000', { db: mockDb as any });

    expect(logger.warn).toHaveBeenCalledWith('GL_ACCOUNT_QUERY_FAIL', expect.any(Object));
    expect(result.glAccountId).toBeNull();
    expect(result.account.name).toBe('Cuenta No Clasificada');
  });

  it('should return default for empty glAccountCode', async () => {
    const result = await resolveGLAccount('company-1', '');

    expect(result.glAccountId).toBeNull();
    expect(result.account.name).toBe('Cuenta No Clasificada');
    expect(result.account.code).toBe('');
  });
});

// ─── KE exact confidence semantics (KE-EVOL-003) ─────────────────

describe('parseConversationalContext — exact confidence semantics (KE-EVOL-003)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AI_API_KEY;
    delete process.env.AI_BASE_URL;
    delete process.env.AI_MODEL;
    (db.glAccount.findFirst as unknown as ReturnType<typeof vi.fn>).mockResolvedValue(null);
  });

  function setupKeLookup(confidence: 'certain' | 'tentative' | 'uncertain') {
    (resolveEntity as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ status: 'KNOWN', entityId: 'ck_1' });
    (lookupTreatment as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
      status: 'FOUND',
      glAccountId: 'gl-ke',
      direction: 'any',
      confidence,
      memoryItemId: 'mem_questioned',
    });
    (db.glAccount as unknown as { findUnique: ReturnType<typeof vi.fn> }).findUnique = vi.fn().mockResolvedValue({
      id: 'gl-ke', code: '7777', name: 'KE Account', accountType: 'expense', normalBalance: 'debit',
    });
  }

  // T18: exact certain → GL from KE, no AI fallback, normal disclosure
  it('T18: exact certain → KE GL assigned, no AI, normal disclosure', async () => {
    setupKeLookup('certain');

    const result = await parseConversationalContext('comp_1', 'ke entity', 'compra', undefined, undefined, undefined, 'debit');

    expect(result.glAccountId).toBe('gl-ke');
    expect(result.glAccountCode).toBe('7777');
    expect(result.uncertaintyReasons).toHaveLength(0);
    expect(result.confidence).toBe(0.95);
    expect(result.confidenceLabel).toBe('high');
    expect(result.explanation).toContain('KE treatment found for entity');
  });

  // T19: exact tentative → GL from KE, no AI, explicit tentative disclosure
  it('T19: exact tentative → KE GL assigned, no AI, tentative disclosure', async () => {
    setupKeLookup('tentative');

    const result = await parseConversationalContext('comp_1', 'ke entity', 'compra', undefined, undefined, undefined, 'debit');

    expect(result.glAccountId).toBe('gl-ke');
    expect(result.glAccountCode).toBe('7777');
    expect(result.confidence).toBe(0.95);
    expect(result.confidenceLabel).toBe('high');
    expect(result.uncertaintyReasons.join(' ')).toContain('tentative');
    expect(result.explanation).toContain('tentative');
  });

  // T20: exact uncertain → no authoritative KE GL, fallback continues, disclosure present
  it('T20: exact uncertain → no KE decision, fallback continues with disclosure', async () => {
    setupKeLookup('uncertain');

    const result = await parseConversationalContext('comp_1', 'zxqwmklp acbd', 'qbrxzn wyvkm pld', undefined, undefined, undefined, 'debit');

    // The questioned KE GL was NOT presented as a decision
    expect(result.glAccountId).not.toBe('gl-ke');
    expect(result.glAccountId).toBeNull();
    // Fallback (AI/heuristic pipeline) continued and produced its own result
    expect(result.explanation).not.toContain('KE treatment found for entity');
    // Explicit disclosure: the questioned knowledge remains observable
    expect(result.uncertaintyReasons.join(' ')).toContain('Questioned KE exact treatment');
    expect(result.uncertaintyReasons.join(' ')).toContain('mem_questioned');
    expect(result.uncertaintyReasons.join(' ')).toContain('uncertain');
  });

  // T21: uncertain is NOT presented as 0.95/high
  it('T21: exact uncertain never presented as 0.95/high', async () => {
    setupKeLookup('uncertain');

    const result = await parseConversationalContext('comp_1', 'zxqwmklp acbd', 'qbrxzn wyvkm pld', undefined, undefined, undefined, 'debit');

    const presentedAsAuthoritative = result.glAccountId === 'gl-ke' && result.confidence === 0.95 && result.confidenceLabel === 'high';
    expect(presentedAsAuthoritative).toBe(false);
  });

  // T22: the questioned treatment stays observable (traceability/disclosure)
  it('T22: questioned exact treatment stays observable in the result disclosure', async () => {
    setupKeLookup('uncertain');

    const result = await parseConversationalContext('comp_1', 'ke entity', 'compra', undefined, undefined, undefined, 'debit');

    expect(result.uncertaintyReasons.join(' ')).toContain('mem_questioned');
    expect(result.uncertaintyReasons.join(' ')).toContain('gl-ke');
    expect(result.uncertaintyReasons.join(' ')).toContain('did not decide');
  });
});
