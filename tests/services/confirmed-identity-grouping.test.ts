import { describe, expect, it } from 'vitest';
import { groupConfirmedIdentities } from '@/lib/services/confirmed-identity-grouping';
import type { EntityCandidate } from '@/lib/services/entity-detector';
const candidate = (name: string, count = 1, creditPct = 1): EntityCandidate => ({
  id: `raw-${name}`, canonicalName: name, occurrences: count,
  directionProfile: { creditPct, debitPct: 1 - creditPct },
  sampleDescriptions: [`Original ${name}`], totalAmount: 25 * count,
});
const identity = { id: 'identity-1', canonicalName: 'Example Person', aliases: ['Alias One', 'Alias Two'], source: 'company_knowledge', mergedIntoId: null };
describe('confirmed identity grouping before occurrence cutoff', () => {
  it('combines singleton aliases, keeps original samples, amounts and direction weights with stable identity ID', () => {
    const first = candidate('Alias One', 1, 1), second = candidate('Alias Two', 1, 0);
    const result = groupConfirmedIdentities([first, second], [identity], 2);
    expect(result).toEqual([{ id: 'identity-1', resolvedEntityId: 'identity-1', identityStatus: 'KNOWN',
      canonicalName: 'Example Person', occurrences: 2, totalAmount: 50,
      directionProfile: { creditPct: 0.5, debitPct: 0.5 }, sampleDescriptions: ['Original Alias One', 'Original Alias Two'] }]);
    expect(groupConfirmedIdentities([second, first], [identity], 2)[0]?.id).toBe('identity-1');
    expect(first.canonicalName).toBe('Alias One');
  });
  it('retains a confirmed singleton, while preserving the cutoff for unknown and similar names', () => {
    expect(groupConfirmedIdentities([candidate(' alias   one '), candidate('Alias Ones'), candidate('Unrecognized'), candidate('Repeated', 2)], [identity], 2))
      .toEqual([expect.objectContaining({ resolvedEntityId: 'identity-1', occurrences: 1 }), candidate('Repeated', 2)]);
  });
  it.each(['ai', 'unknown-source'])('never merges merely proposed or unrecognized provenance (%s)', source => {
    const rows = [candidate('Alias One'), candidate('Alias Two')];
    expect(groupConfirmedIdentities(rows, [{ ...identity, source }], 2)).toEqual([]);
  });
  it('keeps ambiguous exact names separate and rejects retired identities', () => {
    const conflict = { ...identity, id: 'identity-2', canonicalName: 'Other', aliases: ['Alias One'] };
    expect(groupConfirmedIdentities([candidate('Alias One', 2)], [identity, conflict], 2)).toEqual([candidate('Alias One', 2)]);
    expect(groupConfirmedIdentities([candidate('Alias One')], [{ ...identity, mergedIntoId: 'other' }], 2)).toEqual([]);
  });
  it('keeps distinct known identities separate even with similar spellings and preserves direction weighting', () => {
    const other = { ...identity, id: 'identity-2', canonicalName: 'Example People', aliases: ['Alias Three'] };
    const result = groupConfirmedIdentities([candidate('Alias One', 3, 1), candidate('Alias Two', 1, 0), candidate('Alias Three')], [identity, other], 2);
    expect(result[0]).toMatchObject({ occurrences: 4, totalAmount: 100, directionProfile: { creditPct: 0.75, debitPct: 0.25 } });
    expect(result[1]).toMatchObject({ id: 'identity-2', occurrences: 1 });
  });
});
