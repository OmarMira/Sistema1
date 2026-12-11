import { afterEach, describe, expect, it, vi } from 'vitest';

// Captures the Prisma `query` event callback registered by src/lib/db.ts so the
// handler can be invoked directly, without a connection, a timer or a database.
const capture = vi.hoisted(() => ({
  onQuery: null as ((event: unknown) => void) | null,
}));

vi.mock('@prisma/client', () => {
  class PrismaClient {
    $on(event: string, callback: (event: unknown) => void) {
      if (event === 'query') capture.onQuery = callback;
    }
    $extends() {
      return this;
    }
  }
  return { Prisma: {}, PrismaClient };
});

const SLOW_EVENT = { duration: 250, query: 'SELECT 1' };

/** Resets the module-level caches db.ts keeps on globalThis and re-imports it. */
async function loadQueryHandler(loggerMock: Record<string, unknown>) {
  capture.onQuery = null;
  vi.resetModules();
  const cache = globalThis as unknown as Record<string, unknown>;
  delete cache.prisma;
  delete cache.isListenerRegistered;
  vi.doMock('@/lib/logger', () => ({ logger: loggerMock }));
  await import('@/lib/db');
  expect(typeof capture.onQuery).toBe('function');
  return capture.onQuery as (event: unknown) => void;
}

afterEach(() => {
  const cache = globalThis as unknown as Record<string, unknown>;
  delete cache.prisma;
  delete cache.isListenerRegistered;
  vi.doUnmock('@/lib/logger');
  vi.resetModules();
});

describe('db.ts slow-query event handler resilience', () => {
  it('does not throw when the logger has no slowQuery (the shape existing suites mock)', async () => {
    const handler = await loadQueryHandler({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

    expect(() => handler(SLOW_EVENT)).not.toThrow();
  });

  it('does not throw when slowQuery itself throws', async () => {
    const slowQuery = vi.fn(() => {
      throw new Error('observability exploded');
    });
    const handler = await loadQueryHandler({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), slowQuery });

    expect(() => handler(SLOW_EVENT)).not.toThrow();
    expect(slowQuery).toHaveBeenCalledWith('SELECT 1', 250);
  });

  it('still notifies a working logger above 100ms and stays silent at 100ms', async () => {
    const slowQuery = vi.fn();
    const handler = await loadQueryHandler({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), slowQuery });

    handler(SLOW_EVENT);
    handler({ duration: 100, query: 'SELECT 1' });

    expect(slowQuery).toHaveBeenCalledTimes(1);
    expect(slowQuery).toHaveBeenCalledWith('SELECT 1', 250);
  });
});
