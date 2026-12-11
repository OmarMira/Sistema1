import { expect, it } from 'vitest';
import { db } from '@/lib/db';
import { MemoryAdapter } from '../../src/memory/adapter';
import { learnFromCorrection, lookupTreatment, normalizeDescription } from '../../src/memory/classification-knowledge';

it.each([false, true])('isolates identical bytes by type (reverse=%s)', async reverse => {
  const { id } = await db.company.create({ data: { legalName: 'Synthetic memory scope' } });
  const adapter = new MemoryAdapter(db, fn => db.$transaction(fn));
  const content = JSON.stringify({ pattern: normalizeDescription('Synthetic transfer'), glAccountId: 'gl-test', direction: 'debit', source: 'user_correction', transactionId: 'tx-test' });
  const record = (type: string, text = content) => adapter.record({ companyId: id, type, content: text, sourceAuthor: 'fixture', sourceName: 'fixture' });
  const learn = () => learnFromCorrection(adapter, id, 'Synthetic transfer', 'gl-test', 'debit', 'tx-test');
  try {
    if (reverse) expect(await learn()).toMatchObject({ ok: true, action: 'recorded' });
    const advisory = await record('economic_explanation');
    if (!reverse) expect(await learn()).toMatchObject({ ok: true, action: 'recorded' });
    const classified = await adapter.getExactContentByType(id, 'classification', content);
    expect(classified?.id).toBeTruthy();
    expect(classified!.id).not.toBe(advisory.id);
    expect((await adapter.getExactContentByType(id, 'economic_explanation', content))?.id).toBe(advisory.id);
    expect(await learn()).toMatchObject({ ok: true, action: 'no_op', itemId: classified!.id });
    await record('economic_explanation', JSON.stringify({ entityId: 'test-entity', glAccountId: 'gl-test', direction: 'debit' }));
    expect(await lookupTreatment(adapter, id, 'test-entity', 'debit')).toEqual({ status: 'NOT_FOUND' });
  } finally { await db.company.delete({ where: { id } }); }
});
