import { companyLinkSchema } from '@/internal/company-knowledge/entity/metadata-schemas';

export interface ConfirmedRelationshipFact {
  entityId: string;
  canonicalName: string;
  relationship: string;
  role: string | null;
  validity: 'current' | 'expired' | 'future' | 'invalid';
  validFrom?: string;
  validTo?: string;
}
interface RelationshipRecord {
  id: string;
  canonicalName: string;
  relationship: string | null;
  metadata: unknown;
}
const operationalRoles = new Map<string, string>([
  ['owner', 'SOCIO'], ['employee', 'EMPLEADO'], ['vendor', 'PROVEEDOR'],
  ['customer', 'CLIENTE'], ['tenant', 'INQUILINO'], ['lender', 'PRESTAMO'],
  ['credit_card_provider', 'TARJETA_CREDITO'],
]);

// Input must already be scoped to a confirmed active identity in the tenant.
// Business relationships are facts, not exclusive roles or accounting treatment.
export function projectConfirmedRelationship(record: RelationshipRecord, now = new Date()): ConfirmedRelationshipFact | null {
  if (!record.relationship) return null;
  const base = { entityId: record.id, canonicalName: record.canonicalName,
    relationship: record.relationship, role: operationalRoles.get(record.relationship) ?? null };
  const metadata = record.metadata;
  if (metadata !== null && (typeof metadata !== 'object' || Array.isArray(metadata))) {
    return { ...base, validity: 'invalid' };
  }
  const link = (metadata as { companyLink?: unknown } | null)?.companyLink;
  const bounds = companyLinkSchema.safeParse(link === undefined ? {} : link);
  if (!bounds.success || !Number.isFinite(now.getTime())) return { ...base, validity: 'invalid' };
  const { validFrom, validTo } = bounds.data;
  const today = now.toISOString().slice(0, 10);
  return { ...base, ...(validFrom ? { validFrom } : {}), ...(validTo ? { validTo } : {}),
    validity: validFrom && today < validFrom ? 'future' : validTo && today > validTo ? 'expired' : 'current' };
}

// Keep the AI/local proposal intact. A difference is explicit, not a reason to
// overwrite approved knowledge: a partner may also be a customer or vendor.
export function compareConfirmedRelationship<T extends { suggestedRole?: unknown; autoAssign?: unknown }>(
  proposal: T, fact: ConfirmedRelationshipFact | null,
): T & { confirmedRelationship?: ConfirmedRelationshipFact; relationshipConflict?: boolean } {
  if (!fact) return proposal;
  const current = fact.validity === 'current';
  const agrees = current && fact.role !== null && typeof proposal.suggestedRole === 'string' &&
    proposal.suggestedRole.trim().toUpperCase() === fact.role;
  return { ...proposal, confirmedRelationship: fact,
    relationshipConflict: current && fact.role !== null && !agrees,
    ...(!agrees ? { autoAssign: false } : {}) };
}
