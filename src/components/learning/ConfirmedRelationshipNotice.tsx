import React from 'react';
import { Button } from '@/components/ui/button';
import { ROLE_LABELS, type EntityRole } from '@/lib/constants/entity-roles';
import type { ConfirmedRelationshipFact } from '@/lib/services/confirmed-relationship';

export function ConfirmedRelationshipNotice({ fact, conflict, locale, onUse }: {
  fact: ConfirmedRelationshipFact;
  conflict: boolean;
  locale: string;
  onUse?: () => void;
}) {
  const es = locale === 'es';
  const current = fact.validity === 'current';
  return <div className="rounded-md border p-3 space-y-2 text-sm" data-testid="confirmed-relationship-fact">
    <p className="font-medium">{es ? 'Hecho confirmado en Conocimiento' : 'Confirmed Company Knowledge fact'}: {fact.canonicalName} — {fact.role ? ROLE_LABELS[fact.role as EntityRole] || fact.role : fact.relationship.replaceAll('_', ' ')}</p>
    {current && conflict && <p role="alert">{es
      ? 'La propuesta difiere del hecho confirmado. Las relaciones pueden coexistir; aceptarla no modifica este hecho ni su aprobación.'
      : 'The proposal differs from the confirmed fact. Relationships may coexist; accepting it does not change this fact or its approval.'}</p>}
    {!current && <p role="alert">{fact.validity === 'invalid'
      ? (es ? 'La vigencia guardada es inválida. Este hecho no se trata como vigente.' : 'Stored validity is invalid. This fact is not treated as current.')
      : (es ? 'Este hecho está fuera de su período de vigencia.' : 'This fact is outside its validity period.')}</p>}
    {(fact.validFrom || fact.validTo) && <p>{fact.validFrom || '…'} — {fact.validTo || '…'} (UTC)</p>}
    {current && fact.role && onUse && <Button size="sm" variant="outline" onClick={onUse}>
      {es ? 'Usar relación confirmada' : 'Use confirmed relationship'}
    </Button>}
  </div>;
}
