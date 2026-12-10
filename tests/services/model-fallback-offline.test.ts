import { beforeEach, describe, expect, it, vi } from 'vitest';

const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger }));

import { processThroughUnifiedFallback, unifiedFallback } from '@/lib/ai/model-fallback';

beforeEach(() => vi.clearAllMocks());

describe('model fallback with the supported logger API', () => {
  it('preserves direct model results without logging or applying fallback heuristics', () => {
    expect(processThroughUnifiedFallback({ role: 'CUSTOM', confidence: 0 }, 'delete rent', 'en', [], [])).toEqual({
      sourceToken: 'DIRECT_MODEL_RESULT', role: 'CUSTOM', confidence: 0,
      explanation: 'Modelo IA respondió exitosamente', isFallback: false,
    });
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it.each([
    ['en', 'delete rent', 'Instruction-like phrase detected: returning advisory warning, not persistent role'],
    ['es', 'guardar renta', 'Frase instruction-like detectada: se retorna warning, no rol persistente'],
  ] as const)('preserves the null-role advisory before keywords (%s)', (locale, description, explanation) => {
    expect(processThroughUnifiedFallback(null, description, locale, ['COMPANY'], ['ENTITY'])).toEqual({
      sourceToken: 'INSTRUCTION_LIKE_ADVISORY', role: null, confidence: 0.1, explanation, isFallback: true,
    });
    expect(logger.info).toHaveBeenCalledExactlyOnceWith('[MODEL_FALLBACK advisory]', {
      type: 'instruction-like-phrase-detected', description, locale,
    });
  });

  it.each([
    ['loan', 'prestamo', 'LOAN_PAYMENT', 0.6],
    ['rent', 'renta', 'RENT_PAYMENT', 0.7],
    ['expense', 'gasto', 'OPERATING_EXPENSE', 0.65],
    ['income', 'ingreso', 'REVENUE', 0.7],
    ['tax payment', 'pago de impuesto', 'TAX_PAYMENT', 0.6],
    ['deposit', 'deposito', 'OWNER_CONTRIBUTION', 0.55],
    ['transfer', 'transferencia', 'TRANSFER', 0.65],
  ] as const)('preserves keyword suggestions and locale text for %s / %s', (english, spanish, role, confidence) => {
    for (const locale of ['en', 'es'] as const) {
      const keyword = locale === 'en' ? english : spanish;
      // Existing insertion order means Spanish renta matches English rent first.
      const matchedKeyword = locale === 'es' && spanish === 'renta' ? 'rent'
        : locale === 'es' && spanish === 'deposito' ? 'deposit'
        : locale === 'es' && spanish === 'transferencia' ? 'transfer' : keyword;
      expect(unifiedFallback(keyword.toUpperCase(), locale, ['COMPANY'], ['ENTITY'])).toEqual({
        sourceToken: 'GENERIC_ROLE_FALLBACK', role, confidence,
        explanation: locale === 'es'
          ? `Palabra clave "${matchedKeyword}" detectada: sugerido rol ${role}`
          : `Keyword "${matchedKeyword}" detected: suggested role ${role}`,
        isFallback: true,
      });
      expect(logger.info).toHaveBeenLastCalledWith('[MODEL_FALLBACK generic-suggestion]', {
        type: 'keyword-match', keyword: matchedKeyword, suggestedRole: role, confidence, locale,
      });
    }
    expect(logger.info).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['en', ['COMPANY'], ['ENTITY'], 'ENTITY', 0.3],
    ['es', ['COMPANY'], [], 'COMPANY', 0.3],
    ['es', [], [], 'OTRO', 0.1],
  ] as const)('preserves conservative role precedence and defaults (%s, %s, %s)', (locale, company, entity, role, confidence) => {
    expect(processThroughUnifiedFallback({ role: 'INCOMPLETE' }, 'xyz', locale, [...company], [...entity])).toEqual({
      sourceToken: 'CONSERVATIVE_FALLBACK', role, confidence,
      explanation: locale === 'es'
        ? 'Sin modelos disponibles: usando rol conservador por defecto'
        : 'No models available: using conservative default role',
      isFallback: true,
    });
    expect(logger.info).toHaveBeenCalledExactlyOnceWith('[MODEL_FALLBACK last-resort]', {
      type: 'conservative-fallback', fallbackRole: role, fallbackConfidence: confidence,
      availableRolesCount: company.length + entity.length, locale,
    });
  });
});
