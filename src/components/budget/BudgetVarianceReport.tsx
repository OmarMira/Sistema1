'use client';
import { useQuery } from '@tanstack/react-query';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { AlertTriangle, CheckCircle, ArrowUpRight, ArrowDownRight } from 'lucide-react';
import { useLanguageStore } from '@/store/language-store';

export function BudgetVarianceReport({
  companyId,
  year,
  month,
}: {
  companyId: string;
  year: number;
  month: number;
}) {
  const t = useLanguageStore((s) => s.t);
  const { data, isLoading } = useQuery({
    queryKey: ['budget-variance', companyId, year, month],
    queryFn: () =>
      fetch(`/api/budget/compare?companyId=${companyId}&year=${year}&month=${month}`).then((r) =>
        r.json(),
      ),
    enabled: !!companyId,
  });

  if (isLoading) return <div>{t('budget.loading')}</div>;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('budget.varianceTitle', { period: data?.period ?? '' })}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="space-y-4">
          {data?.data.map((row: { accountCode: string; accountName: string; budget: number; actual: number; variance: number; variancePercent: number; status: string }) => (
            <div
              key={row.accountCode}
              className="flex items-center justify-between p-3 rounded border bg-card hover:bg-muted/50"
            >
              <div className="flex items-center gap-3">
                {row.status === 'CRITICAL' ? (
                  <AlertTriangle className="text-red-500" />
                ) : (
                  <CheckCircle className="text-success-text" />
                )}
                <div>
                  <p className="font-medium text-sm">{row.accountName}</p>
                  <p className="text-xs text-muted-foreground">{row.accountCode}</p>
                </div>
              </div>

              <div className="flex items-center gap-6 text-sm font-mono">
                <div className="text-right">
                  <p className="text-muted-foreground text-xs">{t('budget.budgetLabel')}</p>
                  <p>${row.budget.toFixed(2)}</p>
                </div>
                <div className="text-right">
                  <p className="text-muted-foreground text-xs">{t('budget.actualLabel')}</p>
                  <p>${row.actual.toFixed(2)}</p>
                </div>
                <div className="text-right w-24">
                  <p className="text-muted-foreground text-xs">{t('budget.varianceLabel')}</p>
                  <p
                    className={`flex items-center justify-end gap-1 ${row.variance > 0 ? 'text-red-500' : 'text-success-text'}`}
                  >
                    {row.variance > 0 ? <ArrowUpRight size={14} /> : <ArrowDownRight size={14} />}
                    {Math.abs(row.variancePercent).toFixed(1)}%
                  </p>
                </div>
              </div>
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
