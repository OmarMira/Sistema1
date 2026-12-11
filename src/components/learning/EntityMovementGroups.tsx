'use client';
import React, { useState } from 'react';
import { Button } from '@/components/ui/button';
import type { EntityMovementGroup } from '@/lib/services/entity-movement-groups';

export function EntityMovementGroups({ groups, locale, compact = false }: { groups: EntityMovementGroup[]; locale: string; compact?: boolean }) {
  const [selected, setSelected] = useState<string | null>(null);
  const es = locale === 'es';
  if (!groups.length) return null;
  const money = (cents: number | null) => cents == null ? '—' : (cents / 100).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const current = groups.find(group => group.id === selected);
  return <section className="space-y-2 rounded-md border p-3" aria-label={es ? 'Grupos de movimientos' : 'Movement groups'}>
    <p className="text-sm font-medium">{es ? 'Movimientos separados; concepto pendiente' : 'Separate movements; concept pending'}</p>
    {!compact && <p className="text-xs text-muted-foreground">{es
      ? 'Seleccionar sólo muestra evidencia. Una misma descripción no confirma un mismo concepto ni crea una regla.'
      : 'Selection only shows evidence. Matching descriptions do not confirm a common concept or create a rule.'}</p>}
    {groups.map(group => <Button key={group.id} type="button" variant="outline" className="h-auto w-full justify-start whitespace-normal text-left"
      aria-pressed={selected === group.id} onClick={() => setSelected(group.id)} data-testid="movement-group">
      {group.description} — {es ? ({debit:'Salida',credit:'Entrada',zero:'Cero',unknown:'Sin dirección'})[group.direction] : group.direction}
      {' · '}{group.occurrences}{' · '}{compact ? money(group.amountCents) : group.amountCents === null ? '—' : `${group.amountCents} ${es ? 'centavos' : 'cents'}`}
    </Button>)}
    {current && <div data-testid="selected-movement-evidence" className="text-xs space-y-1">
      <p>{es ? 'Concepto pendiente de revisión' : 'Concept awaiting review'}</p>
      {!current.complete && <p>{es ? 'Evidencia incompleta: no está lista para una regla.' : 'Incomplete evidence: not ready for a rule.'}</p>}
      <p>{es ? 'Cuenta' : 'Account'}: {current.bankAccountId || '—'}</p>
      {current.members.map((member,index) => <p key={`${member.transactionId}-${index}`}>{member.transactionId || '—'} · {member.date} · {compact ? money(member.amountCents) : member.amountCents === null ? '—' : member.amountCents}{compact && ` · ${member.description}`}</p>)}
    </div>}
  </section>;
}
