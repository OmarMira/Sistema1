'use client';

import { useLanguageStore } from '@/store/language-store';

/** Restore the originating settings tab, including after a full page load. */
export function KnowledgeReturnLink() {
  const language = useLanguageStore((state) => state.language);
  return (
    <nav aria-label={language === 'en' ? 'Return navigation' : 'Navegación de regreso'} className="px-6 pt-6">
      <a
        href="/#settings/knowledge-engine"
        className="inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span aria-hidden="true">←</span>
        {language === 'en' ? 'Back to Knowledge Engine' : 'Volver al Motor de Conocimiento'}
      </a>
    </nav>
  );
}
