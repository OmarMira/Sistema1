import { notFound } from 'next/navigation';
import type { Metadata } from 'next';
import { ChevronRight } from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';

export const metadata: Metadata = {
  title: 'Entender movimiento · AccountExpress',
  description: 'Prototipo de solo lectura con movimientos ficticios.',
};

const movements = [
  {
    label: '12 jun · PAGO TARJETA',
    amount: 'Salida · $820',
    title: 'Posible pago de tarjeta',
    explanation: 'La descripción y la dirección coinciden con un pago de tarjeta que confirmaste para esta cuenta.',
  },
  {
    label: '11 jun · TRANSFERENCIA',
    amount: 'Salida · $240',
    title: 'Hay más de una explicación',
    explanation: 'La misma descripción figura en movimientos con explicaciones distintas. No se eligió ninguna.',
  },
  {
    label: '10 jun · ABONO TARJETA',
    amount: 'Entrada · $80',
    title: 'El dinero entró, no salió',
    explanation: 'Una explicación de pago anterior corresponde a una salida. No se usó para esta entrada.',
  },
  {
    label: '9 jun · DÉBITO 074',
    amount: 'Salida · $35',
    title: 'Sin coincidencia exacta',
    explanation: 'No hay una explicación autorizada que coincida con este movimiento.',
  },
] as const;

export default function MovementReadingPage() {
  if (process.env.NODE_ENV === 'production') notFound();
  return (
    <div lang="es" className="min-h-dvh bg-muted font-sans text-sm text-foreground">
      <header className="flex min-h-14 items-center border-b bg-card px-4 py-2 text-lg font-semibold sm:px-6">
        AccountExpress · Actividad bancaria
      </header>
      <main className="mx-auto w-full max-w-5xl px-4 py-6 sm:px-6">
        <div className="mb-6 space-y-2">
          <p className="text-xs font-semibold text-muted-foreground">PROTOTIPO · DATOS FICTICIOS</p>
          <h1 className="text-2xl font-semibold">Movimientos</h1>
          <p>Abrí un movimiento para ver qué se puede explicar con la evidencia disponible.</p>
        </div>

        <ul className="rounded-lg border bg-card">
          {movements.map(({ label, amount, title, explanation }, index) => (
            <li key={label} className="border-b last:border-b-0">
              <details open={index === 0} className="group">
                <summary className="grid cursor-pointer list-none grid-cols-[1rem_minmax(0,1fr)] items-start gap-2 rounded-md p-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
                  <ChevronRight aria-hidden="true" className="mt-1 size-4 group-open:rotate-90" />
                  <span className="space-y-1">
                    <span className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                      <strong>{label}</strong>
                      <span>{amount}</span>
                    </span>
                    <span className="block text-primary underline">Entender movimiento</span>
                  </span>
                </summary>
                <article className="mx-auto max-w-[38em] px-4 pb-6 pt-2 sm:px-6">
                  <Card className="gap-0 rounded-lg border-t-4 border-t-primary bg-accent py-4 text-foreground shadow-none">
                    <CardContent className="space-y-2 px-4 sm:px-6">
                      <p className="text-xs font-semibold text-muted-foreground">EXPLICACIÓN · SOLO LECTURA</p>
                      <h2 className="text-lg font-semibold">{title}</h2>
                      <p>{explanation}</p>
                      <p className="text-xs text-muted-foreground">La clasificación no cambia.</p>
                    </CardContent>
                  </Card>
                </article>
              </details>
            </li>
          ))}
        </ul>
      </main>
    </div>
  );
}
