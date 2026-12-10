'use client';

import { Badge } from '@/components/ui/badge';
import { useLanguageStore } from '@/store/language-store';

const BALANCE_STYLES: Record<string, string> = {
  debit:
    'bg-primary/15 text-primary-text border-primary/20',
  credit:
    'bg-success/15 text-success-text border-success/20',
};

const BALANCE_KEYS: Record<string, string> = {
  debit: 'accounts.debit',
  credit: 'accounts.credit',
};

interface BalanceBadgeProps {
  normalBalance: string;
  className?: string;
}

export function BalanceBadge({ normalBalance, className }: BalanceBadgeProps) {
  const t = useLanguageStore((s) => s.t);
  const label = t(BALANCE_KEYS[normalBalance] ?? normalBalance);
  const style =
    BALANCE_STYLES[normalBalance] ??
    'bg-muted text-foreground';

  return (
    <Badge variant="outline" className={`font-medium ${style} ${className ?? ''}`}>
      {label}
    </Badge>
  );
}
