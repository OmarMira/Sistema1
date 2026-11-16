import { describe, it, expect } from 'vitest';
import { orderStableBatch } from '@/lib/services/apply-all-batch';

const row = (id: string, date: string) => ({ id, date: new Date(date) });

describe('S5: stable advancing batches without duplicate application', () => {
  it('imposes a total order (date asc, id asc) regardless of input order', () => {
    const rows = [row('c', '2026-01-03'), row('a', '2026-01-01'), row('b', '2026-01-02'), row('a2', '2026-01-01')];
    const { batch, remaining } = orderStableBatch(rows, 4);
    expect(batch.map((r) => r.id)).toEqual(['a', 'a2', 'b', 'c']);
    expect(remaining).toBe(0);
  });

  it('caps the batch and reports the explicit remainder', () => {
    const rows = [1, 2, 3, 4, 5].map((n) => row(`id-${n}`, `2026-01-0${n}`));
    const { batch, remaining } = orderStableBatch(rows, 2);
    expect(batch.map((r) => r.id)).toEqual(['id-1', 'id-2']);
    expect(remaining).toBe(3);
  });

  it('advances without overlap across consecutive batches', () => {
    const rows = Array.from({ length: 5 }, (_, i) => row(`tx-${String(i).padStart(2, '0')}`, `2026-01-${String(i + 10).padStart(2, '0')}`));
    const first = orderStableBatch(rows, 2);
    // First batch was applied: those movements are no longer eligible.
    const appliedIds = new Set(first.batch.map((r) => r.id));
    const next = orderStableBatch(rows.filter((r) => !appliedIds.has(r.id)), 2);
    expect(next.batch.map((r) => r.id)).toEqual(['tx-02', 'tx-03']);
    expect(next.batch.some((r) => appliedIds.has(r.id))).toBe(false);
    expect(next.remaining).toBe(1);
  });

  it('rejects a non-positive-integer cap instead of silently misbehaving', () => {
    expect(() => orderStableBatch([], 0)).toThrow('cap must be a positive integer');
    expect(() => orderStableBatch([], 1.5)).toThrow('cap must be a positive integer');
  });
});
