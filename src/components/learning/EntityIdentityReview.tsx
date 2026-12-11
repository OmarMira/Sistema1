'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

interface IdentityOption { id: string; canonicalName: string; type: string; source: string; mergedIntoId?: string | null; }
interface Props {
  companyId: string;
  observedName: string;
  locale: string;
  entityTypes?: readonly string[];
  onConfirmed: (identity: { id: string; canonicalName: string }) => void;
}

/** Identity confirmation alone never saves a relationship or an accounting rule. */
export function EntityIdentityReview({ companyId, observedName, locale, entityTypes, onConfirmed }: Props) {
  const es = locale === 'es';
  const [mode, setMode] = useState<'pending' | 'new' | 'existing'>('pending');
  const [canonicalName, setCanonicalName] = useState(observedName);
  const [entityType, setEntityType] = useState(entityTypes?.[0] ?? 'person');
  const [options, setOptions] = useState<IdentityOption[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [page, setPage] = useState(0);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const alive = useRef(true);
  const busy = useRef(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  async function loadPage(nextPage: number) {
    if (busy.current) return;
    busy.current = true;
    setLoading(true); setError('');
    try {
      const response = await fetch(`/api/company-knowledge?companyId=${encodeURIComponent(companyId)}&status=active&page=${nextPage}&limit=50`);
      if (!response.ok) throw new Error('identity list');
      const result = await response.json();
      if (!Array.isArray(result.data)) throw new Error('identity list');
      if (!alive.current) return;
      const entries = result.data.filter((entry: IdentityOption) => entry.id && !entry.mergedIntoId && ['user', 'company_knowledge'].includes(entry.source) && (!entityTypes || entityTypes.includes(entry.type?.toLowerCase())));
      setOptions(previous => nextPage === 1 ? entries : [...previous, ...entries.filter((entry: IdentityOption) => !previous.some(item => item.id === entry.id))]);
      setPage(nextPage); setMore(nextPage < result.pagination?.totalPages);
    } catch {
      if (alive.current) setError(es ? 'No se pudieron cargar las identidades. Reintentá.' : 'Could not load identities. Retry.');
    } finally { busy.current = false; if (alive.current) setLoading(false); }
  }

  async function confirm() {
    if (busy.current) return;
    const selected = options.find(option => option.id === selectedId);
    if (mode === 'pending' || (mode === 'existing' && !selected) || !canonicalName.trim()) return;
    busy.current = true; setSaving(true); setError('');
    try {
      const response = await fetch(`/api/company-knowledge/confirm-identity?companyId=${encodeURIComponent(companyId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canonicalName: selected?.canonicalName ?? canonicalName,
          observedAlias: observedName, entityType: selected?.type?.toLowerCase() ?? entityType,
          ...(mode === 'existing' && selected ? { targetEntityId: selected.id } : {}) }),
      });
      const result = await response.json();
      if (!response.ok || !result.data?.id || result.data?.identityStatus !== 'KNOWN') throw new Error('identity confirmation');
      if (alive.current) onConfirmed(result.data);
    } catch {
      if (alive.current) setError(es ? 'No se confirmó la identidad. Revisá posibles conflictos y reintentá.' : 'Identity was not confirmed. Review possible conflicts and retry.');
    } finally { busy.current = false; if (alive.current) setSaving(false); }
  }

  return <section className="space-y-3 rounded-md border p-3" aria-label={es ? 'Confirmar identidad' : 'Confirm identity'}>
    <p className="text-sm">{es ? 'Primero confirmá quién es. La similitud del nombre no confirma una identidad.' : 'First confirm who this is. A similar name does not confirm identity.'}</p>
    <p className="text-xs text-muted-foreground">{es ? 'Nombre observado:' : 'Observed name:'} {observedName}</p>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={saving || loading} onClick={() => { setMode('new'); setSelectedId(''); setError(''); }}>{es ? 'Es una entidad nueva' : 'New entity'}</Button>
      <Button size="sm" variant="outline" disabled={saving || loading} onClick={() => { setMode('existing'); setError(''); if (!page) void loadPage(1); }}>{es ? 'Es una entidad existente' : 'Existing entity'}</Button>
      <Button size="sm" variant="ghost" disabled={saving || loading} onClick={() => { setMode('pending'); setSelectedId(''); setError(''); }}>{es ? 'Dejar pendiente' : 'Leave pending'}</Button>
    </div>
    {mode === 'new' && <div className="space-y-2">
      <label className="block text-sm">{es ? 'Nombre canónico' : 'Canonical name'}<Input value={canonicalName} maxLength={200} disabled={saving} onChange={event => setCanonicalName(event.target.value)} /></label>
      <label className="block text-sm">{es ? 'Tipo de entidad' : 'Entity type'}<select className="block w-full rounded border p-2" value={entityType} disabled={saving} onChange={event => setEntityType(event.target.value)}>
        {(!entityTypes || entityTypes.includes('person')) && <option value="person">{es ? 'Persona' : 'Person'}</option>}{(!entityTypes || entityTypes.includes('company')) && <option value="company">{es ? 'Empresa' : 'Company'}</option>}
        {(!entityTypes || entityTypes.includes('financial_product')) && <option value="financial_product">{es ? 'Producto financiero' : 'Financial product'}</option>}{(!entityTypes || entityTypes.includes('platform')) && <option value="platform">{es ? 'Plataforma' : 'Platform'}</option>}{(!entityTypes || entityTypes.includes('asset')) && <option value="asset">{es ? 'Activo' : 'Asset'}</option>}
      </select></label>
    </div>}
    {mode === 'existing' && <div className="space-y-2">
      <label className="block text-sm">{es ? 'Identidad confirmada' : 'Confirmed identity'}<select className="block w-full rounded border p-2" value={selectedId} disabled={loading || saving} onChange={event => setSelectedId(event.target.value)}>
        <option value="">{es ? 'Seleccioná una identidad' : 'Select an identity'}</option>
        {options.map(option => <option key={option.id} value={option.id}>{option.canonicalName}</option>)}
      </select></label>
      {loading && <p role="status">{es ? 'Cargando identidades…' : 'Loading identities…'}</p>}
      <Button size="sm" variant="outline" disabled={loading || saving} onClick={() => void loadPage(more ? page + 1 : 1)}>{more ? (es ? 'Cargar más' : 'Load more') : (es ? 'Actualizar lista' : 'Refresh list')}</Button>
    </div>}
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    {mode !== 'pending' && <Button size="sm" disabled={saving || loading || (mode === 'new' ? !canonicalName.trim() : !selectedId)} onClick={() => void confirm()}>{saving ? (es ? 'Confirmando…' : 'Confirming…') : (es ? 'Confirmar solo identidad' : 'Confirm identity only')}</Button>}
    <p className="text-xs text-muted-foreground">{es ? 'No asigna una relación, no crea reglas y no modifica movimientos. Vincular un alias no fusiona dos registros existentes.' : 'Does not assign a relationship, create rules or modify movements. Linking an alias does not merge two existing records.'}</p>
  </section>;
}
