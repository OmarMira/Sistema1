'use client';

import { TrendingUp, TrendingDown, ArrowUpDown, Receipt } from 'lucide-react';
import { motion } from 'framer-motion';
import { Card, CardContent } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { formatCurrency } from '@/lib/format';
import { useLanguageStore } from '@/store/language-store';
import { itemVariants, type MovementSummaryResponse } from '@/lib/types/movement-summary';

interface MovementSummaryCardsProps {
  data: MovementSummaryResponse | null;
  loading: boolean;
}

export function MovementSummaryCards({ data, loading }: MovementSummaryCardsProps) {
  const t = useLanguageStore((s) => s.t);

  return (
    <motion.div
      variants={itemVariants}
      className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4"
    >
      {/* Total Debits */}
      <Card className="border-success/40">
        <CardContent className="pt-4 pb-4">
          <div className="flex items-center gap-2 mb-1">
            <div className="flex size-8 items-center justify-center rounded-lg bg-success/15">
              <TrendingUp className="size-4 text-success-text" />
            </div>
            <p className="text-xs text-muted-foreground">{t('movementSummary.totalDebits')}</p>
          </div>
          {loading ? (
            <Skeleton className="h-8 w-32 mt-1" />
          ) : (
            <p className="text-2xl font-bold text-success-text">
              {formatCurrency(data?.summary.totalDebits ?? 0)}
            </p>
          )}
        </CardContent>
      </Card>

      {/* Total Credits */}
      <Card className="border-warning/40">
        <CardContent className="pt-4 pb-4">
          <div className="flex items-center gap-2 mb-1">
            <div className="flex size-8 items-center justify-center rounded-lg bg-warning/15">
              <TrendingDown className="size-4 text-warning" />
            </div>
            <p className="text-xs text-muted-foreground">{t('movementSummary.totalCredits')}</p>
          </div>
          {loading ? (
            <Skeleton className="h-8 w-32 mt-1" />
          ) : (
            <p className="text-2xl font-bold text-warning">
              {formatCurrency(data?.summary.totalCredits ?? 0)}
            </p>
          )}
        </CardContent>
      </Card>

      {/* Net Movement */}
      <Card className="border-primary/40">
        <CardContent className="pt-4 pb-4">
          <div className="flex items-center gap-2 mb-1">
            <div className="flex size-8 items-center justify-center rounded-lg bg-primary/15">
              <ArrowUpDown className="size-4 text-primary-text" />
            </div>
            <p className="text-xs text-muted-foreground">{t('movementSummary.netMovement')}</p>
          </div>
          {loading ? (
            <Skeleton className="h-8 w-32 mt-1" />
          ) : (
            <p
              className={`text-2xl font-bold ${
                (data?.summary.netMovement ?? 0) >= 0
                  ? 'text-primary-text'
                  : 'text-rose-600 dark:text-rose-400'
              }`}
            >
              {formatCurrency(data?.summary.netMovement ?? 0)}
            </p>
          )}
        </CardContent>
      </Card>

      {/* Total Transactions */}
      <Card>
        <CardContent className="pt-4 pb-4">
          <div className="flex items-center gap-2 mb-1">
            <div className="flex size-8 items-center justify-center rounded-lg bg-muted">
              <Receipt className="size-4 text-muted-foreground" />
            </div>
            <p className="text-xs text-muted-foreground">
              {t('movementSummary.totalTransactions')}
            </p>
          </div>
          {loading ? (
            <Skeleton className="h-8 w-32 mt-1" />
          ) : (
            <p className="text-2xl font-bold">{data?.summary.transactionCount ?? 0}</p>
          )}
        </CardContent>
      </Card>
    </motion.div>
  );
}
