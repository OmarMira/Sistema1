'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { useLanguageStore } from '@/store/language-store';
import type { prepareEconomicSuggestion } from '@/memory/economic-prepared';
import type { acknowledgeEconomicSuggestion } from '@/memory/economic-delivered';
import type { presentEconomicSuggestion } from '@/memory/economic-presented';

type Prepared = Awaited<ReturnType<typeof prepareEconomicSuggestion>> & { candidateIds: string[] };
type Delivery = Awaited<ReturnType<typeof acknowledgeEconomicSuggestion>>;
type Presentation = Awaited<ReturnType<typeof presentEconomicSuggestion>>;
type Suggestion = Prepared['suggestion'];
type Candidate = Suggestion['candidates'][number];
type Job =
  | { stage: 'prepared'; body: Parameters<typeof prepareEconomicSuggestion>[0] }
  | { stage: 'delivered'; body: Parameters<typeof acknowledgeEconomicSuggestion>[0]; prepared: Prepared }
  | { stage: 'presented'; body: Parameters<typeof presentEconomicSuggestion>[0]; prepared: Prepared; deliveryId: string };
type Failure = 'denied' | 'requestError' | 'presentationError';
type Progress = { job?: Job; prepared?: Prepared; deliveryId?: string; shown?: number; failure?: Failure };

// Feature-local translations so this panel does not modify the shared locale dictionaries.
const copy = {
  es: {
    open: 'Entender movimiento', close: 'Cerrar explicación', retry: 'Reintentar',
    loading: 'Buscando una explicación…', denied: 'No tenés permiso para consultar esta explicación.',
    requestError: 'No se pudo consultar la explicación.', presentationError: 'No se pudo registrar lo que se mostró.',
    first: 'Mostrar primera alternativa', all: 'Mostrar todas las alternativas',
    partial: 'Se muestra solo la primera alternativa. Para verlas todas, cerrá y volvé a abrir la explicación.',
    unchanged: 'La clasificación no cambia.', excluded: 'Alternativas descartadas por dirección',
    debit: 'Salida', credit: 'Entrada', neutral: 'Sin entrada ni salida',
    headings: {
      exact_match: 'Coincidencia exacta', conflict: 'Hay más de una explicación',
      already_confirmed: 'Movimiento ya confirmado', opposite_direction: 'Dirección opuesta',
      no_exact_match: 'Sin coincidencia exacta',
    },
  },
  en: {
    open: 'Understand movement', close: 'Close explanation', retry: 'Retry',
    loading: 'Looking for an explanation…', denied: 'You do not have permission to view this explanation.',
    requestError: 'Could not load the explanation.', presentationError: 'Could not record what was shown.',
    first: 'Show first alternative', all: 'Show all alternatives',
    partial: 'Only the first alternative is shown. To see them all, close and reopen the explanation.',
    unchanged: 'Classification does not change.', excluded: 'Alternatives excluded by direction',
    debit: 'Outflow', credit: 'Inflow', neutral: 'Neither inflow nor outflow',
    headings: {
      exact_match: 'Exact match', conflict: 'More than one explanation',
      already_confirmed: 'Movement already confirmed', opposite_direction: 'Opposite direction',
      no_exact_match: 'No exact match',
    },
  },
};

export function useEconomicMovementCopy() {
  return useLanguageStore((s) => s.language === 'en' ? copy.en : copy.es);
}

function validIds(ids: unknown): ids is string[] {
  return Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.length > 0) && new Set(ids).size === ids.length;
}

function matchingReceipt(receipt: Delivery | Presentation, job: Extract<Job, { stage: 'delivered' | 'presented' }>) {
  return receipt?.status === job.stage.toUpperCase() && !!receipt.id && receipt.companyId === job.prepared.companyId &&
    receipt.actorId === job.prepared.actorId && receipt.recipientId === job.prepared.recipientId &&
    receipt.emissionId === job.body.emissionId && validIds(receipt.candidateIds) &&
    receipt.candidateIds.length === job.body.candidateIds.length && job.body.candidateIds.every(id => receipt.candidateIds.includes(id));
}

function presentationJob(prepared: Prepared, deliveryId: string, shown: number): Job {
  return { stage: 'presented', prepared, deliveryId,
    body: { emissionId: prepared.id, candidateIds: prepared.candidateIds.slice(0, shown) } };
}

function CandidateEvidence({ candidate, currency, labels }: { candidate: Candidate; currency: string; labels: typeof copy.es | typeof copy.en }) {
  const evidence = [...new Map(candidate.support.flatMap(({ evidence }) => evidence.map(item => [item.transactionId, item] as const))).values()];
  return (
    <div className="space-y-1">
      <p className="font-medium">{candidate.explanation}</p>
      <ul className="list-disc pl-5 text-muted-foreground">
        {evidence.map(item => <li key={item.transactionId}>
          <time dateTime={item.date}>{item.date.slice(0, 10)}</time> · {item.description} · {labels[item.direction]} · {item.amount} {currency}
        </li>)}
      </ul>
    </div>
  );
}

export function EconomicMovementPanel({ companyId, accountId, movementId, retryKey, onClose }: {
  companyId: string; accountId: string; movementId: string; retryKey: string; onClose: () => void;
}) {
  const labels = useEconomicMovementCopy();
  const [progress, setProgress] = useState<Progress>(() => ({ job: { stage: 'prepared', body: { movementId, retryKey } } }));
  const { job, prepared, deliveryId, shown, failure } = progress;

  // Invalidate pending work during the same commit that removes or replaces it.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!job || failure) return;
    const controller = new AbortController();
    const active = () => mounted.current && !controller.signal.aborted;
    let started = false;
    async function run(pending: Job) {
      if (!active() || started || (pending.stage === 'presented' && document.hidden)) return;
      started = true;
      const fail = (reason: Failure) => {
        if (active()) setProgress(current => ({ ...current, failure: reason, job: reason === 'denied' ? undefined : current.job }));
      };
      try {
        const query = new URLSearchParams({ companyId });
        const response = await fetch(`/api/banks/economic/${pending.stage}?${query}`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pending.body), signal: controller.signal,
        });
        if (response.status === 401 || response.status === 403) return fail('denied');
        if (!response.ok) throw new Error('Economic movement receipt unavailable');
        const receipt = await response.json();
        if (!active()) return;
        switch (pending.stage) {
          case 'prepared': {
            const result = receipt as Prepared;
            if (result?.status !== 'PREPARED' || !result.id || result.companyId !== companyId ||
                result.movementId !== movementId || result.suggestion?.movement?.transactionId !== movementId ||
                result.suggestion.movement.bankAccountId !== accountId ||
                !Object.hasOwn(copy.es.headings, result.suggestion.reason) || !Array.isArray(result.suggestion.candidates) ||
                !validIds(result.candidateIds) || result.candidateIds.length !== result.suggestion.candidates.length) {
              throw new Error('Unexpected preparation receipt');
            }
            setProgress({ job: { stage: 'delivered', prepared: result,
              body: { emissionId: result.id, candidateIds: result.candidateIds } } });
            break;
          }
          case 'delivered': {
            const result = receipt as Delivery;
            if (!matchingReceipt(result, pending)) throw new Error('Unexpected delivery receipt');
            const snapshot = pending.prepared;
            const count = snapshot.candidateIds.length;
            setProgress(count > 1 ? { prepared: snapshot, deliveryId: result.id } : {
              prepared: snapshot, deliveryId: result.id, shown: count, job: presentationJob(snapshot, result.id, count),
            });
            break;
          }
          case 'presented': {
            const result = receipt as Presentation;
            if (!matchingReceipt(result, pending) || result.deliveryId !== pending.deliveryId) throw new Error('Unexpected presentation receipt');
            setProgress(current => ({ ...current, job: undefined }));
          }
        }
      } catch {
        fail(pending.stage === 'presented' ? 'presentationError' : 'requestError');
      }
    }
    const start = () => { void run(job); };
    // Presentation runs after the visible candidate list commits, never from a fetch callback.
    queueMicrotask(start);
    if (job.stage === 'presented') document.addEventListener('visibilitychange', start);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', start);
    };
  }, [accountId, companyId, failure, job, movementId]);

  function show(count: number) {
    if (!prepared || !deliveryId || shown !== undefined) return;
    setProgress({ prepared, deliveryId, shown: count, job: presentationJob(prepared, deliveryId, count) });
  }

  const suggestion = prepared?.suggestion;
  return (
    <section aria-label={labels.open} className="space-y-3 rounded-lg border bg-card p-4 text-sm whitespace-normal">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="font-semibold">{suggestion ? labels.headings[suggestion.reason] : labels.open}</h4>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>{labels.close}</Button>
      </div>
      {failure && <div role="alert" className="flex flex-wrap items-center gap-2">
        <p>{labels[failure]}</p>
        {job && <Button type="button" size="sm" variant="outline" onClick={() => setProgress(current => ({ ...current, failure: undefined }))}>{labels.retry}</Button>}
      </div>}
      {!suggestion && !failure && <p role="status">{labels.loading}</p>}
      {suggestion && prepared && <>
        <p>{suggestion.movement.description} · {labels[suggestion.movement.direction]} · {suggestion.movement.amount} {suggestion.movement.currency}</p>
        {shown === undefined ? <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => show(1)}>{labels.first}</Button>
          <Button type="button" size="sm" variant="outline" onClick={() => show(prepared.candidateIds.length)}>{labels.all}</Button>
        </div> : <>
          {suggestion.candidates.slice(0, shown).map((candidate, ordinal) =>
            <CandidateEvidence key={prepared.candidateIds[ordinal]} candidate={candidate} currency={suggestion.movement.currency} labels={labels} />)}
          {shown < prepared.candidateIds.length && <p className="text-muted-foreground">{labels.partial}</p>}
        </>}
        {suggestion.directionExclusions.length > 0 && <div className="space-y-1">
          <h5 className="font-medium">{labels.excluded}</h5>
          {suggestion.directionExclusions.map(exclusion => <div key={`${exclusion.permittedDirection}:${exclusion.explanation}`}>
            <p className="text-muted-foreground">{labels[exclusion.permittedDirection]}</p>
            <CandidateEvidence candidate={exclusion} currency={suggestion.movement.currency} labels={labels} />
          </div>)}
        </div>}
      </>}
      <p className="text-muted-foreground">{labels.unchanged}</p>
    </section>
  );
}
