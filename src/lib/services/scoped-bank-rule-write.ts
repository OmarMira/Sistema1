import { db } from '@/lib/db';
import { hasBankAccountScope } from '@/lib/rule-engine/bank-account-scope';
import { normalize } from './rule-engine-adapter/conditions-normalizer';

type ScopedRuleTransaction = Parameters<Parameters<typeof db.$transaction>[0]>[0];

export class ScopedRuleWriteError extends Error {
  constructor(message: string, public statusCode = 400) { super(message); }
}

/** Inspect only the optional new scope; preserve unrelated legacy validation. */
export function inspectRuleAccountScope(conditions: unknown): { bankAccountId: string | null; error?: string } {
  if (!hasBankAccountScope(conditions)) return { bankAccountId: null };
  try {
    const normalized = normalize(conditions);
    const accounts = normalized.filter(c => c.type === 'bank_account_eq');
    if (accounts.length !== 1 || typeof accounts[0].value !== 'string') {
      return { bankAccountId: null, error: 'Exactly one source bank account condition is required' };
    }
    if (normalized.length < 2) {
      return { bankAccountId: null, error: 'Account-scoped rules also require a description or amount condition' };
    }
    return { bankAccountId: accounts[0].value };
  } catch {
    return { bankAccountId: null, error: 'Invalid source bank account condition' };
  }
}

/** Lock scope before a new scoped write; never add a transaction to legacy writes. */
export async function withScopedBankAccount<T>(
  companyId: string,
  bankAccountId: string,
  write: (tx: ScopedRuleTransaction) => Promise<T>,
): Promise<T> {
  return db.$transaction(async tx => {
    await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${companyId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "BankAccount" WHERE "id" = ${bankAccountId} AND "companyId" = ${companyId} FOR UPDATE`;
    const account = await tx.bankAccount.findFirst({
      where: { id: bankAccountId, companyId, isActive: true },
      select: { id: true, companyId: true, isActive: true },
    });
    if (!account || account.id !== bankAccountId || account.companyId !== companyId || account.isActive !== true) {
      throw new ScopedRuleWriteError('Source bank account not found or forbidden');
    }
    return write(tx);
  });
}
