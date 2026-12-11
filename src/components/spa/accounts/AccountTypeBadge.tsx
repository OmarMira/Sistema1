'use client';

import { Badge } from '@/components/ui/badge';
import { useLanguageStore } from '@/store/language-store';
import { ACCOUNT_TYPES } from '@/lib/constants/account-types';

const ACCOUNT_TYPE_STYLES: Record<string, string> = {
  asset:
    'bg-primary/15 text-primary-text border-primary/20',
  liability:
    'bg-warning/15 text-warning border-warning/20',
  equity:
    'bg-violet-100 text-violet-800 dark:bg-violet-900/40 dark:text-violet-300 border-violet-200 dark:border-violet-800',
  revenue:
    'bg-success/15 text-success-text border-success/20',
  expense:
    'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300 border-rose-200 dark:border-rose-800',
};

const ACCOUNT_TYPE_KEYS: Record<string, string> = Object.fromEntries(
  ACCOUNT_TYPES.map((t) => [t, `accounts.${t}`]),
);

interface AccountTypeBadgeProps {
  accountType: string;
  className?: string;
}

export function AccountTypeBadge({ accountType, className }: AccountTypeBadgeProps) {
  const t = useLanguageStore((s) => s.t);
  const label = t(ACCOUNT_TYPE_KEYS[accountType] ?? accountType);
  const style =
    ACCOUNT_TYPE_STYLES[accountType] ??
    'bg-muted text-foreground';

  return (
    <Badge variant="outline" className={`font-medium ${style} ${className ?? ''}`}>
      {label}
    </Badge>
  );
}
