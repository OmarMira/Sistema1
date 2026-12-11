// ─── Financial Dashboard Types & Constants ────────────────────────

export interface Transaction {
  id: string;
  fecha: string;
  descripcion: string;
  monto: number;
  tipo: 'credito' | 'debito';
  cuenta_contable: string;
  conciliado: boolean;
  categoria?: string;
  glAccountCode?: string | null;
  glAccountName?: string | null;
  glAccountType?: string | null;
  matchedRuleId?: string | null;
  matchedRuleName?: string | null;
  matchedRuleGlAccountName?: string | null;
}

// Color Palette Constants — resolves to the infographic design tokens in globals.css
export const PALETTE = {
  verde: 'var(--chart-2)',
  rojo: 'var(--app-destructive)',
  morado: 'var(--chart-4)',
  azul: 'var(--chart-1)',
  ambar: 'var(--chart-3)',
  gris: 'var(--chart-5)',
  verdeClaro: 'color-mix(in oklab, var(--chart-2) 85%, transparent)',
  rojoClaro: 'color-mix(in oklab, var(--app-destructive) 85%, transparent)',
};

export const MONTHS_SPANISH = [
  { key: '01', name: 'Ene' },
  { key: '02', name: 'Feb' },
  { key: '03', name: 'Mar' },
  { key: '04', name: 'Abr' },
  { key: '05', name: 'May' },
  { key: '06', name: 'Jun' },
  { key: '07', name: 'Jul' },
  { key: '08', name: 'Ago' },
  { key: '09', name: 'Sep' },
  { key: '10', name: 'Oct' },
  { key: '11', name: 'Nov' },
  { key: '12', name: 'Dic' },
];
