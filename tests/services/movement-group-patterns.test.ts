import { describe, expect, it } from 'vitest';
import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';
import {
  proposeMovementGroupPatterns,
  type MovementGroupPatternInput,
} from '@/lib/services/movement-group-patterns';

function makeGroup(params: {
  id: string;
  bankAccountId?: string | null;
  direction?: EntityMovementGroup['direction'];
  description: string;
  members: Array<{ transactionId: string; date: string; amountCents: number }>;
}): EntityMovementGroup {
  return {
    id: params.id,
    bankAccountId: params.bankAccountId === undefined ? 'ba_1' : params.bankAccountId,
    direction: params.direction ?? 'debit',
    description: params.description,
    concept: null,
    occurrences: params.members.length,
    amountCents: params.members.reduce((sum, m) => sum + m.amountCents, 0),
    complete: Boolean(params.bankAccountId !== null),
    members: params.members.map((m) => ({
      transactionId: m.transactionId,
      description: params.description,
      date: m.date,
      amountCents: m.amountCents,
    })),
  };
}

describe('proposeMovementGroupPatterns (solo lectura)', () => {
  it('1. Pagos recurrentes con referencias bancarias distintas: sugiere relación solo cuando hay evidencia suficiente', () => {
    const recurringInputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_alpha',
        currency: 'USD',
        group: makeGroup({
          id: 'g-rec-1',
          description: 'ACH PAYMENT ENTITY ALPHA REF#901245',
          members: [{ transactionId: 'tx-1', date: '2025-01-10', amountCents: -50000 }],
        }),
      },
      {
        entityId: 'ent_alpha',
        currency: 'USD',
        group: makeGroup({
          id: 'g-rec-2',
          description: 'ACH PAYMENT ENTITY ALPHA REF#984312',
          members: [{ transactionId: 'tx-2', date: '2025-02-10', amountCents: -50000 }],
        }),
      },
      {
        entityId: 'ent_alpha',
        currency: 'USD',
        group: makeGroup({
          id: 'g-rec-3',
          description: 'ACH PAYMENT ENTITY ALPHA REF#771009',
          members: [{ transactionId: 'tx-3', date: '2025-03-10', amountCents: -50000 }],
        }),
      },
    ];

    const result = proposeMovementGroupPatterns(recurringInputs);
    expect(result.patterns).toHaveLength(1);
    expect(result.unmatchedGroups).toHaveLength(0);
    expect(result.patterns[0]!.groupIds).toEqual(['g-rec-1', 'g-rec-2', 'g-rec-3']);
    expect(result.patterns[0]!.confirmsMeaning).toBe(false);
    expect(result.patterns[0]!.propagatesConfirmedKnowledge).toBe(false);
    expect(result.patterns[0]!.evidence.cadence).toBe('monthly');
    expect(result.patterns[0]!.evidence.amountRangeCents?.uniform).toBe(true);
    expect(result.patterns[0]!.evidence.strippedReferenceTokens).toEqual([
      'REF#901245',
      'REF#984312',
      'REF#771009',
    ]);
    expect(result.patterns[0]!.evidence.reasons.length).toBeGreaterThanOrEqual(3);

    // Insufficient evidence: 2 irregular movements with wildly different amounts
    const weakInputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_alpha',
        currency: 'USD',
        group: makeGroup({
          id: 'g-weak-1',
          description: 'ACH PAYMENT ENTITY ALPHA REF#100001',
          members: [{ transactionId: 'tx-w1', date: '2025-01-04', amountCents: -1200 }],
        }),
      },
      {
        entityId: 'ent_alpha',
        currency: 'USD',
        group: makeGroup({
          id: 'g-weak-2',
          description: 'ACH PAYMENT ENTITY ALPHA REF#100002',
          members: [{ transactionId: 'tx-w2', date: '2025-08-29', amountCents: -98500 }],
        }),
      },
    ];

    const weakResult = proposeMovementGroupPatterns(weakInputs);
    expect(weakResult.patterns).toHaveLength(0);
    expect(weakResult.unmatchedGroups.map((u) => [u.groupId, u.reason])).toEqual([
      ['g-weak-1', 'insufficient_evidence'],
      ['g-weak-2', 'insufficient_evidence'],
    ]);
  });

  it('2. Mismo importe, conceptos distintos: mantiene los grupos separados', () => {
    const inputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_beta',
        currency: 'USD',
        group: makeGroup({
          id: 'g-loan-1',
          description: 'ENTITY BETA LOAN INSTALLMENT REF#550001',
          members: [{ transactionId: 'tx-l1', date: '2025-01-15', amountCents: -45000 }],
        }),
      },
      {
        entityId: 'ent_beta',
        currency: 'USD',
        group: makeGroup({
          id: 'g-ins-1',
          description: 'ENTITY BETA INSURANCE PREMIUM REF#550002',
          members: [{ transactionId: 'tx-i1', date: '2025-02-15', amountCents: -45000 }],
        }),
      },
    ];

    const result = proposeMovementGroupPatterns(inputs);
    expect(result.patterns).toHaveLength(0);
    expect(result.unmatchedGroups.map((u) => u.groupId)).toEqual(['g-loan-1', 'g-ins-1']);
  });

  it('3. Movimiento ambiguo: permanece visible, separado y sin clasificación forzada', () => {
    const inputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_gamma',
        currency: 'USD',
        group: makeGroup({
          id: 'g-amb-1',
          description: 'ACH PAYMENT',
          members: [{ transactionId: 'tx-a1', date: '2025-01-10', amountCents: -30000 }],
        }),
      },
      {
        entityId: 'ent_gamma',
        currency: 'USD',
        group: makeGroup({
          id: 'g-amb-2',
          description: 'ACH PAYMENT',
          members: [{ transactionId: 'tx-a2', date: '2025-02-10', amountCents: -30000 }],
        }),
      },
    ];

    const result = proposeMovementGroupPatterns(inputs);
    expect(result.patterns).toHaveLength(0);
    expect(result.unmatchedGroups).toHaveLength(2);
    expect(result.unmatchedGroups[0]).toMatchObject({
      groupId: 'g-amb-1',
      reason: 'ambiguous_description',
    });
    expect(result.unmatchedGroups[1]).toMatchObject({
      groupId: 'g-amb-2',
      reason: 'ambiguous_description',
    });
  });

  it('4. Significado confirmado en un grupo: no lo propaga a otros grupos del patrón sugerido', () => {
    const inputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_delta',
        currency: 'USD',
        confirmedMeaning: {
          itemId: 'mem_confirmed_1',
          intent: 'LOAN_PAYMENT',
          glAccountId: 'gl_2040',
        },
        group: makeGroup({
          id: 'g-conf-1',
          description: 'ACH PAYMENT ENTITY DELTA CONF:111001',
          members: [{ transactionId: 'tx-c1', date: '2025-01-05', amountCents: -60000 }],
        }),
      },
      {
        entityId: 'ent_delta',
        currency: 'USD',
        confirmedMeaning: null,
        group: makeGroup({
          id: 'g-unconf-2',
          description: 'ACH PAYMENT ENTITY DELTA CONF:111002',
          members: [{ transactionId: 'tx-c2', date: '2025-02-05', amountCents: -60000 }],
        }),
      },
      {
        entityId: 'ent_delta',
        currency: 'USD',
        confirmedMeaning: null,
        group: makeGroup({
          id: 'g-unconf-3',
          description: 'ACH PAYMENT ENTITY DELTA CONF:111003',
          members: [{ transactionId: 'tx-c3', date: '2025-03-05', amountCents: -60000 }],
        }),
      },
    ];

    const result = proposeMovementGroupPatterns(inputs);
    expect(result.patterns).toHaveLength(1);
    const pattern = result.patterns[0]!;
    expect(pattern.groupIds).toEqual(['g-conf-1', 'g-unconf-2', 'g-unconf-3']);
    expect(pattern.confirmsMeaning).toBe(false);
    expect(pattern.propagatesConfirmedKnowledge).toBe(false);
    expect(pattern.confirmedGroupIds).toEqual(['g-conf-1']);
    expect(pattern.unconfirmedGroupIds).toEqual(['g-unconf-2', 'g-unconf-3']);
    // Original unconfirmed inputs remain unconfirmed
    expect(inputs[1]!.confirmedMeaning).toBeNull();
    expect(inputs[2]!.confirmedMeaning).toBeNull();
  });

  it('5. Mismo importe y frecuencia, contratos o unidades distintos: no une ni siquiera a través de un tercer movimiento ambiguo', () => {
    const inputs: MovementGroupPatternInput[] = [
      // Unit 101 monthly payments
      {
        entityId: 'ent_epsilon',
        currency: 'USD',
        group: makeGroup({
          id: 'g-u101-1',
          description: 'LEASE PAYMENT UNIT 101 REF#700001',
          members: [{ transactionId: 'tx-u101-1', date: '2025-01-01', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_epsilon',
        currency: 'USD',
        group: makeGroup({
          id: 'g-u101-2',
          description: 'LEASE PAYMENT UNIT 101 REF#700002',
          members: [{ transactionId: 'tx-u101-2', date: '2025-02-01', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_epsilon',
        currency: 'USD',
        group: makeGroup({
          id: 'g-u101-3',
          description: 'LEASE PAYMENT UNIT 101 REF#700003',
          members: [{ transactionId: 'tx-u101-3', date: '2025-03-01', amountCents: -120000 }],
        }),
      },
      // Unit 202 monthly payments (exact same amount and dates)
      {
        entityId: 'ent_epsilon',
        currency: 'USD',
        group: makeGroup({
          id: 'g-u202-1',
          description: 'LEASE PAYMENT UNIT 202 REF#800001',
          members: [{ transactionId: 'tx-u202-1', date: '2025-01-01', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_epsilon',
        currency: 'USD',
        group: makeGroup({
          id: 'g-u202-2',
          description: 'LEASE PAYMENT UNIT 202 REF#800002',
          members: [{ transactionId: 'tx-u202-2', date: '2025-02-01', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_epsilon',
        currency: 'USD',
        group: makeGroup({
          id: 'g-u202-3',
          description: 'LEASE PAYMENT UNIT 202 REF#800003',
          members: [{ transactionId: 'tx-u202-3', date: '2025-03-01', amountCents: -120000 }],
        }),
      },
      // Ambiguous bridge candidate (same entity, account, direction, currency, amount)
      {
        entityId: 'ent_epsilon',
        currency: 'USD',
        group: makeGroup({
          id: 'g-bridge-amb',
          description: 'LEASE PAYMENT',
          members: [{ transactionId: 'tx-br-1', date: '2025-02-15', amountCents: -120000 }],
        }),
      },
    ];

    const result = proposeMovementGroupPatterns(inputs);
    expect(result.patterns).toHaveLength(2);
    expect(result.patterns[0]!.groupIds).toEqual(['g-u101-1', 'g-u101-2', 'g-u101-3']);
    expect(result.patterns[1]!.groupIds).toEqual(['g-u202-1', 'g-u202-2', 'g-u202-3']);
    expect(result.unmatchedGroups.map((u) => u.groupId)).toEqual(['g-bridge-amb']);
  });

  it('6. Diferencias de entidad, cuenta, dirección o moneda: no cruza límites, conserva entrada intacta e IDs originales', () => {
    const baseGroup = makeGroup({
      id: 'g-base',
      bankAccountId: 'ba_1',
      direction: 'debit',
      description: 'ACH SERVICE ENTITY ZETA REF#400001',
      members: [{ transactionId: 'tx-b1', date: '2025-01-10', amountCents: -25000 }],
    });

    const inputs: MovementGroupPatternInput[] = [
      { entityId: 'ent_zeta_1', currency: 'USD', group: baseGroup },
      // Different entity
      {
        entityId: 'ent_zeta_2',
        currency: 'USD',
        group: makeGroup({
          id: 'g-diff-entity',
          bankAccountId: 'ba_1',
          direction: 'debit',
          description: 'ACH SERVICE ENTITY ZETA REF#400002',
          members: [{ transactionId: 'tx-b2', date: '2025-02-10', amountCents: -25000 }],
        }),
      },
      // Different bank account
      {
        entityId: 'ent_zeta_1',
        currency: 'USD',
        group: makeGroup({
          id: 'g-diff-account',
          bankAccountId: 'ba_2',
          direction: 'debit',
          description: 'ACH SERVICE ENTITY ZETA REF#400003',
          members: [{ transactionId: 'tx-b3', date: '2025-03-10', amountCents: -25000 }],
        }),
      },
      // Different direction
      {
        entityId: 'ent_zeta_1',
        currency: 'USD',
        group: makeGroup({
          id: 'g-diff-dir',
          bankAccountId: 'ba_1',
          direction: 'credit',
          description: 'ACH SERVICE ENTITY ZETA REF#400004',
          members: [{ transactionId: 'tx-b4', date: '2025-04-10', amountCents: 25000 }],
        }),
      },
      // Different currency
      {
        entityId: 'ent_zeta_1',
        currency: 'EUR',
        group: makeGroup({
          id: 'g-diff-curr',
          bankAccountId: 'ba_1',
          direction: 'debit',
          description: 'ACH SERVICE ENTITY ZETA REF#400005',
          members: [{ transactionId: 'tx-b5', date: '2025-05-10', amountCents: -25000 }],
        }),
      },
      // Missing currency (unverifiable boundary -> fail-closed)
      {
        entityId: 'ent_zeta_1',
        currency: null,
        group: makeGroup({
          id: 'g-missing-curr',
          bankAccountId: 'ba_1',
          direction: 'debit',
          description: 'ACH SERVICE ENTITY ZETA REF#400006',
          members: [{ transactionId: 'tx-b6', date: '2025-06-10', amountCents: -25000 }],
        }),
      },
    ];

    const snapshotBefore = JSON.stringify(inputs);
    const result = proposeMovementGroupPatterns(inputs);

    expect(result.patterns).toHaveLength(0);
    expect(result.unmatchedGroups.map((u) => u.groupId)).toEqual([
      'g-missing-curr',
      'g-base',
      'g-diff-entity',
      'g-diff-account',
      'g-diff-dir',
      'g-diff-curr',
    ]);
    expect(result.unmatchedGroups.find((u) => u.groupId === 'g-missing-curr')?.reason).toBe(
      'missing_boundary_metadata',
    );
    // Input completely unmutated
    expect(JSON.stringify(inputs)).toBe(snapshotBefore);
  });

  it('7. Dos contratos o unidades identificados solo por números largos sin etiqueta, con mismo importe y cadencia: quedan separados', () => {
    const inputs: MovementGroupPatternInput[] = [
      // Contract 8801459201 (unlabeled long number, monthly, -1200.00)
      {
        entityId: 'ent_omega',
        currency: 'USD',
        group: makeGroup({
          id: 'g-num-a-1',
          description: 'ACH PAYMENT ENTITY OMEGA 8801459201 REF#300001',
          members: [{ transactionId: 'tx-na1', date: '2025-01-01', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_omega',
        currency: 'USD',
        group: makeGroup({
          id: 'g-num-a-2',
          description: 'ACH PAYMENT ENTITY OMEGA 8801459201 REF#300002',
          members: [{ transactionId: 'tx-na2', date: '2025-02-01', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_omega',
        currency: 'USD',
        group: makeGroup({
          id: 'g-num-a-3',
          description: 'ACH PAYMENT ENTITY OMEGA 8801459201 REF#300003',
          members: [{ transactionId: 'tx-na3', date: '2025-03-01', amountCents: -120000 }],
        }),
      },
      // Contract 8801459202 (different unlabeled long number, exact same amount and cadence)
      {
        entityId: 'ent_omega',
        currency: 'USD',
        group: makeGroup({
          id: 'g-num-b-1',
          description: 'ACH PAYMENT ENTITY OMEGA 8801459202 REF#400001',
          members: [{ transactionId: 'tx-nb1', date: '2025-01-01', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_omega',
        currency: 'USD',
        group: makeGroup({
          id: 'g-num-b-2',
          description: 'ACH PAYMENT ENTITY OMEGA 8801459202 REF#400002',
          members: [{ transactionId: 'tx-nb2', date: '2025-02-01', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_omega',
        currency: 'USD',
        group: makeGroup({
          id: 'g-num-b-3',
          description: 'ACH PAYMENT ENTITY OMEGA 8801459202 REF#400003',
          members: [{ transactionId: 'tx-nb3', date: '2025-03-01', amountCents: -120000 }],
        }),
      },
      // Standalone unlabeled long numbers without any explicit REF marker
      {
        entityId: 'ent_omega',
        currency: 'USD',
        group: makeGroup({
          id: 'g-unlabeled-only-1',
          description: 'ACH PAYMENT ENTITY OMEGA 7700112233',
          members: [{ transactionId: 'tx-uo1', date: '2025-01-15', amountCents: -120000 }],
        }),
      },
      {
        entityId: 'ent_omega',
        currency: 'USD',
        group: makeGroup({
          id: 'g-unlabeled-only-2',
          description: 'ACH PAYMENT ENTITY OMEGA 7700112244',
          members: [{ transactionId: 'tx-uo2', date: '2025-02-15', amountCents: -120000 }],
        }),
      },
    ];

    const result = proposeMovementGroupPatterns(inputs);
    expect(result.patterns).toHaveLength(2);
    expect(result.patterns[0]!.groupIds).toEqual(['g-num-a-1', 'g-num-a-2', 'g-num-a-3']);
    expect(result.patterns[0]!.evidence.structuralTemplate).toBe(
      'ACH PAYMENT ENTITY OMEGA 8801459201 <BANK_REF>',
    );
    expect(result.patterns[1]!.groupIds).toEqual(['g-num-b-1', 'g-num-b-2', 'g-num-b-3']);
    expect(result.patterns[1]!.evidence.structuralTemplate).toBe(
      'ACH PAYMENT ENTITY OMEGA 8801459202 <BANK_REF>',
    );
    expect(result.unmatchedGroups.map((u) => [u.groupId, u.reason])).toEqual([
      ['g-unlabeled-only-1', 'isolated_group'],
      ['g-unlabeled-only-2', 'isolated_group'],
    ]);
  });

  it('8. PAGO CONTRATO REF con números distintos, mismo importe y cadencia: quedan separados sin confundirse con referencia bancaria', () => {
    const inputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_sigma',
        currency: 'USD',
        group: makeGroup({
          id: 'g-ctr-ref-1',
          description: 'PAGO CONTRATO REF 8801459201',
          members: [
            { transactionId: 'tx-cr-1a', date: '2025-01-10', amountCents: -100000 },
            { transactionId: 'tx-cr-1b', date: '2025-02-10', amountCents: -100000 },
            { transactionId: 'tx-cr-1c', date: '2025-03-10', amountCents: -100000 },
          ],
        }),
      },
      {
        entityId: 'ent_sigma',
        currency: 'USD',
        group: makeGroup({
          id: 'g-ctr-ref-2',
          description: 'PAGO CONTRATO REF 8801459202',
          members: [
            { transactionId: 'tx-cr-2a', date: '2025-01-10', amountCents: -100000 },
            { transactionId: 'tx-cr-2b', date: '2025-02-10', amountCents: -100000 },
            { transactionId: 'tx-cr-2c', date: '2025-03-10', amountCents: -100000 },
          ],
        }),
      },
    ];

    const result = proposeMovementGroupPatterns(inputs);
    expect(result.patterns).toHaveLength(0);
    expect(result.unmatchedGroups.map((u) => [u.groupId, u.reason])).toEqual([
      ['g-ctr-ref-1', 'isolated_group'],
      ['g-ctr-ref-2', 'isolated_group'],
    ]);
  });

  it('9. Seis pagos similares y uno atípico en el mismo texto base: propone el patrón coherente y deja el atípico visible y separado', () => {
    const similarDates = ['2025-01-12', '2025-02-14', '2025-04-11', '2025-06-13', '2025-08-15', '2025-11-12'];
    const similarAmounts = [-74000, -74000, -73500, -74200, -74000, -73800];
    const inputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_kappa',
        currency: 'USD',
        group: makeGroup({
          id: 'g-atypical-1',
          description: 'WIRE TRANSFER ENTITY KAPPA CONF# K00001',
          members: [{ transactionId: 'tx-ka', date: '2025-03-04', amountCents: -19000 }],
        }),
      },
      ...similarDates.map((date, idx) => ({
        entityId: 'ent_kappa',
        currency: 'USD',
        group: makeGroup({
          id: `g-sim-${idx + 1}`,
          description: `WIRE TRANSFER ENTITY KAPPA CONF# K0001${idx}`,
          members: [{ transactionId: `tx-ks-${idx + 1}`, date, amountCents: similarAmounts[idx]! }],
        }),
      })),
    ];

    const snapshot = JSON.stringify(inputs);
    const result = proposeMovementGroupPatterns(inputs);

    expect(result.patterns).toHaveLength(1);
    expect(result.patterns[0]!.groupIds).toEqual([
      'g-sim-1',
      'g-sim-2',
      'g-sim-3',
      'g-sim-4',
      'g-sim-5',
      'g-sim-6',
    ]);
    expect(result.patterns[0]!.confirmsMeaning).toBe(false);
    expect(result.patterns[0]!.propagatesConfirmedKnowledge).toBe(false);
    expect(result.patterns[0]!.evidence.amountRangeCents?.similar).toBe(true);
    expect(result.unmatchedGroups).toHaveLength(1);
    expect(result.unmatchedGroups[0]).toMatchObject({
      groupId: 'g-atypical-1',
      reason: 'atypical_amount',
    });
    expect(JSON.stringify(inputs)).toBe(snapshot);
  });

  it('10. Dos conjuntos plausibles de importes en el mismo texto base: no elige uno a la fuerza', () => {
    const inputs: MovementGroupPatternInput[] = [
      ...['2025-01-05', '2025-03-05', '2025-07-05'].map((date, idx) => ({
        entityId: 'ent_lambda',
        currency: 'USD',
        group: makeGroup({
          id: `g-set-a-${idx + 1}`,
          description: `ACH PAYMENT ENTITY LAMBDA REF#A1000${idx}`,
          members: [{ transactionId: `tx-la-${idx + 1}`, date, amountCents: -20000 }],
        }),
      })),
      ...['2025-02-05', '2025-05-05', '2025-09-05'].map((date, idx) => ({
        entityId: 'ent_lambda',
        currency: 'USD',
        group: makeGroup({
          id: `g-set-b-${idx + 1}`,
          description: `ACH PAYMENT ENTITY LAMBDA REF#B2000${idx}`,
          members: [{ transactionId: `tx-lb-${idx + 1}`, date, amountCents: -85000 }],
        }),
      })),
    ];

    const result = proposeMovementGroupPatterns(inputs);
    expect(result.patterns).toHaveLength(0);
    expect(result.unmatchedGroups).toHaveLength(6);
    expect(result.unmatchedGroups.every((u) => u.reason === 'insufficient_evidence')).toBe(true);
  });

  it('11. Regresión CONTRATO REF#... vs referencia bancaria con la misma puntuación (#)', () => {
    const contractInputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_tau',
        currency: 'USD',
        group: makeGroup({
          id: 'g-ctr-hash-1',
          description: 'PAGO CONTRATO REF#8801459201',
          members: [
            { transactionId: 'tx-ch-1a', date: '2025-01-10', amountCents: -100000 },
            { transactionId: 'tx-ch-1b', date: '2025-02-10', amountCents: -100000 },
            { transactionId: 'tx-ch-1c', date: '2025-03-10', amountCents: -100000 },
          ],
        }),
      },
      {
        entityId: 'ent_tau',
        currency: 'USD',
        group: makeGroup({
          id: 'g-ctr-hash-2',
          description: 'PAGO CONTRATO REF#8801459202',
          members: [
            { transactionId: 'tx-ch-2a', date: '2025-01-10', amountCents: -100000 },
            { transactionId: 'tx-ch-2b', date: '2025-02-10', amountCents: -100000 },
            { transactionId: 'tx-ch-2c', date: '2025-03-10', amountCents: -100000 },
          ],
        }),
      },
    ];

    const contractResult = proposeMovementGroupPatterns(contractInputs);
    expect(contractResult.patterns).toHaveLength(0);
    expect(contractResult.unmatchedGroups.map((u) => [u.groupId, u.reason])).toEqual([
      ['g-ctr-hash-1', 'isolated_group'],
      ['g-ctr-hash-2', 'isolated_group'],
    ]);

    // Same # punctuation as bank reference (not qualified by CONTRATO) still proposes a pattern
    const bankRefInputs: MovementGroupPatternInput[] = [
      {
        entityId: 'ent_tau',
        currency: 'USD',
        group: makeGroup({
          id: 'g-bank-hash-1',
          description: 'ACH PAGO ENTIDAD TAU REF#901245',
          members: [{ transactionId: 'tx-bh-1', date: '2025-01-10', amountCents: -100000 }],
        }),
      },
      {
        entityId: 'ent_tau',
        currency: 'USD',
        group: makeGroup({
          id: 'g-bank-hash-2',
          description: 'ACH PAGO ENTIDAD TAU REF#984312',
          members: [{ transactionId: 'tx-bh-2', date: '2025-02-10', amountCents: -100000 }],
        }),
      },
      {
        entityId: 'ent_tau',
        currency: 'USD',
        group: makeGroup({
          id: 'g-bank-hash-3',
          description: 'ACH PAGO ENTIDAD TAU REF#771009',
          members: [{ transactionId: 'tx-bh-3', date: '2025-03-10', amountCents: -100000 }],
        }),
      },
    ];

    const bankRefResult = proposeMovementGroupPatterns(bankRefInputs);
    expect(bankRefResult.patterns).toHaveLength(1);
    expect(bankRefResult.patterns[0]!.groupIds).toEqual([
      'g-bank-hash-1',
      'g-bank-hash-2',
      'g-bank-hash-3',
    ]);
  });
});
