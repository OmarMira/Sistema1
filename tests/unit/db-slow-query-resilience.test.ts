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
const ALERT_EVENT = { duration: 800, query: 'SELECT 2' };

/** Flushes pending microtasks (dynamic import + then/catch) without fake timers. */
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/** The logger shape production (and passing suites) provide. */
function healthyLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), slowQuery: vi.fn() };
}

/** Installs a controllable `alertIfSlowQuery` for the >500ms path. */
function mockAlerts(alertIfSlowQuery: (...args: unknown[]) => unknown) {
  vi.doMock('@/lib/alerts', () => ({ alertIfSlowQuery }));
  return alertIfSlowQuery;
}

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
  vi.doUnmock('@/lib/metrics');
  vi.doUnmock('@/lib/alerts');
  vi.restoreAllMocks();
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

  it('does not throw when trackQueryDuration fails, and reports it once', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.doMock('@/lib/metrics', () => ({
      trackQueryDuration: vi.fn(() => {
        throw new Error('metrics exploded');
      }),
    }));
    const handler = await loadQueryHandler(healthyLogger());

    expect(() => handler(SLOW_EVENT)).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('does not throw when a broken logger fails above 500ms, and reports it only once', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const slowQuery = vi.fn(() => {
      throw new Error('observability exploded');
    });
    mockAlerts(vi.fn());
    const handler = await loadQueryHandler({ ...healthyLogger(), slowQuery });

    expect(() => handler(ALERT_EVENT)).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);

    expect(() => handler(ALERT_EVENT)).not.toThrow();
    expect(() => handler(ALERT_EVENT)).not.toThrow();
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('contains a rejected alert dispatch above 500ms and reports it once', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alertIfSlowQuery = mockAlerts(vi.fn(() => Promise.reject(new Error('alert exploded'))));
    const handler = await loadQueryHandler(healthyLogger());

    expect(() => handler(ALERT_EVENT)).not.toThrow();
    await flush();

    expect(alertIfSlowQuery).toHaveBeenCalledWith(800, 'SELECT 2');
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('neither throws nor retries when the diagnostic sink itself throws', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // A wrapped or instrumented stderr can throw from console.error itself.
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('stderr sink exploded');
      });
      const handler = await loadQueryHandler({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

      expect(() => handler(SLOW_EVENT)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledTimes(1);

      // The single failed attempt must not be retried on the next failure.
      expect(() => handler(SLOW_EVENT)).not.toThrow();
      expect(errorSpy).toHaveBeenCalledTimes(1);

      await flush();
      await flush();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('suppresses re-entry while the sink runs, so a re-entrant sink cannot recurse', async () => {
    // A wrapped or instrumented stderr can synchronously drive the handler back
    // into the diagnostic path. The suppression flag must already be set when
    // the sink runs, otherwise the re-entry recurses without bound.
    const slowQuery = vi.fn(() => {
      throw new Error('observability exploded');
    });
    let handlerRef: (event: unknown) => void = () => {};
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
      handlerRef(SLOW_EVENT);
    });
    const handler = await loadQueryHandler({ ...healthyLogger(), slowQuery });
    handlerRef = handler;

    expect(() => handler(SLOW_EVENT)).not.toThrow();
    expect(slowQuery).toHaveBeenCalledTimes(2); // once, plus the re-entry
    expect(errorSpy).toHaveBeenCalledTimes(1);
  });

  it('turns a throwing diagnostic sink into no unhandled rejection on the alert path', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {
        throw new Error('stderr sink exploded');
      });
      const alertIfSlowQuery = mockAlerts(vi.fn(() => Promise.reject(new Error('alert exploded'))));
      const handler = await loadQueryHandler(healthyLogger());

      expect(() => handler(ALERT_EVENT)).not.toThrow();
      await flush();
      expect(alertIfSlowQuery).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      expect(() => handler(ALERT_EVENT)).not.toThrow();
      await flush();
      expect(alertIfSlowQuery).toHaveBeenCalledTimes(2);
      expect(errorSpy).toHaveBeenCalledTimes(1);

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('dispatches the alert above 500ms with a healthy logger and no diagnostic', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const alertIfSlowQuery = mockAlerts(vi.fn());
    const handler = await loadQueryHandler(healthyLogger());

    handler(ALERT_EVENT);
    await flush();

    expect(alertIfSlowQuery).toHaveBeenCalledWith(800, 'SELECT 2');
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
