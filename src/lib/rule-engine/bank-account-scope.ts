/** Source account IDs are opaque constraints, never text patterns or confidence. */
export function isBankAccountCondition(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const c = value as Record<string, unknown>;
  return (typeof c.field === 'string' && c.field.toLowerCase() === 'bankaccountid') || c.type === 'bank_account_eq';
}
export function hasBankAccountScope(conditions: unknown): boolean {
  return isBankAccountCondition(conditions) ||
    Array.isArray(conditions) && conditions.some(isBankAccountCondition);
}
export function bankAccountScopeAllows(conditions: unknown, bankAccountId: unknown): boolean {
  if (!Array.isArray(conditions)) return !isBankAccountCondition(conditions);
  return conditions.filter(isBankAccountCondition).every(value => {
    const c = value as Record<string, unknown>;
    const validShape = c.field === 'bankAccountId' && c.operator === 'equals' ||
      c.type === 'bank_account_eq' && c.field === undefined && c.operator === undefined;
    return validShape && typeof c.value === 'string' && !!c.value.trim() && c.value.trim() !== '*' &&
      typeof bankAccountId === 'string' && !!bankAccountId.trim() && c.value === bankAccountId;
  });
}
