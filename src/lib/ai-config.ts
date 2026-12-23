if (typeof process === 'undefined' || !process.versions?.node) {
  throw new Error('Requires Node.js runtime (not Edge)');
}

import { db } from '@/lib/db';
import { AiConfigMissingError } from '@/lib/ai-import-error';
import { decrypt, encrypt } from '@/lib/crypto';
import {
  AI_CONFIG,
  AI_PROVIDERS,
  AI_PROFILE_KEY_PREFIX,
  resolveProviderBaseUrl,
  AiProviderReconfigurationError,
  isCanonicalAiBaseUrl,
  providerIdForCanonicalBaseUrl,
  type ProviderId,
} from '@/lib/constants/ai-config';
import { logger } from '@/lib/logger';

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AiConfig {
  apiKey: string;
  model: string;
  baseUrl: string;
  providerId: ProviderId;
}

// ─── Masking (shared with GET /api/config/ai) ────────────────────────────────
// The settings UI echoes the masked key back on save. A masked placeholder must
// never be persisted as if it were a key: encrypting it over the stored value
// destroys the real key permanently.

const MASK_ELLIPSIS = '...';

/** Masked placeholder shown to the client for a stored API key. */
export function maskAiApiKey(apiKey: string): string {
  if (!apiKey || apiKey.length <= 8) return MASK_ELLIPSIS;
  return apiKey.slice(0, 4) + MASK_ELLIPSIS + apiKey.slice(-4);
}

/**
 * True when the value is a masked placeholder (what GET returns) rather than a
 * key the user typed. Real API keys never contain an ellipsis, so any value of
 * the `abcd...wxyz` shape is treated as "the key was not changed".
 */
export function isMaskedKeyPayload(candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false;
  const value = candidate.trim();
  if (!value) return false;
  if (value === MASK_ELLIPSIS || value === '…') return true;
  const parts = value.split(/\.\.\.|…/);
  if (parts.length !== 2) return false;
  const [prefix, suffix] = parts;
  return prefix.length > 0 && prefix.length <= 4 && suffix.length > 0 && suffix.length <= 4;
}

// ─── In-memory cache ─────────────────────────────────────────────────────────
// TTL: 5 minutes. Cleared explicitly after writes (POST).

const CACHE_TTL_MS = 5 * 60 * 1000;

let _cached: AiConfig | null = null;
let _cachedAt = 0;

export function clearAiConfigCache(): void {
  _cached = null;
  _cachedAt = 0;
}

// ─── DB keys ─────────────────────────────────────────────────────────────────

const { ENCRYPTED_KEY: KEY_ENCRYPTED_KEY, MODEL: KEY_MODEL, BASE_URL: KEY_BASE_URL } = AI_CONFIG.STORAGE_KEYS;

async function getDbValue(key: string): Promise<string | null> {
  const row = await db.systemConfig.findUnique({ where: { key } });
  return row?.value ?? null;
}

async function setDbValue(key: string, value: string): Promise<void> {
  await db.systemConfig.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Read AI configuration: DB-first with in-memory cache, fallback to process.env.
 *
 * Migration helper: if no DB record exists but env has a value, it is
 * automatically seeded into the DB for future reads.
 */
export async function getAiConfig(): Promise<AiConfig> {
  // Cache hit?
  const now = Date.now();
  if (_cached && now - _cachedAt < CACHE_TTL_MS) {
    logger.info('[AI CONFIG] Cache hit');
    return _cached;
  }

  // One snapshot: a provider switch must not pair an old key with a new host.
  const rows = await db.systemConfig.findMany({
    where: { key: { in: [KEY_ENCRYPTED_KEY, KEY_MODEL, KEY_BASE_URL] } },
    select: { key: true, value: true },
  });
  const config = new Map(rows.map(row => [row.key, row.value]));
  const encryptedKey = config.get(KEY_ENCRYPTED_KEY);
  const model = config.get(KEY_MODEL);
  const baseUrl = config.get(KEY_BASE_URL);

  logger.info('[AI CONFIG] DB read', {
    hasEncryptedKey: !!encryptedKey,
    hasModel: !!model,
    hasBaseUrl: !!baseUrl,
    encryptedKeyLen: encryptedKey?.length,
  });

  // If all three are in DB, decrypt and cache
  if (encryptedKey && model && baseUrl) {
    try {
      const apiKey = await decrypt(encryptedKey);
      const providerId = providerIdForCanonicalBaseUrl(baseUrl);
      if (!providerId) {
        // Legacy/custom baseUrl stored before the provider allowlist: fail closed.
        // Never return it for egress, never remap it silently to another provider.
        throw new AiProviderReconfigurationError();
      }
      _cached = { apiKey, model, baseUrl, providerId };
      _cachedAt = now;
      logger.info('[AI CONFIG] Decrypted OK', { model, baseUrl, providerId });
      return _cached;
    } catch (err) {
      if (err instanceof AiProviderReconfigurationError) throw err;
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error('[AI CONFIG] Failed to decrypt stored key', { error: errMsg });
      throw new Error(
        'Could not decrypt the stored AI API key. ' +
        'This may have been encrypted with a different SESSION_SECRET, or the data may be corrupted. ' +
        'Re-save your AI configuration via /api/config/ai to re-encrypt with the current SESSION_SECRET.',
      );
    }
  }

  // ─── Fallback: process.env (backward compat + migration seed) ──────────
  const envApiKey = process.env.AI_API_KEY;
  const envModel = process.env.AI_MODEL || AI_CONFIG.DEFAULT_MODEL;
  const envBaseUrl = process.env.AI_BASE_URL || AI_CONFIG.BASE_URL;

  logger.info('[AI CONFIG] Env fallback', { hasEnvApiKey: !!envApiKey });

  if (envApiKey) {
    if (!isCanonicalAiBaseUrl(envBaseUrl)) {
      // Legacy env baseUrl is not on the allowlist: fail closed and do not seed it.
      throw new AiProviderReconfigurationError();
    }
    const providerId = providerIdForCanonicalBaseUrl(envBaseUrl) ?? 'openrouter';

    // Seed DB so future reads don't depend on env
    try {
      const reEncrypted = await encrypt(envApiKey);
      await Promise.all([
        setDbValue(KEY_ENCRYPTED_KEY, reEncrypted),
        setDbValue(KEY_MODEL, envModel),
        setDbValue(KEY_BASE_URL, envBaseUrl),
      ]);
    } catch (err) {
      logger.warn('[AI CONFIG] Failed to seed DB from env', { error: String(err) });
    }

    _cached = { apiKey: envApiKey, model: envModel, baseUrl: envBaseUrl, providerId };
    _cachedAt = now;
    return _cached;
  }

  logger.error('[AI CONFIG] No config found — neither DB nor env');
  // A typed missing-config error lets the import client report the stable
  // AI_CONFIG_MISSING code while the message stays byte-identical for every
  // other consumer of this resolver.
  throw new AiConfigMissingError();
}

const profileKey = (id: ProviderId) => AI_PROFILE_KEY_PREFIX + id;

type SavedProviderProfile = { encryptedKey: string; model: string };

function readProfile(value: string | null): SavedProviderProfile | null {
  if (!value) return null;
  try {
    const profile = JSON.parse(value);
    return typeof profile.encryptedKey === 'string' && typeof profile.model === 'string' && profile.model
      ? { encryptedKey: profile.encryptedKey, model: profile.model } : null;
  } catch { return null; }
}

export async function listSavedAiProviders() {
  const profiles = await Promise.all(AI_PROVIDERS.map(async ({ id }) => {
    const profile = readProfile(await getDbValue(profileKey(id)));
    return profile ? { providerId: id, model: profile.model, apiKey: MASK_ELLIPSIS } : null;
  }));
  return profiles.filter(profile => profile !== null);
}

export async function getSavedAiProvider(providerId: ProviderId): Promise<AiConfig | null> {
  const baseUrl = resolveProviderBaseUrl(providerId);
  const active = await getAiConfig().catch(() => null);
  if (active?.providerId === providerId) return active;
  const profile = readProfile(await getDbValue(profileKey(providerId)));
  if (!profile) return null;
  return { apiKey: await decrypt(profile.encryptedKey), model: profile.model, baseUrl, providerId };
}

/** Change the active connection and remember the old one atomically. */
export async function activateAiProviderProfile(providerId: ProviderId, model?: string, apiKey?: string) {
  const baseUrl = resolveProviderBaseUrl(providerId);
  if (apiKey !== undefined && (apiKey.trim().length < 8 || isMaskedKeyPayload(apiKey))) throw new Error('Invalid API key');
  const newKey = apiKey !== undefined ? await encrypt(apiKey.trim()) : null;
  const success = await db.$transaction(async tx => {
    const read = async (key: string) => (await tx.systemConfig.findUnique({ where: { key } }))?.value ?? null;
    const write = (key: string, value: string) => tx.systemConfig.upsert({ where: { key }, create: { key, value }, update: { value } });
    const activeBase = await read(KEY_BASE_URL);
    const activeProvider = activeBase ? providerIdForCanonicalBaseUrl(activeBase) : null;
    const activeKey = await read(KEY_ENCRYPTED_KEY);
    const activeModel = await read(KEY_MODEL);
    const current = activeProvider && activeKey && activeModel ? { encryptedKey: activeKey, model: activeModel } : null;
    const existing = activeProvider === providerId && current ? current : readProfile(await read(profileKey(providerId)));
    const encryptedKey = newKey ?? existing?.encryptedKey;
    if (!encryptedKey) return false;
    const nextModel = model?.trim() || existing?.model || AI_PROVIDERS.find(p => p.id === providerId)!.defaultModel;
    if (current && activeProvider && activeProvider !== providerId) {
      await write(profileKey(activeProvider), JSON.stringify(current));
    }
    await write(profileKey(providerId), JSON.stringify({ encryptedKey, model: nextModel }));
    await write(KEY_ENCRYPTED_KEY, encryptedKey);
    await write(KEY_MODEL, nextModel);
    await write(KEY_BASE_URL, baseUrl);
    return true;
  }, { isolationLevel: 'Serializable' });
  if (success) clearAiConfigCache();
  return success;
}

/**
 * Persist AI configuration to DB and invalidate the in-memory cache.
 * Only canonical provider base URLs are accepted; arbitrary destinations fail closed.
 * Does NOT mutate process.env.
 */
export async function setAiConfig(config: {
  apiKey: string;
  model?: string;
  baseUrl?: string;
}): Promise<void> {
  if (!config.apiKey || config.apiKey.trim().length < 8) {
    throw new Error('API key must be at least 8 characters');
  }
  const baseUrl = config.baseUrl || AI_CONFIG.BASE_URL;
  if (!isCanonicalAiBaseUrl(baseUrl)) {
    throw new AiProviderReconfigurationError();
  }
  const encryptedKey = await encrypt(config.apiKey);
  const model = config.model || AI_CONFIG.DEFAULT_MODEL;

  await Promise.all([
    setDbValue(KEY_ENCRYPTED_KEY, encryptedKey),
    setDbValue(KEY_MODEL, model),
    setDbValue(KEY_BASE_URL, baseUrl),
  ]);

  clearAiConfigCache();
}

/**
 * Persist model/baseUrl without touching the stored encrypted key.
 * Used when the client submits the masked placeholder ("key unchanged"):
 * re-encrypting the placeholder would destroy the real key.
 */
export async function setAiConfigMetadata(config: {
  model?: string;
  baseUrl?: string;
}): Promise<void> {
  const baseUrl = config.baseUrl || AI_CONFIG.BASE_URL;
  if (!isCanonicalAiBaseUrl(baseUrl)) {
    throw new AiProviderReconfigurationError();
  }
  const model = config.model || AI_CONFIG.DEFAULT_MODEL;

  await Promise.all([setDbValue(KEY_MODEL, model), setDbValue(KEY_BASE_URL, baseUrl)]);

  clearAiConfigCache();
}

// ─── Startup integrity check ────────────────────────────────────────────────

export interface AiConfigHealth {
  status: 'OK' | 'CORRUPTED' | 'MISSING' | 'RECONFIGURATION';
  code: string;
  detail: string;
}

export async function checkAiConfigIntegrity(): Promise<AiConfigHealth> {
  try {
    const config = await getAiConfig();
    if (!config.apiKey || config.apiKey.length < 8) {
      return { status: 'CORRUPTED', code: 'AI_CONFIG_CORRUPTED', detail: 'Stored API key is too short or empty' };
    }
    if (!config.model) {
      return { status: 'CORRUPTED', code: 'AI_CONFIG_CORRUPTED', detail: 'Model is empty' };
    }
    try {
      new URL(config.baseUrl);
    } catch {
      return { status: 'CORRUPTED', code: 'AI_CONFIG_CORRUPTED', detail: `Invalid baseUrl: ${config.baseUrl}` };
    }
    logger.info('[AI CONFIG] Integrity check passed', { model: config.model });
    return { status: 'OK', code: 'AI_CONFIG_OK', detail: 'AI configuration is valid' };
  } catch (err) {
    if (err instanceof AiProviderReconfigurationError) {
      return {
        status: 'RECONFIGURATION',
        code: 'AI_PROVIDER_RECONFIGURATION_REQUIRED',
        detail: 'Stored AI provider is no longer supported. Re-save the configuration selecting one of the allowed providers.',
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('decrypt') || msg.includes('SESSION_SECRET')) {
      return { status: 'CORRUPTED', code: 'AI_CONFIG_CORRUPTED', detail: 'Stored API key could not be decrypted' };
    }
    return { status: 'MISSING', code: 'AI_CONFIG_MISSING', detail: 'AI configuration not found' };
  }
}
