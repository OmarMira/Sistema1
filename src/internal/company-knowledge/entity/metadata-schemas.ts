import { z } from 'zod';

// ───────────────────────────────────────────────
// Per-type metadata schemas
// ───────────────────────────────────────────────

export const companyLinkSchema = z.object({
  ownershipPercent: z.number().finite().min(0).max(100).optional(),
  validFrom: z.string().date().optional(),
  validTo: z.string().date().optional(),
}).strict().refine(value => !value.validFrom || !value.validTo || value.validFrom <= value.validTo,
  { message: 'Validity end must not precede its start' });

export const personMetadataSchema = z.object({
  companyLink: companyLinkSchema.optional(),
  relationship: z.string().optional(),
  notes: z.string().optional(),
});

export const companyMetadataSchema = z.object({
  companyLink: companyLinkSchema.optional(),
  industry: z.string().optional(),
  taxId: z.string().optional(),
  notes: z.string().optional(),
});

export const financialProductMetadataSchema = z.object({
  productType: z.string(),
  issuer: z.string().optional(),
  accountType: z.string().optional(),
});

export const platformMetadataSchema = z.object({
  platformType: z.string(),
  url: z.string().url().optional(),
});

export const assetMetadataSchema = z.object({
  assetType: z.string(),
  estimatedValue: z.number().positive().optional(),
});

// ───────────────────────────────────────────────
// Discriminated union — validates metadata based on entity type
// 'platform' metadata MUST NOT accept 'assetType'.
// ───────────────────────────────────────────────

export const entityMetadataByType = {
  person: personMetadataSchema,
  company: companyMetadataSchema,
  financial_product: financialProductMetadataSchema,
  platform: platformMetadataSchema,
  asset: assetMetadataSchema,
} as const;
