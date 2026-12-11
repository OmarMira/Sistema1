import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertAiCallAllowed } from '@/lib/ai-quota';

const mocks = vi.hoisted(() => ({ read: vi.fn(), warn: vi.fn() }));
vi.mock('@/lib/db', () => ({ db: { systemConfig: { findUnique: mocks.read } } }));
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn } }));
const company = 'synthetic-company';
const day = new Date('2026-01-01T00:00:00Z');

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('AI_DISABLED', '0');
  vi.stubEnv('AI_DAILY_TOKEN_BUDGET', '100');
});
afterEach(() => vi.unstubAllEnvs());

describe('strict quota checks for bank profile inference', () => {
  it('blocks a provider call when configured usage cannot be read', async () => {
    mocks.read.mockRejectedValueOnce(new Error('synthetic storage failure'));
    await expect(assertAiCallAllowed(company, day, { failClosedOnStorageError: true })).rejects.toMatchObject({ code: 'AI_QUOTA_UNAVAILABLE' });
  });

  it.each(['not-json', '{"tokens":null}', '{}', '{"tokens":-1}'])('blocks a provider call when stored usage is malformed: %s', async value => {
    mocks.read.mockResolvedValueOnce({ value });
    await expect(assertAiCallAllowed(company, day, { failClosedOnStorageError: true })).rejects.toMatchObject({ code: 'AI_QUOTA_UNAVAILABLE' });
  });

  it('blocks a provider call when the configured budget is exhausted', async () => {
    mocks.read.mockResolvedValueOnce({ value: JSON.stringify({ tokens: 100 }) });
    await expect(assertAiCallAllowed(company, day, { failClosedOnStorageError: true })).rejects.toMatchObject({ code: 'AI_DAILY_BUDGET_EXCEEDED' });
  });

  it('preserves fail-open lookup behavior for existing callers that do not request strict checks', async () => {
    mocks.read.mockRejectedValueOnce(new Error('synthetic storage failure'));
    await expect(assertAiCallAllowed(company, day)).resolves.toBeUndefined();
  });
});
