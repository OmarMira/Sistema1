// src/lib/services/direction-validation.ts
// Centralized validation for GL account direction profiles
// Ensures that the debit and credit GL accounts match their direction profile constraints

import { db } from '@/lib/db';
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { logger } from '@/lib/logger';

export type NormalBalance = 'credit' | 'debit';

export interface DirectionProfile {
  normalBalance: NormalBalance;
  deviationThreshold: number;
  allowOpposite?: boolean;
}

/**
 * Legacy numeric class keys in rules/direction-profiles.json mapped from
 * canonical GlAccountAccountType values (prisma/schema.prisma,
 * rules/account-types.json, src/lib/chart-of-accounts.ts).
 */
const ACCOUNT_TYPE_LEGACY_CLASS_KEYS: Record<string, readonly string[]> = {
  asset: ['1'],
  liability: ['2'],
  equity: ['3'],
  revenue: ['4'],
  expense: ['5', '6'],
};

export function isValidNormalBalance(value: unknown): value is NormalBalance {
  return value === 'debit' || value === 'credit';
}

export function isValidDirectionProfile(value: unknown): value is DirectionProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (!isValidNormalBalance(candidate.normalBalance)) return false;
  if (
    typeof candidate.deviationThreshold !== 'number' ||
    !Number.isFinite(candidate.deviationThreshold) ||
    candidate.deviationThreshold <= 0 ||
    candidate.deviationThreshold > 1
  ) {
    return false;
  }
  if (candidate.allowOpposite !== undefined && typeof candidate.allowOpposite !== 'boolean') {
    return false;
  }
  return true;
}

export function resolveDirectionProfile(
  profiles: Record<string, unknown>,
  accountType: string,
  accountCode?: string | null,
): DirectionProfile | undefined {
  // If canonical key exists, validate it strictly without falling back to legacy keys.
  if (Object.prototype.hasOwnProperty.call(profiles, accountType)) {
    const direct = profiles[accountType];
    return isValidDirectionProfile(direct) ? direct : undefined;
  }

  if (!Object.prototype.hasOwnProperty.call(ACCOUNT_TYPE_LEGACY_CLASS_KEYS, accountType)) {
    return undefined;
  }

  const legacyKeys = ACCOUNT_TYPE_LEGACY_CLASS_KEYS[accountType];
  const codePrefix = typeof accountCode === 'string' && accountCode.length > 0 ? accountCode[0] : '';
  const orderedKeys =
    codePrefix && legacyKeys.includes(codePrefix)
      ? [codePrefix, ...legacyKeys.filter((key) => key !== codePrefix)]
      : legacyKeys;

  // First present legacy key is authoritative; if invalid, reject without trying alternates.
  for (const key of orderedKeys) {
    if (Object.prototype.hasOwnProperty.call(profiles, key)) {
      const candidate = profiles[key];
      return isValidDirectionProfile(candidate) ? candidate : undefined;
    }
  }

  return undefined;
}

/**
 * Load direction profiles from rules/direction-profiles.json.
 * Falls back to defaultProfiles only when the file does not exist; if the file
 * exists but cannot be read or parsed as a plain object, fails closed.
 */
export function loadDirectionProfiles(): Record<string, unknown> {
  const defaultProfiles: Record<string, DirectionProfile> = {
    asset: { normalBalance: 'debit', deviationThreshold: 0.85, allowOpposite: true },
    liability: { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: true },
    equity: { normalBalance: 'credit', deviationThreshold: 0.9, allowOpposite: true },
    revenue: { normalBalance: 'credit', deviationThreshold: 0.9 },
    expense: { normalBalance: 'debit', deviationThreshold: 0.85 },
  };

  const profilePath = join(process.cwd(), 'rules/direction-profiles.json');
  if (!existsSync(profilePath)) {
    return defaultProfiles;
  }

  let loaded: unknown;
  try {
    loaded = JSON.parse(readFileSync(profilePath, 'utf-8'));
  } catch (err) {
    logger.warn('DIRECTION_PROFILES_LOAD_FAILED', { error: String(err) });
    throw new Error('Direction profiles configuration is invalid or unreadable.');
  }

  if (!loaded || typeof loaded !== 'object' || Array.isArray(loaded)) {
    logger.warn('DIRECTION_PROFILES_INVALID_FORMAT', { type: typeof loaded });
    throw new Error('Direction profiles configuration has an invalid format.');
  }

  return loaded as Record<string, unknown>;
}

/**
 * Normalize loaded direction profiles for API delivery: preserves validated legacy keys
 * while exposing canonical GlAccountAccountType keys (`asset`..`expense`) from the
 * single ACCOUNT_TYPE_LEGACY_CLASS_KEYS resolver so browsers need not duplicate maps.
 */
export function normalizeDirectionProfilesForApi(
  rawProfiles: Record<string, unknown>,
): Record<string, DirectionProfile> {
  const normalized: Record<string, DirectionProfile> = {};

  for (const [key, value] of Object.entries(rawProfiles)) {
    if (!isValidDirectionProfile(value)) {
      throw new Error(`Invalid direction profile entry for key "${key}".`);
    }
    normalized[key] = value;
  }

  for (const canonicalType of Object.keys(ACCOUNT_TYPE_LEGACY_CLASS_KEYS)) {
    const resolved = resolveDirectionProfile(rawProfiles, canonicalType);
    if (!resolved) {
      throw new Error(`No valid direction profile found for accountType "${canonicalType}".`);
    }
    normalized[canonicalType] = resolved;
  }

  return normalized;
}

/**
 * Validate that the provided GL account IDs match the expected direction profile.
 *
 * Double-entry contract (see JournalEntryService.createFromBankTransaction):
 *   - Bank debit  (outflow, amount < 0) -> Cr Bank GL / Dr Counterparty GL
 *   - Bank credit (inflow,  amount > 0) -> Dr Bank GL / Cr Counterparty GL
 *
 * `accountType` resolves the class profile (which governs `allowOpposite`), while
 * `acct.normalBalance` defines the account's own accounting nature (supporting
 * contra-accounts such as 4040 Sales Discounts).
 *
 * @param companyId - The company to which the accounts belong.
 * @param debitGlAccountId - GL account ID used for debit transactions (optional).
 * @param creditGlAccountId - GL account ID used for credit transactions (optional).
 * @returns true if validation passes, otherwise throws an error with detailed message.
 */
export async function validateDirectionProfile(
  companyId: string,
  debitGlAccountId?: string | null,
  creditGlAccountId?: string | null,
): Promise<boolean> {
  if (!debitGlAccountId && !creditGlAccountId) {
    return true;
  }

  const profiles = loadDirectionProfiles();

  // Helper to fetch an account and validate against its direction profile
  const validateAccount = async (
    accountId: string,
    direction: 'debit' | 'credit',
  ): Promise<void> => {
    const acct = await db.glAccount.findFirst({
      where: { id: accountId, companyId },
    });
    if (!acct) {
      throw new Error(`GL account not found or does not belong to this company`);
    }

    const accountClass = acct.accountType;
    if (!accountClass) {
      throw new Error(`GL account "${acct.name}" (${acct.code}) has no accountType defined`);
    }

    if (!isValidNormalBalance(acct.normalBalance)) {
      throw new Error(`GL account "${acct.name}" (${acct.code}) has no valid normalBalance defined`);
    }

    const profile = resolveDirectionProfile(profiles, accountClass, acct.code);
    if (!profile) {
      throw new Error(
        `No valid direction profile found for GL account "${acct.name}" (${acct.code}) with accountType "${accountClass}".`,
      );
    }

    // Effective accounting nature comes from the GL account itself;
    // the class profile governs whether opposite-direction postings are allowed.
    const expectedBalance = acct.normalBalance;
    const isOpposite =
      direction === 'debit' ? expectedBalance === 'credit' : expectedBalance === 'debit';

    if (isOpposite && profile.allowOpposite !== true) {
      const directionLabel = direction === 'debit' ? 'débito' : 'crédito';
      const balanceLabel = expectedBalance === 'debit' ? 'débito' : 'crédito';
      throw new Error(
        `GL account "${acct.name}" (${acct.code}) has a normal balance of ${balanceLabel} ` +
          `but is being used for ${directionLabel} transactions. ` +
          `Please select an account with matching direction profile or enable opposite transactions.`,
      );
    }
  };

  // Validate debit account if provided
  if (debitGlAccountId) {
    await validateAccount(debitGlAccountId, 'debit');
  }

  // Validate credit account if provided
  if (creditGlAccountId) {
    await validateAccount(creditGlAccountId, 'credit');
  }

  return true;
}
