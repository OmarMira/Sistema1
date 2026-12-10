import { TRANSACTION_INTENT_VALUES, type TransactionIntent } from '@/lib/constants/transaction-intent';

export interface GuidanceAccount {
  id: string;
  code: string;
  name: string;
  accountType: string;
  normalBalance: string;
  parentId: string | null;
}

export interface AccountGuidance {
  account: GuidanceAccount | null;
  intent: TransactionIntent | null;
  reason: string;
  needsClarification: boolean;
  question: string | null;
  /** True when the only blocker is a direction conflict: the question text
   * asks the user to pick the account themselves, so the UI must unlock the
   * manual account step instead of looping the concept conversation. */
  requiresManualAccountPick?: boolean;
}

export interface AccountGuidanceInput {
  accountCode?: unknown;
  intent?: unknown;
  evidence?: unknown;
  accountReason?: unknown;
  needsClarification?: unknown;
  clarificationQuestion?: unknown;
}

const VEHICLE_INSTALLMENT_PATTERN =
  /\b((cuota|pago|abono)\s+(mensual\s+|semanal\s+|quincenal\s+|anual\s+|fija\s+)?((de|del)\s+)?((cuota|pago)\s+(mensual\s+|semanal\s+|quincenal\s+|anual\s+|fija\s+)?((de|del)\s+)?)?(un\s+|una\s+|mi\s+|el\s+|la\s+)?(veh[ií]culo|auto(?:m[oó]vil)?|carro|camioneta|coche|moto)|vehicle\s+(monthly\s+)?(payment|installment)|car\s+(monthly\s+)?(payment|installment)|auto\s+(monthly\s+)?(payment|installment))\b/i;
const VEHICLE_LOAN_PATTERN =
  /\b(pr[eé]stamo|loan|financiad[oa]|financiamiento|financing|cr[eé]dito\s+automotriz|compr[aeo]|comprarlo|comprando|compra\b|pagando\s+para\s+comprar|to\s+buy|buying)\b/i;
const VEHICLE_LEASE_PATTERN =
  /\b(leasing|lease|arrendamiento|arrendado|alquil[aeo]|alquilando|alquiler|renting|rentando|rentado|rent)\b/i;

const INCOMING_ONLY_INTENTS: ReadonlySet<TransactionIntent> = new Set([
  'OWNER_CONTRIBUTION',
  'CUSTOMER_PAYMENT',
]);
const OUTGOING_ONLY_INTENTS: ReadonlySet<TransactionIntent> = new Set([
  'LOAN_PAYMENT',
  'CREDIT_CARD_PAYMENT',
  'OPERATING_EXPENSE',
  'TAX_PAYMENT',
]);

// Never invent a chart code or treat an entity relationship as transaction evidence.
export function resolveAccountGuidance(
  input: AccountGuidanceInput,
  accounts: GuidanceAccount[],
  samples: string[],
  direction: { creditPct: number; debitPct: number } | undefined,
  locale: 'es' | 'en',
  userClarification?: string,
): AccountGuidance {
  const account = accounts.find((item) => item.code === input.accountCode);
  const intent = TRANSACTION_INTENT_VALUES.find((value) => value === input.intent);
  const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : '';
  const clarification = typeof userClarification === 'string' ? userClarification.trim() : '';
  const evidencePool = clarification ? [...samples, clarification] : samples;
  const evidenced = evidence.length >= 5 && evidencePool.some((sample) => sample.toLowerCase().includes(evidence.toLowerCase()));
  const combinedContext = `${clarification} ${evidence}`.trim();
  const isVehicleContext = VEHICLE_INSTALLMENT_PATTERN.test(combinedContext);
  const isVehiclePurchase = VEHICLE_LOAN_PATTERN.test(combinedContext);
  const isVehicleLease = VEHICLE_LEASE_PATTERN.test(combinedContext);
  const isAmbiguousVehicleInstallment = isVehicleContext && !isVehiclePurchase && !isVehicleLease;
  const rawQuestion = typeof input.clarificationQuestion === 'string' ? input.clarificationQuestion.trim() : '';

  if (isAmbiguousVehicleInstallment) {
    const question =
      locale === 'es'
        ? '¿Es una cuota de un vehículo que estás pagando para comprarlo o de uno que estás alquilando?'
        : 'Is this a payment for a vehicle you are paying to buy, or for one you are renting?';
    return { account: null, intent: null, reason: '', needsClarification: true, question };
  }

  const isOutgoingDebit = Boolean(direction && direction.debitPct >= 0.85);
  const isIncomingCredit = Boolean(direction && direction.creditPct >= 0.85);

  // Direction guard: outgoing money can never be presented as money received, and vice versa.
  const directionContradiction = Boolean(
    (isOutgoingDebit && ((intent && INCOMING_ONLY_INTENTS.has(intent)) || account?.accountType === 'revenue')) ||
    (isIncomingCredit && intent && OUTGOING_ONLY_INTENTS.has(intent)),
  );

  // Clarification compatibility guard for vehicle purchase / rental: never accept equity (owner draw/contribution) or revenue on a debit.
  const vehiclePurchaseIncompatible = Boolean(
    isVehicleContext &&
    isVehiclePurchase &&
    !isVehicleLease &&
    account &&
    (account.accountType !== 'liability' && account.accountType !== 'asset' ||
      intent === 'OWNER_CONTRIBUTION' ||
      intent === 'CUSTOMER_PAYMENT' ||
      intent === 'RENT_PAYMENT'),
  );
  const vehicleLeaseIncompatible = Boolean(
    isVehicleContext &&
    isVehicleLease &&
    !isVehiclePurchase &&
    account &&
    ((isOutgoingDebit && account.accountType !== 'expense') ||
      account.accountType === 'equity' ||
      intent === 'OWNER_CONTRIBUTION' ||
      intent === 'LOAN_PAYMENT'),
  );

  const isRent = intent === 'RENT_PAYMENT';
  const rentEvidence = /\b(rent(?:al)?|lease|alquiler|renta)\b/i.test(evidence);
  const depositEvidence = /\b(deposits?|dep[oó]sitos?|security|garant[ií]a)\b/i.test(samples.join(' '));
  const rentType = isIncomingCredit ? 'revenue' : isOutgoingDebit ? 'expense' : null;
  const valid = input.needsClarification === false && account && intent && evidenced
    && !directionContradiction
    && !vehiclePurchaseIncompatible
    && !vehicleLeaseIncompatible
    && (!isRent || (rentEvidence && !depositEvidence && account.accountType === rentType))
    && (!depositEvidence || !direction || direction.creditPct < 0.85 || account.accountType === 'liability');

  if (!valid || !account || !intent) {
    let question: string;
    if (isVehicleContext && isVehiclePurchase && !isVehicleLease) {
      question = locale === 'es'
        ? 'No encontré una cuenta compatible en tu catálogo para la compra en cuotas de este vehículo. ¿A qué cuenta de préstamo o deuda querés asociarlo?'
        : 'I could not find a compatible account in your chart for this vehicle purchase payment. Which loan or debt account should it go under?';
    } else if (isVehicleContext && isVehicleLease && !isVehiclePurchase) {
      question = locale === 'es'
        ? 'No encontré una cuenta de gasto compatible en tu catálogo para el alquiler de este vehículo. ¿A qué cuenta de gasto querés asociarlo?'
        : 'I could not find a compatible expense account in your chart for this vehicle rental. Which expense account should it go under?';
    } else if (directionContradiction) {
      question = locale === 'es'
        ? 'La cuenta sugerida no coincide con la dirección de este movimiento. Elegí a qué cuenta querés asociar este pago o cobro.'
        : 'The suggested account does not match the direction of this movement. Pick which account this payment or receipt belongs to.';
      return { account: null, intent: null, reason: '', needsClarification: true, question, requiresManualAccountPick: true };
    } else if (rawQuestion.length >= 8) {
      question = rawQuestion;
    } else if (isRent || depositEvidence) {
      question = locale === 'es'
        ? '¿Son pagos o cobros de alquiler, depósitos de garantía u otro concepto?'
        : 'Are these rent payments or receipts, security deposits, or another kind of payment?';
    } else {
      question = locale === 'es'
        ? '¿Qué representan estos movimientos? Aclará el concepto para poder sugerir una cuenta.'
        : 'What do these movements represent? Clarify their purpose so an account can be suggested.';
    }
    return { account: null, intent: null, reason: '', needsClarification: true, question };
  }
  return {
    account, intent, needsClarification: false, question: null,
    reason: typeof input.accountReason === 'string' ? input.accountReason : '',
  };
}
