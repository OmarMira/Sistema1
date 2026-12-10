import { describe, expect, it } from 'vitest';
import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';
import {
  buildFallbackGroupInterpretations,
  formatMovementGroupsForPrompt,
  resolveGroupInterpretations,
  summarizeEntityMovementGroups,
} from '@/lib/services/movement-group-interpretation';

function makeMonthlyGroup(id: string, description: string, count = 12, baseCents = -45000): EntityMovementGroup {
  const members = Array.from({ length: count }, (_, idx) => {
    const month = String((idx % 12) + 1).padStart(2, '0');
    const year = 2025 + Math.floor(idx / 12);
    const jitter = (idx % 3) * 100; // within ~0.5% variation
    return {
      transactionId: `${id}-tx-${idx + 1}`,
      description,
      date: `${year}-${month}-10`,
      amountCents: baseCents - jitter,
    };
  });
  return {
    id,
    bankAccountId: 'ba_synthetic_1',
    direction: baseCents < 0 ? 'debit' : 'credit',
    description,
    concept: null,
    occurrences: members.length,
    amountCents: members.reduce((sum, m) => sum + (m.amountCents ?? 0), 0),
    complete: true,
    members,
  };
}

describe('movement-group-interpretation (Casos A–E)', () => {
  it('Caso A: detects monthly recurrence and similar amounts deterministically without asserting unverified business nature', () => {
    const group = makeMonthlyGroup('grp-recurring', 'ACH OUTBOUND PAYMENT ALPHA', 12, -50000);
    const [summary] = summarizeEntityMovementGroups([group], 'es');

    expect(summary.occurrences).toBe(12);
    expect(summary.dates.cadence).toBe('monthly');
    expect(summary.dates.firstDate).toBe('2025-01-10');
    expect(summary.dates.lastDate).toBe('2025-12-10');
    expect(summary.amounts.similar).toBe(true);
    expect(summary.deterministicObservation).toContain('12 movimientos salientes (débito)');
    expect(summary.deterministicObservation).toContain('aproximadamente mensuales');
    expect(summary.deterministicObservation).toContain('importes similares');
    // Must not hardcode commercial guesses like rent or loan
    expect(summary.deterministicObservation).not.toMatch(/alquiler|préstamo|seguro/i);
  });

  it('Caso B: separates two distinct behaviors for the same entity and resolves independent interpretations', () => {
    const recurringGroup = makeMonthlyGroup('grp-1', 'ACH PERIODIC OBLIGATION', 6, -42000);
    const irregularGroup: EntityMovementGroup = {
      id: 'grp-2',
      bankAccountId: 'ba_synthetic_1',
      direction: 'debit',
      description: 'CARD CHARGE SERVICE CENTER',
      concept: null,
      occurrences: 2,
      amountCents: -27500,
      complete: true,
      members: [
        { transactionId: 'g2-1', description: 'CARD CHARGE SERVICE CENTER', date: '2025-02-04', amountCents: -9500 },
        { transactionId: 'g2-2', description: 'CARD CHARGE SERVICE CENTER', date: '2025-07-19', amountCents: -18000 },
      ],
    };

    const summaries = summarizeEntityMovementGroups([recurringGroup, irregularGroup], 'es');
    expect(summaries).toHaveLength(2);
    expect(summaries[0]!.dates.cadence).toBe('monthly');
    expect(summaries[1]!.dates.cadence).toBe('irregular');
    expect(summaries[0]!.distinctionFromPeers).toContain('periodicidad distinta');
    expect(summaries[1]!.distinctionFromPeers).toContain('rango de importes distinto');

    const promptJson = JSON.parse(formatMovementGroupsForPrompt(summaries));
    expect(promptJson).toHaveLength(2);
    expect(promptJson[0].groupId).toBe('grp-1');
    expect(promptJson[1].groupId).toBe('grp-2');

    const resolved = resolveGroupInterpretations(
      summaries,
      [
        {
          groupId: 'grp-1',
          whatItRepresents: 'Posible pago periódico de una obligación recurrente.',
          evidence: 'Se observan 6 débitos mensuales de importe similar (~420.00).',
          uncertainty: 'No se puede confirmar si corresponde a préstamo, cuota o suscripción.',
          confirmationQuestion: '¿Este grupo corresponde a un préstamo, alquiler u otra obligación fija?',
          suggestedAccountCode: 'UNKNOWN_CODE',
        },
        {
          groupId: 'grp-2',
          whatItRepresents: 'Cargos puntuales distintos al pago recurrente.',
          evidence: 'Dos débitos en fechas irregulares con importes variables (95.00 y 180.00).',
          uncertainty: 'No hay evidencia suficiente para confirmar el concepto exacto.',
          confirmationQuestion: '¿Qué servicio o gasto representan estos cargos puntuales?',
        },
      ],
      {},
      new Set(['2040', '6050']),
      'es',
    );

    expect(resolved).toHaveLength(2);
    expect(resolved[0]!.groupId).toBe('grp-1');
    expect(resolved[0]!.source).toBe('ai');
    expect(resolved[0]!.suggestedAccountCode).toBeNull(); // unknown code rejected
    expect(resolved[1]!.groupId).toBe('grp-2');
    expect(resolved[1]!.source).toBe('ai');
    expect(resolved[0]!.whatItRepresents).not.toBe(resolved[1]!.whatItRepresents);
  });

  it('Caso D: preserves confirmed knowledge for one group without extrapolating to another group', () => {
    const confirmedGroup = makeMonthlyGroup('grp-confirmed', 'ACH PERIODIC OBLIGATION', 4, -40000);
    const unconfirmedGroup: EntityMovementGroup = {
      id: 'grp-other',
      bankAccountId: 'ba_synthetic_1',
      direction: 'debit',
      description: 'MISC CHARGE',
      concept: null,
      occurrences: 1,
      amountCents: -7500,
      complete: true,
      members: [{ transactionId: 'tx-o1', description: 'MISC CHARGE', date: '2025-05-02', amountCents: -7500 }],
    };

    const summaries = summarizeEntityMovementGroups([confirmedGroup, unconfirmedGroup], 'es');
    const resolved = resolveGroupInterpretations(
      summaries,
      [
        // Even if AI tries to overwrite the confirmed group, confirmed knowledge wins
        {
          groupId: 'grp-confirmed',
          whatItRepresents: 'Intento probabilístico de sobrescribir',
          evidence: 'Texto IA',
          uncertainty: 'Incierto',
          confirmationQuestion: '¿Confirmar?',
        },
      ],
      {
        'grp-confirmed': {
          intent: 'LOAN_PAYMENT',
          glAccountId: 'gl_loan',
          glAccountLabel: '2040 — Préstamos',
          direction: 'debit',
        },
      },
      new Set(['2040']),
      'es',
    );

    expect(resolved[0]!.source).toBe('confirmed_knowledge');
    expect(resolved[0]!.whatItRepresents).toContain('LOAN_PAYMENT');
    expect(resolved[0]!.confirmationQuestion).toBeNull();

    // Second group does NOT inherit confirmed knowledge
    expect(resolved[1]!.source).toBe('deterministic_only');
    expect(resolved[1]!.whatItRepresents).not.toContain('LOAN_PAYMENT');
    expect(resolved[1]!.confirmationQuestion).toBeTruthy();
  });

  it('Caso E: when AI is unavailable, distinguishes AI failure from insufficient evidence and preserves confirmed knowledge', () => {
    const confirmedGroup = makeMonthlyGroup('grp-c', 'CONFIRMED STREAM', 3, -30000);
    const pendingGroup = makeMonthlyGroup('grp-p', 'PENDING STREAM', 3, -15000);

    const fallback = buildFallbackGroupInterpretations(
      [confirmedGroup, pendingGroup],
      {
        'grp-c': { intent: 'OPERATING_EXPENSE', glAccountId: 'gl_exp', glAccountLabel: '6010 — Gastos' },
      },
      'es',
    );

    expect(fallback[0]!.source).toBe('confirmed_knowledge');
    expect(fallback[0]!.aiUnavailable).toBeUndefined();

    expect(fallback[1]!.source).toBe('deterministic_only');
    expect(fallback[1]!.aiUnavailable).toBe(true);
    expect(fallback[1]!.whatItRepresents).toContain('IA no disponible');
    expect(fallback[1]!.evidence).toContain('3 movimientos salientes (débito)');
    expect(fallback[1]!.uncertainty).toContain('No se pudo consultar la IA');
  });
});
