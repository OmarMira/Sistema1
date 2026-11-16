'use client';

import { useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { AccountSelector, type GlAccountOption } from '@/components/spa/journal/AccountSelector';
import { useLanguageStore } from '@/store/language-store';
import { fromCents, sumCents, toCents } from '@/lib/money';

const COPY = {
  en: {
    pending: 'Pending clarification',
    question: 'This payment may include principal and interest. Enter the actual breakdown.',
    help: 'Enter both amounts (zero is allowed) so they equal the payment total. Without a valid answer, this movement stays pending; other movements can continue.',
    principal: 'Principal amount', interest: 'Interest amount',
    principalAccount: 'Principal account', interestAccount: 'Interest account',
    confirm: 'Confirm breakdown', saving: 'Saving…', failed: 'Could not save the breakdown. The movement remains pending.',
  },
  es: {
    pending: 'Pendiente de aclaración',
    question: 'Este pago puede incluir capital e intereses. Ingresá el desglose real.',
    help: 'Ingresá ambos importes (se admite cero) y verificá que sumen el total del pago. Sin una respuesta válida, este movimiento queda pendiente; los demás pueden continuar.',
    principal: 'Importe de capital', interest: 'Importe de intereses',
    principalAccount: 'Cuenta de capital', interestAccount: 'Cuenta de intereses',
    confirm: 'Confirmar desglose', saving: 'Guardando…', failed: 'No se pudo guardar el desglose. El movimiento sigue pendiente.',
  },
};

export function MovementBreakdownForm({ transaction, accounts, companyId, onResolved }: {
  companyId: string;
  transaction: { id: string; amount: number };
  accounts: GlAccountOption[];
  onResolved: (principalAccountId: string) => void;
}) {
  const language = useLanguageStore(state => state.language);
  const copy = COPY[language === 'es' ? 'es' : 'en'];
  const id = useId();
  const [principal, setPrincipal] = useState('');
  const [interest, setInterest] = useState('');
  const [principalAccount, setPrincipalAccount] = useState<string | null>(null);
  const [interestAccount, setInterestAccount] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  let valid = false;
  try {
    const amounts = [principal, interest];
    valid = amounts.every(value => /^\d+(?:\.\d{1,2})?$/.test(value) && toCents(value) >= 0)
      && sumCents(...amounts.map(toCents)) === Math.abs(toCents(transaction.amount))
      && Math.abs(toCents(transaction.amount)) > 0
      && (toCents(principal) === 0 || accounts.some(account => account.id === principalAccount))
      && (toCents(interest) === 0 || accounts.some(account => account.id === interestAccount));
  } catch { /* Incomplete or out-of-range input stays pending. */ }

  const submit = async () => {
    if (!valid || saving || !companyId) return;
    setSaving(true); setError(null);
    try {
      const response = await fetch(`/api/transactions/${encodeURIComponent(transaction.id)}/breakdown?companyId=${encodeURIComponent(companyId)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          principal: { amount: principal, glAccountId: principalAccount },
          interest: { amount: interest, glAccountId: interestAccount },
        }),
      });
      const data = await response.json();
      if (!response.ok) { setError(data.error || copy.failed); return; }
      onResolved(data.transaction.glAccountId);
    } catch { setError(copy.failed); }
    finally { setSaving(false); }
  };

  return <section className="space-y-3 rounded-md border p-3" aria-label={copy.pending}>
    <p className="font-medium">{copy.pending}</p>
    <p className="text-sm">{copy.question} ({fromCents(Math.abs(toCents(transaction.amount))).toFixed(2)})</p>
    <p className="text-xs text-muted-foreground">{copy.help}</p>
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-2">
        <label htmlFor={`${id}-principal`}>{copy.principal}</label>
        <Input id={`${id}-principal`} type="number" min="0" step="0.01" value={principal} onChange={event => setPrincipal(event.target.value)} disabled={saving} />
        <AccountSelector accounts={accounts} value={principalAccount} onChange={setPrincipalAccount} placeholder={copy.principalAccount} disabled={saving} />
      </div>
      <div className="space-y-2">
        <label htmlFor={`${id}-interest`}>{copy.interest}</label>
        <Input id={`${id}-interest`} type="number" min="0" step="0.01" value={interest} onChange={event => setInterest(event.target.value)} disabled={saving} />
        <AccountSelector accounts={accounts} value={interestAccount} onChange={setInterestAccount} placeholder={copy.interestAccount} disabled={saving} />
      </div>
    </div>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
    <Button type="button" onClick={() => void submit()} disabled={!valid || saving || !companyId}>{saving ? copy.saving : copy.confirm}</Button>
  </section>;
}
