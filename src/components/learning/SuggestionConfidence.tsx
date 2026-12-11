'use client';

import { useLanguageStore } from '@/store/language-store';

export function SuggestionConfidence({ score, className = '' }: { score: number | null; className?: string }) {
  const t = useLanguageStore(state => state.t);
  const language = useLanguageStore(state => state.language);
  const high = score !== null && score >= 0.7;
  return (
    <span className={`text-xs ${className} ${high ? 'text-success-text' : 'text-yellow-600'}`}>
      {score === null
        ? language === 'es'
          ? 'Confianza no disponible. Revisá la sugerencia manualmente.'
          : 'Confidence unavailable. Review the suggestion manually.'
        : t(high ? 'learning.suggestionBanner.confidence' : 'learning.suggestionBanner.lowConfidence', {
          percent: Math.round(score * 100),
        })}
    </span>
  );
}
