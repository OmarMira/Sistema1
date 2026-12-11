import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({ value: null as string | null, tail: Promise.resolve() as Promise<void>, failWrite: false }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/db', () => ({ db: {
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    let release: (() => void) | undefined;
    const tx = {
      $executeRaw: async () => {
        const previous = fake.tail;
        fake.tail = new Promise<void>((resolve) => { release = resolve; });
        await previous;
      },
      systemConfig: {
        findUnique: async () => {
          const snapshot = fake.value;
          await Promise.resolve();
          return snapshot === null ? null : { value: snapshot };
        },
        upsert: async ({ create, update }: { create: { value: string }, update: { value: string } }) => {
          if (fake.failWrite) throw new Error('synthetic write failure');
          fake.value = fake.value === null ? create.value : update.value;
        },
      },
    };
    try { return await fn(tx); } finally { release?.(); }
  },
} }));
import { recordAiTokenUsage, reserveAiCall, settleAiCall } from '@/lib/ai-quota';

beforeEach(() => { fake.value = null; fake.tail = Promise.resolve(); fake.failWrite = false; vi.stubEnv('AI_DISABLED', '0'); vi.stubEnv('AI_DAILY_TOKEN_BUDGET', '100'); });
afterEach(() => vi.unstubAllEnvs());
describe('quota usage accounting with concurrent requests', () => {
  it('reserves remaining capacity before a provider call and settles actual usage', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const results = await Promise.allSettled([reserveAiCall('synthetic', now), reserveAiCall('synthetic', now)]);
    const accepted = results.find(result => result.status === 'fulfilled');
    const rejected = results.find(result => result.status === 'rejected');
    expect(accepted?.status).toBe('fulfilled');
    expect(rejected?.status === 'rejected' && rejected.reason.code).toBe('AI_DAILY_BUDGET_EXCEEDED');
    expect(JSON.parse(fake.value!).tokens).toBe(100);
    if (accepted?.status !== 'fulfilled') throw new Error('reservation missing');
    await settleAiCall(accepted.value, 12);
    expect(JSON.parse(fake.value!).tokens).toBe(12);
    const next = await reserveAiCall('synthetic', now);
    await settleAiCall(next, 5);
    expect(JSON.parse(fake.value!).tokens).toBe(17);
  });
  it('keeps the reservation when actual usage is unavailable', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const reservation = await reserveAiCall('synthetic', now);
    await settleAiCall(reservation, 0);
    expect(JSON.parse(fake.value!).tokens).toBe(100);
    await expect(reserveAiCall('synthetic', now)).rejects.toMatchObject({ code: 'AI_DAILY_BUDGET_EXCEEDED' });
  });
  it('fails closed if the initial reservation or its settlement cannot be stored', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    fake.failWrite = true;
    await expect(reserveAiCall('synthetic', now)).rejects.toMatchObject({ code: 'AI_QUOTA_UNAVAILABLE' });
    expect(fake.value).toBeNull();
    fake.failWrite = false;
    const reservation = await reserveAiCall('synthetic', now);
    fake.failWrite = true;
    await expect(settleAiCall(reservation, 12)).rejects.toMatchObject({ code: 'AI_QUOTA_UNAVAILABLE' });
    expect(JSON.parse(fake.value!).tokens).toBe(100);
  });
  it('retains a reservation when another previously started call records usage', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const reservation = await reserveAiCall('synthetic', now);
    await recordAiTokenUsage('synthetic', 7, now);
    await settleAiCall(reservation, 12);
    expect(JSON.parse(fake.value!).tokens).toBe(19);
  });
  it('does not settle the same reservation twice', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    const reservation = await reserveAiCall('synthetic', now);
    await settleAiCall(reservation, 12);
    await expect(settleAiCall(reservation, 12)).rejects.toMatchObject({ code: 'AI_QUOTA_UNAVAILABLE' });
    expect(JSON.parse(fake.value!).tokens).toBe(12);
  });
  it('retains the existing uncapped behavior when no budget is configured', async () => {
    vi.stubEnv('AI_DAILY_TOKEN_BUDGET', '');
    const now = new Date('2026-01-01T12:00:00Z');
    const reservation = await reserveAiCall('synthetic', now);
    expect(fake.value).toBeNull();
    await settleAiCall(reservation, 9);
    expect(JSON.parse(fake.value!).tokens).toBe(9);
  });
  it('retains both updates to one company and day', async () => {
    const now = new Date('2026-01-01T12:00:00Z');
    await Promise.all([recordAiTokenUsage('synthetic', 4, now), recordAiTokenUsage('synthetic', 7, now)]);
    expect(JSON.parse(fake.value!).tokens).toBe(11);
  });
});
