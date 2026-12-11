/**
 * Stable ordering for bulk application batches (S5).
 *
 * Bulk rule application selects a capped subset of eligible movements.
 * Without a deterministic order, repeated runs can pick an arbitrary
 * subset, re-processing some movements and starving others. This helper
 * imposes a total order (date asc, id asc). The caller must implement
 * progression: a sorted slice alone cannot advance past unmatched rows.
 */
export interface BatchableRow {
  id: string;
  date: Date | string | number;
}

export function orderStableBatch<T extends BatchableRow>(
  rows: readonly T[],
  cap: number,
): { batch: T[]; remaining: number } {
  if (!Number.isInteger(cap) || cap < 1) {
    throw new Error('orderStableBatch: cap must be a positive integer');
  }
  const sorted = [...rows].sort((a, b) => {
    const byDate = new Date(a.date).getTime() - new Date(b.date).getTime();
    if (byDate !== 0) return byDate;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
  return { batch: sorted.slice(0, cap), remaining: Math.max(0, sorted.length - cap) };
}
