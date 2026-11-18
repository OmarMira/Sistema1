import { toCents, sumCents } from '@/lib/money';

export interface MovementEvidence {
  transactionId: string | null;
  description: string;
  date: string;
  amountCents: number | null;
}
export interface EntityMovementGroup {
  id: string;
  bankAccountId: string | null;
  direction: 'debit' | 'credit' | 'zero' | 'unknown';
  description: string;
  concept: null;
  occurrences: number;
  amountCents: number | null;
  complete: boolean;
  members: MovementEvidence[];
}
export interface GroupableMovement {
  id?: string;
  bankAccountId?: string;
  description: string;
  date: string;
  amount: number;
  amountCents?: number;
}
export function movementEvidence(identityId: string, transaction: GroupableMovement): EntityMovementGroup {
  let cents: number | null = null;
  try {
    cents = transaction.amountCents === undefined ? toCents(transaction.amount)
      : Number.isSafeInteger(transaction.amountCents) ? transaction.amountCents : null;
  } catch { /* Missing/unsafe evidence is not a zero amount. */ }
  const bankAccountId = transaction.bankAccountId || null;
  const direction = cents === null ? 'unknown' : cents < 0 ? 'debit' : cents > 0 ? 'credit' : 'zero';
  const member: MovementEvidence = { transactionId: transaction.id || null,
    description: transaction.description, date: transaction.date, amountCents: cents };
  return { id: JSON.stringify([identityId, bankAccountId, direction, transaction.description]),
    bankAccountId, direction, description: transaction.description, concept: null,
    occurrences: 1, amountCents: cents,
    complete: !!bankAccountId && !!member.transactionId && cents !== null, members: [member] };
}
// Description/direction are evidence facets, NEVER proof of one common concept.
// Keep accounts separate: no assumption that different accounts share currency.
export function mergeMovementGroups(groups: EntityMovementGroup[]): EntityMovementGroup[] {
  const result = new Map<string, EntityMovementGroup>();
  for (const group of groups) {
    const previous = result.get(group.id);
    if (previous) {
      previous.members.push(...group.members.map(member => ({ ...member })));
      previous.complete = previous.complete && group.complete;
    } else result.set(group.id, { ...group, members: group.members.map(member => ({ ...member })) });
  }
  for (const group of result.values()) {
    group.members.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    let amountCents: number | null = null;
    if (group.members.every(member => member.amountCents !== null)) {
      try {
        amountCents = 0;
        for (const member of group.members) amountCents = sumCents(amountCents, member.amountCents!);
      } catch { amountCents = null; }
    }
    group.occurrences = group.members.length;
    group.amountCents = amountCents;
    group.complete = group.complete && !!group.bankAccountId && amountCents !== null && group.members.every(member => !!member.transactionId) &&
      new Set(group.members.map(member => member.transactionId)).size === group.members.length;
  }
  return [...result.values()].sort((a, b) => a.id.localeCompare(b.id));
}
