import { vi } from 'vitest';

// Isolated rule suites must never construct or access the real database client.
vi.mock('@/lib/db', () => ({
  db: new Proxy({}, {
    get(_target, key) {
      throw new Error(`Offline bank-rule suite attempted database access: ${String(key)}`);
    },
  }),
}));
