import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AUTHORIZED_PATTERN_TYPE, createAdapter } from '@/memory/classification-knowledge';
import { resolveImportDecision } from '@/lib/services/import.service';
import type { ActiveRuleConsultation } from '@/lib/services/rule-precedence-import-resolver';

const CLASSIFICATION_TYPE = 'classification';

const mockResolveEntity = vi.fn();

vi.mock('@/memory/entity-resolution', () => ({
  resolveEntity: (...args: unknown[]) => mockResolveEntity(...args),
}));

vi.mock('@/lib/db', () => ({
  db: {},
}));

function makePatternAdapter(opts: {
  patternGl?: string;
  exactGl?: string;
  exactConfidence?: 'certain' | 'tentative';
  exactAccredited?: boolean;
}) {
  const prismaStub = {
    memoryItem: {
      findMany: vi.fn().mockImplementation(async (args: { where?: { type?: string } }) => {
        const reqType = args?.where?.type;
        if (reqType === CLASSIFICATION_TYPE) {
          if (!opts.exactGl) return [];
          return [
            {
              id: 'mem_exact',
              companyId: 'comp_1',
              entityId: 'ent_1',
              type: CLASSIFICATION_TYPE,
              confidence: opts.exactConfidence ?? 'certain',
              status: 'active',
              content: JSON.stringify({
                pattern: 'abc 999 xyz',
                entityId: 'ent_1',
                glAccountId: opts.exactGl,
                direction: 'debit',
                source: 'user_correction',
              }),
              sourceAuthor: opts.exactAccredited === false ? 'system_auto' : 'user',
              sourceName: opts.exactAccredited === false ? 'system_seed' : 'correction',
              sourceId: 'prop_1',
              authorizedBy: null,
              authorizedAt: null,
              version: 1,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ];
        }

        if (reqType === AUTHORIZED_PATTERN_TYPE) {
          if (!opts.patternGl) return [];
          return [
            {
              id: 'mem_s10',
              companyId: 'comp_1',
              entityId: 'ent_1',
              type: AUTHORIZED_PATTERN_TYPE,
              confidence: 'certain',
              status: 'active',
              content: JSON.stringify({
                companyId: 'comp_1',
                entityId: 'ent_1',
                glAccountId: opts.patternGl,
                direction: 'debit',
                segments: [
                  { kind: 'stable', value: 'abc' },
                  { kind: 'variable', evidence: ['111', '222', '333'] },
                  { kind: 'stable', value: 'xyz' },
                ],
                observationIds: ['obs_1', 'obs_2', 'obs_3'],
                sourceCandidateId: 'cand_1',
                authorizedBy: 'admin_1',
                authorizedAt: new Date().toISOString(),
              }),
              sourceAuthor: 'admin_1',
              sourceName: 'pattern_authorization',
              sourceId: 'cand_1',
              authorizedBy: 'admin_1',
              authorizedAt: new Date(),
              version: 1,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          ];
        }

        return [];
      }),
    },
    traceabilityLog: {
      create: vi.fn().mockResolvedValue({}),
    },
  };

  return createAdapter(
    prismaStub as unknown as Parameters<typeof createAdapter>[0],
    (fn) => fn(prismaStub as unknown as Parameters<Parameters<typeof createAdapter>[1]>[0]),
  );
}

describe('resolveImportDecision — authority comparison with consultActiveImportRule (Stage 2B-1)', () => {
  let resolveRule: ReturnType<typeof vi.fn<() => Promise<{ matchedRuleId: string | null; glAccountId: string | null }>>>;
  let consultRule: ReturnType<typeof vi.fn<() => Promise<ActiveRuleConsultation>>>;

  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveEntity.mockResolvedValue({
      status: 'KNOWN',
      entityId: 'ent_1',
      canonicalName: 'Acme Corp',
      aliases: ['ABC 999 XYZ'],
    } as never);
    resolveRule = vi.fn().mockResolvedValue({ matchedRuleId: 'rule_1', glAccountId: 'gl_RULE' });
    consultRule = vi.fn().mockResolvedValue({
      engineMode: 'precedence',
      status: 'matched',
      matchedRuleId: 'rule_1',
      glAccountId: 'gl_RULE',
      evidence: { candidateRuleIds: ['rule_1'], reason: 'matched' },
    });
  });

  const callWithConsult = (adapter: ReturnType<typeof makePatternAdapter>) =>
    (resolveImportDecision as (...args: unknown[]) => Promise<Record<string, unknown>>)(
      adapter,
      'comp_1',
      'ABC 999 XYZ',
      resolveRule,
      'debit',
      consultRule,
    );

  it('Active rule GL-A vs S10 authorized pattern GL-B → fails closed pending with conflict & ZERO resolveRule calls', async () => {
    const adapter = makePatternAdapter({ patternGl: 'gl_S10' });
    const decision = await callWithConsult(adapter);

    expect(consultRule).toHaveBeenCalledTimes(1);
    expect(resolveRule).not.toHaveBeenCalled();
    expect(decision.source).toBe('pending');
    expect(decision.glAccountId).toBeNull();
    expect(decision.matchedRuleId).toBeNull();
    expect(decision.authorityConflict).toMatchObject({
      conflictReason: 'rule_vs_authorized_pattern',
      ruleCandidate: {
        matchedRuleId: 'rule_1',
        glAccountId: 'gl_RULE',
      },
      knowledgeCandidate: {
        kind: 's10_authorized_pattern',
        authorizedPatternId: 'mem_s10',
        glAccountId: 'gl_S10',
      },
    });
  });

  it('Active rule GL-A vs accredited legacy certain GL-B → rule wins, resolveRule called once, divergence preserved', async () => {
    const adapter = makePatternAdapter({ exactGl: 'gl_LEGACY', exactConfidence: 'certain', exactAccredited: true });
    const decision = await callWithConsult(adapter);

    expect(consultRule).toHaveBeenCalledTimes(1);
    expect(resolveRule).toHaveBeenCalledTimes(1);
    expect(decision.source).toBe('rule_engine');
    expect(decision.matchedRuleId).toBe('rule_1');
    expect(decision.glAccountId).toBe('gl_RULE');
    expect(decision.legacyKeDivergence).toMatchObject({
      entityId: 'ent_1',
      memoryItemId: 'mem_exact',
      legacyGlAccountId: 'gl_LEGACY',
      appliedRuleId: 'rule_1',
      appliedGlAccountId: 'gl_RULE',
    });
  });

  it('Active rule GL-A vs S10 authorized pattern GL-A (same GL) → attributes to RULE with matchedRuleId', async () => {
    const adapter = makePatternAdapter({ patternGl: 'gl_RULE' });
    const decision = await callWithConsult(adapter);

    expect(consultRule).toHaveBeenCalledTimes(1);
    expect(resolveRule).toHaveBeenCalledTimes(1);
    expect(decision.source).toBe('rule_engine');
    expect(decision.matchedRuleId).toBe('rule_1');
    expect(decision.glAccountId).toBe('gl_RULE');
    expect(decision.authorityConflict).toBeUndefined();
  });

  it('S10 authorized pattern with no_match rule consultation → preserves S10 KE decision and ZERO resolveRule calls', async () => {
    consultRule.mockResolvedValue({
      engineMode: 'precedence',
      status: 'no_match',
      matchedRuleId: null,
      glAccountId: null,
      evidence: { candidateRuleIds: [], reason: 'no_match' },
    });
    const adapter = makePatternAdapter({ patternGl: 'gl_S10' });
    const decision = await callWithConsult(adapter);

    expect(consultRule).toHaveBeenCalledTimes(1);
    expect(resolveRule).not.toHaveBeenCalled();
    expect(decision.source).toBe('ke');
    expect(decision.glAccountId).toBe('gl_S10');
    expect(decision.matchedRuleId).toBeNull();
  });

  it.each([
    ['ambiguous', 'ambiguous', 'rule_engine_ambiguous_vs_knowledge', ['rule_1', 'rule_2']],
    ['invalid', 'missing_effective_gl', 'active_rule_missing_effective_gl_vs_knowledge', ['rule_1']],
    ['unavailable', 'engine_disabled', 'rule_engine_unavailable_vs_knowledge', []],
  ] as const)(
    'Rule consultation status=%s with S10 pattern → pending conflict (never falls back to KE silently) and ZERO resolveRule calls',
    async (status, reason, expectedConflictReason, candidateRuleIds) => {
      consultRule.mockResolvedValue({
        engineMode: 'precedence',
        status,
        matchedRuleId: null,
        glAccountId: null,
        evidence: { candidateRuleIds: [...candidateRuleIds], reason },
      });
      const adapter = makePatternAdapter({ patternGl: 'gl_S10' });
      const decision = await callWithConsult(adapter);

      expect(consultRule).toHaveBeenCalledTimes(1);
      expect(resolveRule).not.toHaveBeenCalled();
      expect(decision.source).toBe('pending');
      expect(decision.glAccountId).toBeNull();
      expect(decision.matchedRuleId).toBeNull();
      expect(decision.authorityConflict).toMatchObject({
        conflictReason: expectedConflictReason,
      });
    },
  );
});
