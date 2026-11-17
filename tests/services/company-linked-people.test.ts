import { describe, expect, it } from 'vitest';
import { personMetadataSchema, companyMetadataSchema } from '@/internal/company-knowledge/entity/metadata-schemas';

describe('optional company link metadata', () => {
  it.each([personMetadataSchema, companyMetadataSchema])('keeps validated participation and dates without losing existing notes', schema => {
    const value = { notes: 'Preserve notes', companyLink: { ownershipPercent: 25, validFrom: '2026-01-01', validTo: '2026-12-31' } };
    expect(schema.parse(value)).toEqual(value);
  });
  it.each([{ ownershipPercent: -1 }, { ownershipPercent: 101 }, { ownershipPercent: '25' }, { validFrom: '2026-02-31' }, { validFrom: '2026-12-31', validTo: '2026-01-01' }])('rejects invalid participation or validity %#', companyLink => {
    expect(personMetadataSchema.safeParse({ companyLink }).success).toBe(false);
  });
  it('keeps previous note-only behavior and accepts zero and full participation', () => {
    expect(personMetadataSchema.parse({ notes: 'Original' })).toEqual({ notes: 'Original' });
    for (const ownershipPercent of [0, 100]) expect(companyMetadataSchema.parse({ companyLink: { ownershipPercent } })).toEqual({ companyLink: { ownershipPercent } });
  });
});
