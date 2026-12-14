'use client';

import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { useLanguageStore } from '@/store/language-store';

/* ─── Types ─── */

/** A movement two or more active rules match, as reported by apply-all. */
export interface RuleConflict {
  transaction: {
    id: string;
    date: string;
    description: string;
    amount: number;
  };
  rules: Array<{ id: string; name: string }>;
}

interface RuleConflictsPanelProps {
  conflicts: RuleConflict[];
  /** The operator picked which competing rule stays active. */
  onChooseRule: (conflict: RuleConflict, keptRuleId: string) => void;
  resolvingTransactionId?: string | null;
}

/* ─── Component ─── */

/**
 * Conflicts reported by an apply-all run: movements that were NOT applied
 * because more than one active rule matches them. Nothing is resolved here on
 * its own — the operator chooses which rule stays active, and every other
 * competing rule is deactivated through the same update path as the list
 * switch. It renders next to the rules table, never as a modal over it.
 */
export function RuleConflictsPanel({
  conflicts,
  onChooseRule,
  resolvingTransactionId = null,
}: RuleConflictsPanelProps) {
  const t = useLanguageStore((s) => s.t);

  if (conflicts.length === 0) return null;

  return (
    <Card data-testid="rule-conflicts-panel" className="border-warning/50 bg-warning/5">
      <CardContent className="p-4 space-y-3">
        <div className="flex items-start gap-2">
          <AlertTriangle className="size-4 shrink-0 mt-0.5 text-warning" />
          <div className="space-y-1">
            <h3 className="text-sm font-semibold">{t('bankRules.conflicts.title')}</h3>
            <p className="text-xs text-muted-foreground">{t('bankRules.conflicts.description')}</p>
          </div>
        </div>

        <p data-testid="rule-conflicts-count" className="text-sm font-medium">
          {t('bankRules.conflicts.blockedCount', { count: conflicts.length })}
        </p>

        <div className="divide-y rounded-lg border border-warning/40">
          {conflicts.map((conflict) => (
            <div
              key={conflict.transaction.id}
              data-testid={`rule-conflict-${conflict.transaction.id}`}
              className="px-3 py-2 space-y-1.5 text-sm"
            >
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium truncate">{conflict.transaction.description}</span>
                <span className="font-mono text-xs text-muted-foreground">
                  {typeof conflict.transaction.date === 'string'
                    ? conflict.transaction.date.slice(0, 10)
                    : ''}{' '}
                  · {conflict.transaction.amount}
                </span>
              </div>
              <p className="text-xs text-muted-foreground">{t('bankRules.conflicts.reason')}</p>
              <div className="space-y-1">
                {conflict.rules.map((rule) => (
                  <div key={rule.id} className="flex items-center justify-between gap-2">
                    <span className="truncate">{rule.name}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid={`conflict-keep-${rule.id}`}
                      disabled={resolvingTransactionId === conflict.transaction.id}
                      onClick={() => onChooseRule(conflict, rule.id)}
                    >
                      {t('bankRules.conflicts.keepActive').replace('{name}', rule.name)}
                    </Button>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        <p className="text-xs text-muted-foreground">{t('bankRules.conflicts.hint')}</p>
      </CardContent>
    </Card>
  );
}
