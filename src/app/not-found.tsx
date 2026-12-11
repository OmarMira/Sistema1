import Link from 'next/link';

export default function NotFound() {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-3 bg-background p-6 text-center">
      <p className="text-5xl font-bold tracking-tight text-foreground">404</p>
      <h1 className="text-lg font-semibold text-foreground">Página no encontrada</h1>
      <p className="max-w-sm text-sm text-muted-foreground">
        La página que buscas no existe o cambió de dirección.
      </p>
      <Link
        href="/"
        className="mt-2 text-sm font-semibold text-primary-text underline underline-offset-4"
      >
        Volver al inicio
      </Link>
    </main>
  );
}
