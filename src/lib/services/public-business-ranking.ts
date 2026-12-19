import { detectCadence } from './movement-group-interpretation';

type Candidate = { name: string; summary: string; sourceSummary?: string };
type LocalMovement = { description: string; date: string; amount: number; bankAccountId: string; currency: string };

const words = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/\p{L}{4,}/gu) ?? [];
const resembles = (left: string, right: string) => left === right || (left.length >= 5 && right.length >= 5 && left.slice(0, 5) === right.slice(0, 5));

// Presentation only: no match is selected, stored or sent back to the public search.
export function rankPublicBusinesses<T extends Candidate>(options: readonly T[], rows: readonly LocalMovement[], observedName: string): readonly T[] {
  if (options.length < 2 || !rows.length) return options;
  const observed = words(observedName);
  const vocabularies = options.map(option => [...new Set(words(option.name + ' ' + option.summary + ' ' + (option.sourceSummary ?? '')))]);
  const movements = rows.filter(row => row.amount !== 0).map(row => ({
    scope: JSON.stringify([row.bankAccountId, row.currency, Math.sign(row.amount)]),
    day: Date.parse(row.date.slice(0, 10) + 'T00:00:00Z'),
    tokens: [...new Set(words(row.description))].filter(token => !observed.some(part => resembles(token, part))),
  }));
  const evidence = options.map((option, index) => {
    const distinctive = vocabularies[index].filter(word => !vocabularies.some((list, other) =>
      other !== index && list.some(term => resembles(word, term))));
    const supporting = movements.map(row => ({ ...row,
      terms: new Set(row.tokens.filter(token => distinctive.some(word => resembles(token, word))).map(token => token.slice(0, 5))),
    })).filter(row => row.terms.size > 0);
    const scopes = new Map<string, Map<string, Set<number>>>();
    for (const row of supporting) {
      if (!Number.isFinite(row.day)) continue;
      const terms = scopes.get(row.scope) ?? new Map<string, Set<number>>();
      for (const term of row.terms) {
        const dates = terms.get(term) ?? new Set<number>();
        dates.add(row.day);
        terms.set(term, dates);
      }
      scopes.set(row.scope, terms);
    }
    const monthly = [...scopes.values()].some(terms => [...terms.values()].some(dates => detectCadence([...dates]).cadence === 'monthly'));
    const strongest = supporting.reduce((count, row) => Math.max(count, row.terms.size), 0);
    return { option, index, strongest, monthly };
  });
  return evidence.sort((a, b) => b.strongest - a.strongest || Number(b.monthly) - Number(a.monthly) || a.index - b.index).map(item => item.option);
}
