// Model Fallback — Unified fallback logic for IA suggestions
// Unifies the 3 previously divergent chains: suggest-role, ai-assistant, conversational
// When ALL models fail, provides graceful degradation instead of hard errors

import { logger } from '@/lib/logger';

export interface FallbackResult {
  /** Token que identifica qué cadena/fallback se usó */
  sourceToken: string;
  /** Role suggestion result, may be null if completely unavailable */
  role?: string | null;
  /** Confidence score, 0-1 range */
  confidence?: number;
  /** Explanation/rationale for the fallback used */
  explanation?: string;
  /** Whether this was a fallback (true) or direct model success (false) */
  isFallback: boolean;
}

/**
 * Unified fallback selection when all IA models fail.
 * 
 * Priority order:
 * 1. Local heuristic-based suggestion (instruction-like phrase detection)
 * 2. Generic role suggestion based on context keywords  
 * 3. Most conservative: "OTRO" with low confidence
 * 
 * This replaces the 3 separate divergent chains with a single,
 * predictable fallback behavior.
 * 
 * @param trimmedDesc Entity description/context
 * @param locale Language locale ('en' | 'es')
 * @param companyRoles Existing roles for this company
 * @param entityRoles Base entity roles
 * @returns FallbackResult with suggestion or null guidance
 */
export function unifiedFallback(
  trimmedDesc: string,
  locale: 'en' | 'es',
  companyRoles: string[],
  entityRoles: string[]
): FallbackResult {
  const normalizedDesc = trimmedDesc.toLowerCase();

  // S1: Check for instruction-like phrases that should NOT become persistent instructions
  const instructionLikePatterns = [
    // English patterns
    /\b(click|press|submit|save|delete|update|configure|set up|create|add)\b/i,
    // Spanish patterns
    /\b(clic|presionar|enviar|guardar|eliminar|actualizar|configurar|crear|agregar)\b/i,
    // Common UI instruction phrases
    /\b(do this|make sure|ensure that|verify that|check that)\b/i,
  ];

  const hasInstructionLike = instructionLikePatterns.some(pattern => pattern.test(normalizedDesc));

  if (hasInstructionLike) {
    // Non-blocking advisory: warn but don't persist as instruction
    logger.info('[MODEL_FALLBACK advisory]', {
      type: 'instruction-like-phrase-detected',
      description: trimmedDesc.substring(0, 200),
      locale,
    });

    return {
      sourceToken: 'INSTRUCTION_LIKE_ADVISORY',
      role: null, // No persistir como rol instruccional
      confidence: 0.1,
      explanation: locale === 'es'
        ? 'Frase instruction-like detectada: se retorna warning, no rol persistente'
        : 'Instruction-like phrase detected: returning advisory warning, not persistent role',
      isFallback: true,
    };
  }

  // S2: Try generic role suggestion based on context keywords
  const genericRoleMap: Record<string, { role: string; confidence: number }> = {
    // English
    loan: { role: 'LOAN_PAYMENT', confidence: 0.6 },
    rent: { role: 'RENT_PAYMENT', confidence: 0.7 },
    expense: { role: 'OPERATING_EXPENSE', confidence: 0.65 },
    income: { role: 'REVENUE', confidence: 0.7 },
    'tax payment': { role: 'TAX_PAYMENT', confidence: 0.6 },
    deposit: { role: 'OWNER_CONTRIBUTION', confidence: 0.55 },
    transfer: { role: 'TRANSFER', confidence: 0.65 },
    // Spanish
    prestamo: { role: 'LOAN_PAYMENT', confidence: 0.6 },
    renta: { role: 'RENT_PAYMENT', confidence: 0.7 },
    gasto: { role: 'OPERATING_EXPENSE', confidence: 0.65 },
    ingreso: { role: 'REVENUE', confidence: 0.7 },
    'pago de impuesto': { role: 'TAX_PAYMENT', confidence: 0.6 },
    deposito: { role: 'OWNER_CONTRIBUTION', confidence: 0.55 },
    transferencia: { role: 'TRANSFER', confidence: 0.65 },
  };

  // Check for keyword matches in description
  for (const [keyword, suggestion] of Object.entries(genericRoleMap)) {
    if (normalizedDesc.includes(keyword)) {
      logger.info('[MODEL_FALLBACK generic-suggestion]', {
        type: 'keyword-match',
        keyword,
        suggestedRole: suggestion.role,
        confidence: suggestion.confidence,
        locale,
      });

      return {
        sourceToken: 'GENERIC_ROLE_FALLBACK',
        role: suggestion.role,
        confidence: suggestion.confidence,
        explanation: locale === 'es'
          ? `Palabra clave "${keyword}" detectada: sugerido rol ${suggestion.role}`
          : `Keyword "${keyword}" detected: suggested role ${suggestion.role}`,
        isFallback: true,
      };
    }
  }

  // S3: Last resort - conservative suggestion
  // Determine most appropriate "OTHER" role based on available roles
  const availableRoles = [...entityRoles, ...companyRoles];
  const fallbackRole = availableRoles.length > 0 ? availableRoles[0] : 'OTRO';
  const fallbackConfidence = availableRoles.length > 0 ? 0.3 : 0.1;

  logger.info('[MODEL_FALLBACK last-resort]', {
    type: 'conservative-fallback',
    fallbackRole,
    fallbackConfidence,
    availableRolesCount: availableRoles.length,
    locale,
  });

  return {
    sourceToken: 'CONSERVATIVE_FALLBACK',
    role: fallbackRole,
    confidence: fallbackConfidence,
    explanation: locale === 'es'
      ? 'Sin modelos disponibles: usando rol conservador por defecto'
      : 'No models available: using conservative default role',
    isFallback: true,
  };
}

/**
 * Process IA result through unified fallback chain.
 * If IA result is valid, return as-is. If not, apply unified fallback.
 * 
 * Replaces the need for 3 separate fallback implementations
 * (suggest-role, ai-assistant, conversational) with one shared implementation.
 * 
 * @param aiResult Raw IA result, may be null if all models failed
 * @param trimmedDesc Entity description/context
 * @param locale Language locale
 * @param companyRoles Existing company roles
 * @param entityRoles Base entity roles
 * @returns Processed result with unified fallback applied if needed
 */
export function processThroughUnifiedFallback(
  aiResult: { role?: string; confidence?: number } | null,
  trimmedDesc: string,
  locale: 'en' | 'es',
  companyRoles: string[],
  entityRoles: string[]
): FallbackResult {
  // If we have a valid IA result, return it directly (no fallback needed)
  if (aiResult && aiResult.role && aiResult.confidence !== undefined) {
    return {
      sourceToken: 'DIRECT_MODEL_RESULT',
      role: aiResult.role,
      confidence: aiResult.confidence,
      explanation: 'Modelo IA respondió exitosamente',
      isFallback: false,
    };
  }

  // All models failed - apply unified fallback
  return unifiedFallback(
    trimmedDesc,
    locale,
    companyRoles,
    entityRoles
  );
}

export default unifiedFallback;