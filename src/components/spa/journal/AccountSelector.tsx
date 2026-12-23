'use client';

import * as React from 'react';
import { Check, ChevronsUpDown, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { GAAP_TYPE_ORDER } from '@/lib/constants/account-types';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useLanguageStore } from '@/store/language-store';

export interface GlAccountOption {
  id: string;
  code: string;
  name: string;
  accountType: string;
  normalBalance: string;
  parentId?: string | null;
}

interface AccountSelectorProps {
  accounts: GlAccountOption[];
  value: string | null;
  onChange: (accountId: string | null) => void;
  placeholder?: string;
  showFullName?: boolean;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const accountTypeColors: Record<string, string> = {
  asset: 'bg-primary/15 text-primary-text',
  liability: 'bg-purple-100 text-purple-700 dark:bg-purple-900/40 dark:text-purple-300',
  equity: 'bg-warning/15 text-warning',
  revenue: 'bg-success/15 text-success-text',
  expense: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
};

const accountTypeLabels: Record<string, Record<string, string>> = {
  asset: { en: 'Asset', es: 'Activo' },
  liability: { en: 'Liability', es: 'Pasivo' },
  equity: { en: 'Equity', es: 'Capital' },
  revenue: { en: 'Revenue', es: 'Ingreso' },
  expense: { en: 'Expense', es: 'Gasto' },
};

export function AccountSelector({
  accounts,
  value,
  onChange,
  placeholder,
  showFullName = false,
  disabled = false,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: AccountSelectorProps) {
  const [internalOpen, setInternalOpen] = React.useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = controlledOnOpenChange ?? setInternalOpen;
  const t = useLanguageStore((s) => s.t);

  const selectedAccount = accounts.find((a) => a.id === value);

  // Group accounts by type
  const groupedAccounts = React.useMemo(() => {
    const groups: Record<string, GlAccountOption[]> = {};
    for (const account of accounts) {
      if (!groups[account.accountType]) {
        groups[account.accountType] = [];
      }
      groups[account.accountType].push(account);
    }
    return groups;
  }, [accounts]);

  const typeOrder = GAAP_TYPE_ORDER;

  const lang = useLanguageStore((s) => s.language);

  function handleClear(e: React.MouseEvent) {
    e.stopPropagation();
    onChange(null);
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className={cn(
            'w-full min-w-0 justify-between font-normal',
            showFullName ? 'h-9 whitespace-nowrap text-left' : 'h-9',
            !selectedAccount && 'text-muted-foreground',
            disabled && 'opacity-50 cursor-not-allowed',
          )}
          disabled={disabled}
        >
          {selectedAccount ? (
            <span className={cn("flex min-w-0 items-center gap-2", showFullName ? "overflow-x-auto" : "truncate")} title={showFullName ? selectedAccount.name : undefined}>
              <span className="font-mono text-xs text-primary-text shrink-0">
                {selectedAccount.code}
              </span>
              <span className={showFullName ? "shrink-0 whitespace-nowrap" : "truncate"}>{selectedAccount.name}</span>
            </span>
          ) : (
            <span className={showFullName ? "min-w-0 overflow-x-auto whitespace-nowrap" : "truncate"} title={showFullName ? placeholder : undefined}>{placeholder ?? t('journal.selectAccount')}</span>
          )}
          {selectedAccount && !disabled && (
            <X
              className="ml-1 size-3 shrink-0 opacity-50 hover:opacity-100"
              onClick={handleClear}
            />
          )}
          {!disabled && <ChevronsUpDown className="ml-1 size-3 shrink-0 opacity-50" />}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className={cn('p-0', showFullName
          ? 'w-max min-w-[min(var(--radix-popover-trigger-width),var(--radix-popover-content-available-width))] max-w-[min(calc(100vw-1rem),var(--radix-popover-content-available-width))]'
          : 'w-[--radix-popover-trigger-width]')}
        align="start"
      >
        <Command>
          <CommandInput placeholder={`${t('common.search')}...`} />
          <CommandList className="max-h-[280px]">
            <CommandEmpty>{t('journal.noAccountsFound')}</CommandEmpty>
            {typeOrder.map((type) => {
              const group = groupedAccounts[type];
              if (!group || group.length === 0) return null;
              return (
                <CommandGroup
                  key={type}
                  heading={
                    <span className="flex items-center gap-2">
                      <Badge
                        variant="outline"
                        className={cn('text-[10px] px-1.5 py-0', accountTypeColors[type])}
                      >
                        {accountTypeLabels[type]?.[lang] ?? type}
                      </Badge>
                    </span>
                  }
                >
                  {group.map((account) => (
                    <CommandItem
                      key={account.id}
                      value={`${account.code} ${account.name}`}
                      onSelect={() => {
                        onChange(account.id === value ? null : account.id);
                        setOpen(false);
                      }}
                    >
                      <Check
                        className={cn(
                          'mr-2 size-4 shrink-0',
                          value === account.id ? 'opacity-100' : 'opacity-0',
                        )}
                      />
                      <span className="font-mono text-xs text-primary-text shrink-0 min-w-[8ch] whitespace-nowrap text-right mr-2">
                        {account.code}
                      </span>
                      <span className={showFullName ? 'min-w-0 break-words' : 'min-w-0 truncate'} title={account.name}>{account.name}</span>
                    </CommandItem>
                  ))}
                </CommandGroup>
              );
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
