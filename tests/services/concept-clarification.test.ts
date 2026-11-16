import { describe, expect, it } from 'vitest';
import {
  detectConcepts,
  needsBreakdownClarification,
  resolveConceptTreatment,
  selectActivePlanAccounts,
} from '@/lib/services/concept-clarification';
import type { GuidanceAccount } from '@/lib/services/entity-account-guidance';

// Synthetic, fully fictitious fixture: empresa "ACME FICTICIA S.A." and its own
// synthetic Plan de Cuentas. No real codes, no real company data (S9).
const ACME_PLAN: GuidanceAccount[] = [
  { id: 'a1', code: '2101', name: 'Préstamos bancarios LP', accountType: 'liability', normalBalance: 'credit', parentId: null },
  { id: 'a2', code: '6601', name: 'Intereses de préstamos bancarios', accountType: 'expense', normalBalance: 'debit', parentId: null },
  { id: 'a3', code: '4010', name: 'Ventas ficticias', accountType: 'revenue', normalBalance: 'credit', parentId: null },
];

describe('detectConcepts (synthetic battery)', () => {
  it('detects principal/capital signal in Spanish', () => {
    const result = detectConcepts(['CUOTA PRESTAMO ACME capital 500.000']);
    expect(result.concepts).toContain('loan-principal');
    expect(result.concepts).not.toContain('loan-interest');
  });

  it('detects interest signal with accent and case-insensitively', () => {
    const result = detectConcepts(['INTERÉS PRÉSTAMO ACME']);
    expect(result.concepts).toContain('loan-interest');
  });

  it('detects interest signal in English', () => {
    const result = detectConcepts(['loan interest ACME']);
    expect(result.concepts).toContain('loan-interest');
  });

  it('detects both concepts when capital and interest coexist', () => {
    const result = detectConcepts(['Cuota prestamo ACME: capital e intereses']);
    expect(result.concepts).toEqual(expect.arrayContaining(['loan-principal', 'loan-interest']));
  });

  it('returns no concepts for unrelated movements', () => {
    const result = detectConcepts(['Transferencia entre cuentas propias']);
    expect(result.concepts).toEqual([]);
  });

  it('handles empty samples without throwing', () => {
    expect(detectConcepts([]).concepts).toEqual([]);
  });
});

describe('needsBreakdownClarification (S8: never invent a distribution)', () => {
  it('asks for the breakdown when capital and interest coexist and no split is given', () => {
    const result = needsBreakdownClarification(['Cuota prestamo ACME: capital e intereses'], 'es');
    expect(result.needs).toBe(true);
    expect(result.question).toMatch(/capital/i);
    expect(result.question).toMatch(/inter[eé]s/i);
  });

  it('asks in English when locale is en', () => {
    const result = needsBreakdownClarification(['loan payment: principal and interest'], 'en');
    expect(result.needs).toBe(true);
    expect(result.question).toMatch(/principal/i);
    expect(result.question).toMatch(/interest/i);
  });

  it('does not ask when only one concept is present', () => {
    expect(needsBreakdownClarification(['INTERÉS PRÉSTAMO ACME'], 'es').needs).toBe(false);
    expect(needsBreakdownClarification(['Amortización de capital préstamo ACME'], 'es').needs).toBe(false);
  });

  it('asks when samples carry no recognizable concept at all', () => {
    const result = needsBreakdownClarification(['Movimiento 1234'], 'es');
    expect(result.needs).toBe(true);
    expect(result.question).not.toBeNull();
  });
});

describe('selectActivePlanAccounts (S8: accounts only from the company active plan)', () => {
  it('accepts proposed codes present in the active plan', () => {
    const result = selectActivePlanAccounts(['2101'], ACME_PLAN);
    expect(result.accepted.map((a) => a.code)).toEqual(['2101']);
    expect(result.rejected).toEqual([]);
  });

  it('rejects proposed codes absent from the active plan, with no fallback', () => {
    const result = selectActivePlanAccounts(['2040'], ACME_PLAN);
    expect(result.accepted).toEqual([]);
    expect(result.rejected).toEqual(['2040']);
  });

  it('rejects non-string garbage and trims codes', () => {
    const result = selectActivePlanAccounts([123, null, ' 2101 ', ''], ACME_PLAN);
    expect(result.accepted.map((a) => a.code)).toEqual(['2101']);
    expect(result.rejected).toEqual(['123', 'null', '']);
  });

  it('accepts nothing when the active plan is empty', () => {
    const result = selectActivePlanAccounts(['2101', '6601'], []);
    expect(result.accepted).toEqual([]);
    expect(result.rejected).toEqual(['2101', '6601']);
  });
});

describe('resolveConceptTreatment (golden synthetic path, S8+S9)', () => {
  const mixedSamples = ['CUOTA PRESTAMO ACME capital 400.000 + intereses 50.000'];

  it('asks for the breakdown and never invents an amount distribution', () => {
    const result = resolveConceptTreatment({
      samples: mixedSamples,
      proposedAccountCodes: ['2101', '6601'],
      activeAccounts: ACME_PLAN,
      locale: 'es',
    });
    expect(result.needsBreakdownClarification).toBe(true);
    expect(result.question).not.toBeNull();
    // Plan-present proposals may surface as candidates, but amounts must never be allocated.
    expect(result.acceptedAccountCodes).toEqual(['2101', '6601']);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toMatch(/"(splits|allocation|distribution|amount)"/i);
  });

  it('rejects proposals outside the active plan even when both concepts are detected', () => {
    const result = resolveConceptTreatment({
      samples: mixedSamples,
      proposedAccountCodes: ['2040', '3040'],
      activeAccounts: ACME_PLAN,
      locale: 'es',
    });
    expect(result.acceptedAccountCodes).toEqual([]);
    expect(result.rejectedAccountCodes).toEqual(['2040', '3040']);
    expect(result.needsBreakdownClarification).toBe(true);
  });

  it('does not invent a distribution for single-concept movements either', () => {
    const result = resolveConceptTreatment({
      samples: ['INTERÉS PRÉSTAMO ACME 50.000'],
      proposedAccountCodes: ['6601'],
      activeAccounts: ACME_PLAN,
      locale: 'en',
    });
    expect(result.needsBreakdownClarification).toBe(false);
    expect(result.acceptedAccountCodes).toEqual(['6601']);
    expect(JSON.stringify(result)).not.toMatch(/"(splits|allocation|distribution|amount)"/i);
  });

  it('treats unknown movements as needing clarification, never as an invented account', () => {
    const result = resolveConceptTreatment({
      samples: ['Movimiento 9876'],
      proposedAccountCodes: ['4010'],
      activeAccounts: ACME_PLAN,
      locale: 'es',
    });
    expect(result.needsBreakdownClarification).toBe(true);
    expect(result.question).not.toBeNull();
  });

  it('exposes no accuracy percentage claim (S9: not measured)', () => {
    const result = resolveConceptTreatment({
      samples: mixedSamples,
      proposedAccountCodes: [],
      activeAccounts: ACME_PLAN,
      locale: 'es',
    });
    expect(JSON.stringify(result)).not.toMatch(/accuracy|precisi[oó]n|confidence/i);
  });
});
