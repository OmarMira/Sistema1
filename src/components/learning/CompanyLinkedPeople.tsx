'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { companyLinkSchema } from '@/internal/company-knowledge/entity/metadata-schemas';
import { EntityIdentityReview } from './EntityIdentityReview';

const TYPES = ['person', 'company'] as const;
const LABELS = { owner: ['Socio', 'Owner / partner'], employee: ['Empleado', 'Employee'], related_company: ['Empresa vinculada', 'Related company'] } as const;
type LinkRole = keyof typeof LABELS;
interface Person { id: string; canonicalName: string; relationship?: string; metadata?: { companyLink?: { ownershipPercent?: number; validFrom?: string; validTo?: string } }; }

function LinkedPeopleForm({ companyId, locale }: { companyId: string; locale: string }) {
  const es = locale === 'es';
  const [name, setName] = useState('');
  const [identity, setIdentity] = useState<{ id: string; canonicalName: string } | null>(null);
  const [role, setRole] = useState<LinkRole>('owner');
  const [percent, setPercent] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [people, setPeople] = useState<Person[]>([]);
  const [page, setPage] = useState(0);
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pending, setPending] = useState('');
  const mounted = useRef(true), saving = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  async function load(next: number) {
    setError('');
    try {
      const response = await fetch(`/api/company-knowledge?companyId=${encodeURIComponent(companyId)}&status=active&limit=50&page=${next}`);
      if (!response.ok) throw new Error('list');
      const result = await response.json();
      if (!Array.isArray(result.data)) throw new Error('list');
      if (!mounted.current) return;
      const rows = result.data.filter((row: Person & { source: string; mergedIntoId?: string }) => !row.mergedIntoId && ['user', 'company_knowledge'].includes(row.source) && row.relationship && row.relationship in LABELS);
      setPeople(previous => next === 1 ? rows : [...previous, ...rows.filter((row: Person) => !previous.some(item => item.id === row.id))]);
      setPage(next); setMore(next < result.pagination?.totalPages);
    } catch { if (mounted.current) setError(es ? 'No se pudo cargar la lista de vinculados.' : 'Could not load linked people.'); }
  }
  useEffect(() => { void load(1); }, [companyId]);
  async function propose() {
    if (!identity || saving.current) return;
    const companyLink = companyLinkSchema.safeParse({
      ...(role === 'owner' && percent !== '' ? { ownershipPercent: Number(percent) } : {}),
      ...(from ? { validFrom: from } : {}), ...(to ? { validTo: to } : {}),
    });
    if (!companyLink.success) { setError(es ? 'Revisá la participación (0–100) y las fechas de vigencia.' : 'Review ownership (0–100) and validity dates.'); return; }
    saving.current = true; setBusy(true); setError(''); setPending('');
    try {
      const response = await fetch(`/api/company-knowledge/${encodeURIComponent(identity.id)}/propose-update?companyId=${encodeURIComponent(companyId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ updates: { relationship: role, companyLink: companyLink.data } }),
      });
      const result = await response.json();
      if (!response.ok || !result.pendingApprovalId) throw new Error('proposal');
      if (mounted.current) { setPending(result.pendingApprovalId); setIdentity(null); setName(''); setPercent(''); setFrom(''); setTo(''); }
    } catch { if (mounted.current) setError(es ? 'No se pudo proponer el vínculo. Reintentá sin duplicar la identidad.' : 'Could not propose the relationship. Retry without duplicating the identity.'); }
    finally { saving.current = false; if (mounted.current) setBusy(false); }
  }
  return <div className="space-y-3 pt-3">
    <p className="text-xs text-muted-foreground">{es ? 'Opcional. Reutiliza las identidades y alias de la empresa. No crea usuarios, permisos, reglas ni movimientos contables.' : 'Optional. Reuses company identities and aliases. Creates no users, permissions, rules or accounting movements.'}</p>
    <ul className="space-y-1 text-sm" aria-label={es ? 'Vínculos confirmados' : 'Confirmed relationships'}>
      {people.map(person => <li key={person.id}>{person.canonicalName} — {LABELS[person.relationship as LinkRole]?.[es ? 0 : 1]}
        {person.metadata?.companyLink?.ownershipPercent !== undefined && ` · ${person.metadata.companyLink.ownershipPercent}%`}
        {person.metadata?.companyLink?.validFrom && ` · ${person.metadata.companyLink.validFrom}`}{person.metadata?.companyLink?.validTo && ` → ${person.metadata.companyLink.validTo}`}
      </li>)}
    </ul>
    <Button size="sm" variant="outline" disabled={busy} onClick={() => void load(more ? page + 1 : 1)}>{more ? (es ? 'Cargar más vínculos' : 'Load more relationships') : (es ? 'Actualizar vínculos' : 'Refresh relationships')}</Button>
    {!identity ? <>
      <label className="block text-sm">{es ? 'Nombre de la persona o empresa' : 'Person or company name'}<Input value={name} maxLength={200} onChange={event => { setName(event.target.value); setPending(''); }} /></label>
      {name.trim() && <EntityIdentityReview key={`${companyId}:${name}`} companyId={companyId} observedName={name.trim()} locale={locale} entityTypes={TYPES} onConfirmed={setIdentity} />}
    </> : <div className="space-y-3">
      <p className="text-sm font-medium">{identity.canonicalName}</p>
      <label className="block text-sm">{es ? 'Relación con la empresa' : 'Company relationship'}<select className="block w-full rounded border p-2" value={role} disabled={busy} onChange={event => setRole(event.target.value as LinkRole)}>
        {Object.entries(LABELS).map(([value, labels]) => <option key={value} value={value}>{labels[es ? 0 : 1]}</option>)}
      </select></label>
      {role === 'owner' && <label className="block text-sm">{es ? 'Participación % (opcional)' : 'Ownership % (optional)'}<Input type="number" min={0} max={100} step="any" value={percent} disabled={busy} onChange={event => setPercent(event.target.value)} /></label>}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="text-sm">{es ? 'Desde (opcional)' : 'From (optional)'}<Input type="date" value={from} disabled={busy} onChange={event => setFrom(event.target.value)} /></label>
        <label className="text-sm">{es ? 'Hasta (opcional)' : 'Until (optional)'}<Input type="date" value={to} disabled={busy} onChange={event => setTo(event.target.value)} /></label>
      </div>
      <Button size="sm" disabled={busy} onClick={() => void propose()}>{busy ? (es ? 'Proponiendo…' : 'Proposing…') : (es ? 'Proponer vínculo' : 'Propose relationship')}</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setIdentity(null)}>{es ? 'Cambiar identidad' : 'Change identity'}</Button>
    </div>}
    {pending && <p role="status" className="text-sm">{es ? 'Propuesta pendiente de aprobación por otro administrador en Conocimiento de empresa. No se activó ningún vínculo ni regla.' : 'Proposal awaits another administrator’s approval in Company Knowledge. No relationship or rule was activated.'} <span className="text-xs">{pending}</span></p>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}

export function CompanyLinkedPeople({ companyId, locale }: { companyId: string; locale: string }) {
  const [open, setOpen] = useState(false);
  if (!companyId) return null;
  return <details className="rounded-lg border bg-card p-4" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-semibold">{locale === 'es' ? 'Socios y vinculados (opcional)' : 'Partners and linked people (optional)'}</summary>
    {open && <LinkedPeopleForm key={companyId} companyId={companyId} locale={locale} />}
  </details>;
}
