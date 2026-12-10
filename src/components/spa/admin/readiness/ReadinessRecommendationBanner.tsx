'use client';

import { cn } from '@/lib/utils';

interface ReadinessRecommendationBannerProps {
  status: 'READY' | 'NOT_READY' | 'INSUFFICIENT_DATA';
  t: (key: string) => string;
}

const STATUS_STYLES: Record<string, string> = {
  READY: 'border-success/40 bg-success/15 text-success-text',
  NOT_READY: 'border-warning/40 bg-warning/15 text-warning',
  INSUFFICIENT_DATA: 'border-border bg-muted text-foreground',
};

function getRecommendationKey(status: string): string {
  switch (status) {
    case 'READY': return 'admin.readiness.recommendation.ready';
    case 'NOT_READY': return 'admin.readiness.recommendation.notReady';
    case 'INSUFFICIENT_DATA': return 'admin.readiness.recommendation.insufficientData';
    default: return '';
  }
}

export default function ReadinessRecommendationBanner({ status, t }: ReadinessRecommendationBannerProps) {
  return (
    <div
      className={cn(
        'rounded-2xl border p-4 text-sm font-medium',
        STATUS_STYLES[status] || STATUS_STYLES.INSUFFICIENT_DATA,
      )}
    >
      {t(getRecommendationKey(status))}
    </div>
  );
}
