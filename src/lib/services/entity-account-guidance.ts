import { TRANSACTION_INTENT_VALUES, type TransactionIntent } from '@/lib/constants/transaction-intent';

export interface GuidanceAccount {
  isActive?: boolean;
  companyId?: string;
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

const RENT_CONCEPT_PATTERN = /\b(rent(?:al)?|lease|alquiler|renta)\b/i;
const DEPOSIT_CONCEPT_PATTERN = /\b(deposits?|dep[oó]sitos?|security|garant[ií]a)\b/i;

type ConceptStance = 'affirmed' | 'negated' | 'doubted' | 'absent';

// A concept mention counts as affirmed only when no negation binds to it inside
// its own clause. The cue must link to a verb ("no es alquiler", "no sería un
// depósito", "not sure it's rent") so a negation about the action instead of
// the concept ("no pagó el alquiler") keeps the concept affirmed. This is a
// general scope rule: no phrase, name, or account code is special-cased.
const CONCEPT_NEGATION_PATTERN =
  /\b(no|ni|nunca|jamás|jamas|sin|not|nor|never)\b[^,.;:!?]*\b(es|fue|era|ser|sería|sera|está|esta|estuvo|representa|significa|is|was|were|be|been|it'?s|represents|means)\b/i;

// An uncertainty cue before the concept makes the mention doubtful rather than
// negated ("no sé si es alquiler", "dudo que sea alquiler", "not sure it's rent").
// Doubt is not a claim in either direction, so it can neither confirm nor deny.
const CONCEPT_DOUBT_PATTERN =
  /(?:^|[^\p{L}])(no\s+s[eé]|no\s+estoy\s+segur[oa]|no\s+est[aá]\s+claro|dudo|dudar[ií]a|tal\s+vez|quiz[aá]s|maybe|perhaps|not\s+sure|unsure|don'?t\s+know|do\s+not\s+know)(?![\p{L}])/iu;

// The onboarding modal accumulates the user's clarifications and joins them with
// an em dash. Each accumulated statement is its own claim and must be read as a
// separate clause, or an earlier negation would leak into a later affirmation
// ("no sé si es alquiler — es un depósito de garantía").
const CONCEPT_CLAUSE_SPLIT = /[.,;:!?]+|\s+[—–]\s+|\n+/;

function conceptStance(text: string, conceptPattern: RegExp): ConceptStance {
  let stance: ConceptStance = 'absent';
  const occurrences = new RegExp(conceptPattern.source, 'gi');
  for (const clause of text.split(CONCEPT_CLAUSE_SPLIT)) {
    for (const match of clause.matchAll(occurrences)) {
      const before = clause.slice(0, match.index);
      stance = CONCEPT_DOUBT_PATTERN.test(before)
        ? 'doubted'
        : CONCEPT_NEGATION_PATTERN.test(before)
          ? 'negated'
          : 'affirmed';
    }
  }
  return stance;
}

function isBareConceptOnly(text: string, conceptPattern: RegExp): boolean {
  const stripped = text
    .replace(new RegExp(conceptPattern.source, 'gi'), '')
    .replace(/[^0-9a-záéíóúüñ]/gi, '');
  return stripped.length === 0;
}

function hasUnambiguousConcept(text: string, conceptPattern: RegExp): boolean {
  return conceptPattern.test(text) && !isBareConceptOnly(text, conceptPattern);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Resolve explicit capital facts from the operator's answer, never from a bank sign or a shared owner alone.
export function readOutgoingCapitalFacts(clarification: string, companyName: string, direction?: { debitPct: number; creditPct: number }, ownershipReplies: string[] = []) {
  if ((direction?.debitPct ?? 0) < 0.85 || (direction?.creditPct ?? 0) > 0.15) return null;
  const capitalization = /\b(?:capitaliz(?:ar|aci[oó]n|aci[oó]nes|[oó]|amos|ada)|aport(?:[eéó]|es|ar|amos|ado|aron)\s+(?:propios?\s+)?capital|aport(?:e|es|aci[oó]n|aciones)\s+(?:propios?\s+)?de\s+capital|aporte\s+propio\s+(?:inicial\s+)?para\s+(?:la\s+)?(?:creaci[oó]n|constituci[oó]n|crear|constituir|iniciar)|transferencias?\s+de\s+capital|inversi[oó]n(?:es)?\s+de\s+capital|capital transfers?|capital contribution|equity investment|contribut(?:ed|ion of)\s+capital)\b/i;
  const loan = /\b(?:pr[eé]stamos?|financiaci[oó]n en forma de pr[eé]stamo|loans?)\b/i;
  const startupPurpose = /\bpara\s+(?:la\s+)?(?:creaci[oó]n|constituci[oó]n|crear|constituir|iniciar)\b/i;
  const ownContribution = /\baporte\s+propio\b/i;
  const capitalStance = conceptStance(clarification, capitalization);
  const explicitStartupContribution = capitalStance === 'absent' && conceptStance(clarification, ownContribution) === 'affirmed' &&
    conceptStance(clarification, startupPurpose) === 'affirmed';
  if ((capitalStance !== 'affirmed' && !explicitStartupContribution) || conceptStance(clarification, loan) === 'affirmed') return null;
  const normalize = (value: string) => value.replace(/&/g, ' and ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const label = normalize(companyName);
  const payerName = label.length < 4 ? '' : '|'+escapeRegExp(label);
  const company = '(?:nuestra empresa|mi empresa|tu empresa|empresa titular|empresa que (?:pago|aporto)|our company|my company|(?:the )?paying company'+payerName+')';
  const title = '(?:participacion|participaciones|titularidad|ownership interest|equity stake|shares)';
  const heldByPayer = new RegExp('\\b'+title+'\\b.{0,85}\\b(?:a nombre de|es de|pertenece a|quedo a|quedo con|held by|belongs to) (?:la )?'+company+'(?= |$)');
  const payerAcquired = new RegExp('(?:^| )'+company+' (?:recibio|adquirio|obtuvo|acquired|received) .{0,45}\\b'+title+'\\b');
  const standalonePayer = new RegExp('^(?:a nombre de|held by|belongs to) (?:la )?'+company+'$');
  const contextualPayer = new RegExp('^(?:de )?(?:la )?'+company+'$');
  const lastOwnershipReply = ownershipReplies.at(-1);
  const assertsPayer = (part: string, contextual = false) => {
    const text = normalize(part);
    if (/\b(?:no|not|never|quizas|tal vez|maybe|a titulo personal)\b/.test(text)) return false;
    return heldByPayer.test(text) || payerAcquired.test(text) || standalonePayer.test(text) || (contextual && contextualPayer.test(text));
  };
  const legacyParts = clarification.split(/[;\n]+|\.\s+|\s+[–—]\s+/).map(part => part.trim()).filter(Boolean);
  const latestLegacyDecision = legacyParts.slice().reverse().find(part =>
    assertsPayer(part) || /^(?:a nombre de los socios|a nombre personal|no quedo a nombre)\b/.test(normalize(part)));
  // A new answer to the ownership question supersedes older wording; never backfill over a correction.
  const evidence = lastOwnershipReply?.trim() ?? latestLegacyDecision ?? '';
  const ownershipEvidence = evidence && assertsPayer(evidence, Boolean(lastOwnershipReply)) ? evidence : '';
  return { treatment: 'CAPITAL_INVESTED', ownership: ownershipEvidence ? 'paying_company' : '', ownershipEvidence,
    parentAccountCode: '', subaccountName: '' };
}

// Never invent a chart code or treat an entity relationship as transaction evidence.
export function resolveEconomicAccountGuidance(
  input: AccountGuidanceInput & { treatment: string; ownership: string; ownershipEvidence: string; parentAccountCode: string; subaccountName: string },
  accounts: GuidanceAccount[],
  direction: { creditPct: number; debitPct: number } | undefined,
  locale: 'es' | 'en',
  clarification: string,
  counterparty: string,
) {
  const investment = input.treatment === 'CAPITAL_INVESTED';
  const service = input.treatment === 'SERVICE_REVENUE';
  const receivable = input.treatment === 'SERVICE_RECEIVABLE';
  if (!investment && !service && !receivable) return null;
  const spanish = locale === 'es';
  const question = (text: string, english: string) => ({ question: spanish ? text : english });
  if (investment && (direction?.debitPct ?? 0) < 0.85 || !investment && (direction?.creditPct ?? 0) < 0.85) {
    return question('El concepto no coincide con la dirección bancaria. ¿Qué representó este movimiento para tu empresa?',
      'The purpose does not match the bank direction. What did this transaction represent for your company?');
  }
  if (investment && (input.ownership !== 'paying_company' || input.ownershipEvidence.length < 5 ||
      !clarification.toLowerCase().includes(input.ownershipEvidence.toLowerCase()))) {
    return question('¿La participación en la otra empresa quedó a nombre de tu empresa o a nombre de los socios?',
      'Did your company or its owners acquire the ownership interest in the other company?');
  }

  // Accounting meanings are matched against the current catalog, never a fixed company, account code or vendor.
  const normal = (text: string) => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const type = service ? 'revenue' : 'asset';
  const compatible = accounts.filter(account => account.accountType === type && account.normalBalance === (service ? 'credit' : 'debit'));
  const leaf = (account: GuidanceAccount) => !accounts.some(child => child.parentId === account.id);
  const investmentLabel = /\b(?:inversion(?:es)?|investments?|participacion(?:es)?|equity interests?)\b/;
  const serviceLabel = /\b(?:servicio(?:s)?|services?|transporte|transportation|flete(?:s)?|freight|consultoria|consulting)\b/;
  const receivableLabel = /\b(?:accounts? receivable|cuentas? por cobrar|trade debtors|deudores comerciales)\b/;
  const groupLabel = investment ? investmentLabel : service ? serviceLabel : receivableLabel;
  const fits = (account: GuidanceAccount) =>
    groupLabel.test(normal(account.name)) && (!service || !/\b(?:interest|interes(?:es)?|dividend(?:s|os)?|rent(?:al)?|alquiler(?:es)?)\b/.test(normal(account.name)));
  const genericInvestment = (account: GuidanceAccount) => /^(?:inversion(?:es)?|investments?|participacion(?:es)?)(?: (?:en )?(?:empresas vinculadas|empresas relacionadas|afiliadas|subsidiarias|sociedades)| in (?:affiliates|related entities|subsidiaries))?$/.test(normal(account.name));
  const party = normal(counterparty);
  const accountMatches = compatible.filter(account => leaf(account) && fits(account) &&
    (!investment || (party.length >= 4 && (' ' + normal(account.name) + ' ').includes(' ' + party + ' '))));
  const suggested = accountMatches.find(account => account.code === input.accountCode)
    ?? (accountMatches.length === 1 ? accountMatches[0] : undefined);
  const reason = investment
    ? (spanish ? 'Tu empresa aportó capital y adquirió una participación: es una inversión en el Activo.' : 'Your company contributed capital and acquired an ownership interest: this is an investment asset.')
    : service
      ? (spanish ? 'Es un cobro por servicios prestados por tu empresa, no un aporte de capital.' : 'This is payment for services your company provided, not a capital contribution.')
      : (spanish ? 'Es el cobro de un servicio que ya estaba registrado como cuenta por cobrar; no vuelve a generar ingreso.' : 'This collects a previously recorded receivable; it does not recognize revenue a second time.');
  if (suggested) return { account: suggested, reason };

  const parentMatches = compatible.filter(account => investment ? genericInvestment(account) : fits(account) && !leaf(account));
  const typedRoot = compatible.filter(account => !account.parentId && (investment
    ? /^(?:activos?|assets?|activo no corriente|non current assets)$/.test(normal(account.name))
    : service && /^(?:ingresos?|revenues?|income|operating revenue|ingresos operativos)$/.test(normal(account.name))));
  const otherAssetParents = investment ? compatible.filter(account =>
    account.name.split('/').some(alias => /^(?:otros activos|otros activos no corrientes|other assets|other non current assets|other long term assets)$/.test(normal(alias)))) : [];
  const unique = (list: GuidanceAccount[]) => list.length === 1 ? list[0] : undefined;
  const parent = investment
    ? (parentMatches.length ? unique(parentMatches) : otherAssetParents.length ? unique(otherAssetParents) : unique(typedRoot))
    : parentMatches.find(account => account.code === input.parentAccountCode)
      ?? (parentMatches.length ? unique(parentMatches) : unique(typedRoot));
  const name = investment && counterparty
    ? (spanish ? 'Inversión en ' : 'Investment in ') + counterparty
    : input.subaccountName || (service ? (spanish ? 'Ingresos por servicios' : 'Service revenue') : '');
  const duplicate = compatible.some(account => normal(account.name) === normal(name));
  return { reason, ...(parent && !receivable && name && name.length <= 100 && !duplicate ? { proposal: { parent, name } } : {}) };
}

export function intentConflictsWithDirection(intent: unknown, direction?: { creditPct: number; debitPct: number }) {
  const known = TRANSACTION_INTENT_VALUES.find(value => value === intent);
  if (!known || !direction) return false;
  return (direction.debitPct >= 0.85 && INCOMING_ONLY_INTENTS.has(known)) ||
    (direction.creditPct >= 0.85 && OUTGOING_ONLY_INTENTS.has(known));
}

export function resolveAccountGuidance(
  input: AccountGuidanceInput,
  accounts: GuidanceAccount[],
  samples: string[],
  direction: { creditPct: number; debitPct: number } | undefined,
  locale: 'es' | 'en',
  userClarification?: string,
  // The entity identity the caller already knows and keeps apart from the
  // movement text. A name is not a concept statement, so it never feeds
  // concept detection (see stripIdentity below).
  identityNames?: readonly string[],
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
  const directionContradiction = intentConflictsWithDirection(intent, direction) ||
    (isOutgoingDebit && account?.accountType === 'revenue');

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
  const clarificationRentStance = conceptStance(clarification, RENT_CONCEPT_PATTERN);
  const clarificationDepositStance = conceptStance(clarification, DEPOSIT_CONCEPT_PATTERN);
  const clarificationMentionsRent = clarificationRentStance !== 'absent';
  const clarificationMentionsDeposit = clarificationDepositStance !== 'absent';
  const userDoubtsRent = clarificationRentStance === 'doubted';
  const userDeniesRent = clarificationRentStance === 'negated';
  // The route hands movement descriptions and the user clarification over in the
  // same list. The clarification is the user's claim, already read through
  // conceptStance above: it must never be re-read as movement evidence, or a
  // negated deposit ("no es un depósito…") would count as deposit evidence.
  const clarificationKey = clarification.toLowerCase();
  const movementSamples = clarification
    ? samples.filter((sample) => sample.trim().toLowerCase() !== clarificationKey)
    : samples;
  // The caller knows the entity identity separately from the text it sends. The
  // bank description repeats that identity, but repeating a name is not stating
  // a concept: "Zelle payment to Carlos Deposito" says who was paid, not that
  // the movement is a security deposit. Strip the known identity before reading
  // concepts, so only the words describing the movement count.
  const knownIdentities = (identityNames ?? [])
    .map((name) => (typeof name === 'string' ? name.trim() : ''))
    .filter((name) => name.length >= 3);
  const stripIdentity = (text: string): string =>
    knownIdentities.reduce(
      (current, name) => current.replace(new RegExp(escapeRegExp(name), 'gi'), ' '),
      text,
    );
  const conceptSamples = movementSamples.map(stripIdentity);
  const movementMentionsRent = conceptSamples.some((sample) => hasUnambiguousConcept(sample, RENT_CONCEPT_PATTERN));
  const movementMentionsDeposit = conceptSamples.some((sample) => DEPOSIT_CONCEPT_PATTERN.test(sample));
  const rentType = isIncomingCredit ? 'revenue' : isOutgoingDebit ? 'expense' : null;
  const rentAccountCompatible = Boolean(account && rentType && account.accountType === rentType);

  // Explicit three-state rent decision over the structured provider result and
  // independently grounded movement descriptions: confirmed, in doubt,
  // contradictory. Only an affirmed mention counts as a claim: a clarification
  // that negates a concept never claims it, so "no es un depósito, es el
  // alquiler" confirms rent instead of contradicting it.
  const providerClaimsRent = isRent && clarificationRentStance === 'absent';
  const contradictoryRent = Boolean(
    ((providerClaimsRent || clarificationRentStance === 'affirmed') &&
      movementMentionsDeposit && !movementMentionsRent) ||
    (movementMentionsRent && movementMentionsDeposit) ||
    (clarificationRentStance === 'affirmed' && clarificationDepositStance === 'affirmed') ||
    (clarificationDepositStance === 'affirmed' && movementMentionsRent) ||
    (clarificationRentStance === 'affirmed' && movementMentionsDeposit) ||
    (userDeniesRent && movementMentionsRent)
  );
  const depositEvidence = movementMentionsDeposit || clarificationDepositStance === 'affirmed';
  const movementConfirmsRent = isRent && evidenced && movementMentionsRent && !movementMentionsDeposit;
  const humanClarificationConfirmsRent = isRent
    && evidenced
    && input.needsClarification === false
    && clarificationRentStance === 'affirmed'
    && clarificationDepositStance !== 'affirmed'
    && hasUnambiguousConcept(clarification, RENT_CONCEPT_PATTERN);
  // The bank text alone can state rent, but it cannot overrule the person who
  // reads the statement: doubt asks, a denial contradicts, and only agreement
  // confirms the account.
  const rentConfirmed = isRent
    && evidenced
    && !contradictoryRent
    && !depositEvidence
    && !userDoubtsRent
    && !userDeniesRent
    && (movementConfirmsRent || humanClarificationConfirmsRent);
  const valid = input.needsClarification === false && account && intent && evidenced
    && !directionContradiction
    && !vehiclePurchaseIncompatible
    && !vehicleLeaseIncompatible
    && (!isRent || (rentConfirmed && account.accountType === rentType))
    && (!depositEvidence || !direction || direction.creditPct < 0.85 || account.accountType === 'liability');

  if (!valid || !account || !intent) {
    let question: string;
    let requiresManualAccountPick: boolean | undefined;
    const rentQuestion = locale === 'es'
      ? 'Entendí que es alquiler, pero no pude confirmarlo con las descripciones de estos movimientos. ¿Qué alquiler es (por ejemplo, la unidad o el inquilino)?'
      : 'I understood this is rent, but I could not confirm it with these movement descriptions. Which rent is it (for example, the unit or the tenant)?';
    const rentDoubtQuestion = locale === 'es'
      ? 'No pude confirmar si estos movimientos son de alquiler. ¿Podés aclarar qué representan?'
      : 'I could not confirm whether these movements are rent. Can you clarify what they represent?';
    const contradictionQuestion = locale === 'es'
      ? 'Hay una contradicción entre el concepto indicado y las descripciones de los movimientos: no coinciden sobre si es alquiler o un depósito de garantía. ¿Qué representan estos movimientos?'
      : 'There is a contradiction between the indicated concept and the movement descriptions: they disagree on whether this is rent or a security deposit. What do these movements represent?';
    const depositQuestion = locale === 'es'
      ? 'Parece que son depósitos de garantía y no pagos o cobros de alquiler. ¿Confirmás que es un depósito de garantía?'
      : 'It looks like these are security deposits rather than rent. Can you confirm this is a security deposit?';
    if (isVehicleContext && isVehiclePurchase && !isVehicleLease) {
      question = locale === 'es'
        ? 'No encontré una cuenta compatible en tu catálogo para la compra en cuotas de este vehículo. ¿A qué cuenta de préstamo o deuda querés asociarlo?'
        : 'I could not find a compatible account in your chart for this vehicle purchase payment. Which loan or debt account should it go under?';
    } else if (isVehicleContext && isVehicleLease && !isVehiclePurchase) {
      question = locale === 'es'
        ? 'No encontré una cuenta de gasto compatible en tu catálogo para el alquiler de este vehículo. ¿A qué cuenta de gasto querés asociarlo?'
        : 'I could not find a compatible expense account in your chart for this vehicle rental. Which expense account should it go under?';
    } else if (directionContradiction && (!isRent || rentConfirmed)) {
      question = locale === 'es'
        ? 'La cuenta sugerida no coincide con la dirección de este movimiento. Elegí a qué cuenta querés asociar este pago o cobro.'
        : 'The suggested account does not match the direction of this movement. Pick which account this payment or receipt belongs to.';
      return { account: null, intent: null, reason: '', needsClarification: true, question, requiresManualAccountPick: true };
    } else if (contradictoryRent) {
      // Provider/clarification and movement evidence disagree: surface the contradiction, never decide on one word.
      question = contradictionQuestion;
    } else if (depositEvidence) {
      // Security-deposit evidence is a concrete doubt: ask about the deposit, never re-ask rent.
      question = depositQuestion;
    } else if (rentConfirmed && !rentAccountCompatible) {
      // Rent is confirmed but there is no compatible account to suggest: explain it and let the user pick.
      question = locale === 'es'
        ? 'Entendí que es alquiler, pero no pude sugerir una cuenta compatible para estos cobros. Elegí a qué cuenta querés asociarlos.'
        : 'I understood this is rent, but I could not suggest a compatible account for these receipts. Choose which account you want to associate them with.';
      requiresManualAccountPick = true;
    } else if (isRent || clarificationMentionsRent || movementMentionsRent) {
      // Rent is not confirmed (conceptual doubt): ask what is missing, never enable the picker.
      question = rentDoubtQuestion;
    } else if (rawQuestion.length >= 8) {
      question = rawQuestion;
    } else {
      // Nothing confirms rent or deposit: keep the original general question.
      question = locale === 'es'
        ? '¿Qué representan estos movimientos? Aclará el concepto para poder sugerir una cuenta.'
        : 'What do these movements represent? Clarify their purpose so an account can be suggested.';
    }
    return requiresManualAccountPick
      ? { account: null, intent: null, reason: '', needsClarification: true, question, requiresManualAccountPick }
      : { account: null, intent: null, reason: '', needsClarification: true, question };
  }
  return {
    account, intent, needsClarification: false, question: null,
    reason: typeof input.accountReason === 'string' ? input.accountReason : '',
  };
}
