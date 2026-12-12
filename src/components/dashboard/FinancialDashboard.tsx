'use client';
import { useEffect, useState, useCallback } from 'react';
import { Card, CardHeader, CardTitle, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Download, AlertTriangle, CheckCircle, TrendingUp, Wallet } from 'lucide-react';
import { exportToCSV, exportToPDF } from '@/lib/dashboard/export-utils';
import type { DashboardAlert, DashboardTrendPoint } from '@/lib/types/shared';

interface FinancialKPI {
  assets: number;
  liabilities: number;
  equity: number;
  revenue: number;
  expenses: number;
  accountingEquationCheck: string;
}

interface FinancialAlerts {
  pendingReconciliation: number;
  unlockedPastPeriods: number;
  draftsInLockedPeriods: number;
  status: string;
}

interface FinancialData {
  kpi: FinancialKPI;
  alerts: FinancialAlerts;
  monthlyTrend: DashboardTrendPoint[];
}

export function FinancialDashboard({ companyId }: { companyId: string }) {
  const [data, setData] = useState<FinancialData | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchData = useCallback(async () => {
    setLoading(true);
    const res = await fetch(`/api/dashboard/financial?companyId=${companyId}`);
    if (res.ok) setData(await res.json());
    setLoading(false);
  }, [companyId]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // S11 — the loading and failure states are the two places where the dashboard
  // would otherwise change silently for a screen reader.
  if (loading)
    return (
      <div role="status" aria-live="polite" aria-busy="true" className="p-6">
        Cargando panel financiero...
      </div>
    );
  if (!data)
    return (
      <div role="alert" className="p-6 text-red-500">
        Error cargando datos
      </div>
    );

  const { kpi, alerts, monthlyTrend } = data;

  return (
    <div className="space-y-6 p-6">
      <div className="flex justify-between items-center">
        <h2 className="text-2xl font-bold">Panel Financiero Ejecutivo</h2>
        <div className="flex gap-2">
          <Button
            variant="outline"
            aria-label="Exportar indicadores y tendencia a CSV"
            onClick={() => exportToCSV(kpi, monthlyTrend, companyId)}
          >
            <Download aria-hidden="true" className="w-4 h-4 mr-2" /> CSV
          </Button>
          <Button
            variant="outline"
            aria-label="Exportar indicadores y tendencia a PDF"
            onClick={() => exportToPDF(kpi, alerts as unknown as DashboardAlert[], monthlyTrend, companyId)}
          >
            <Download aria-hidden="true" className="w-4 h-4 mr-2" /> PDF
          </Button>
        </div>
      </div>

      {/* KPIs */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Wallet aria-hidden="true" className="w-5 h-5" /> Activos
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-bold">${kpi.assets.toFixed(2)}</CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <TrendingUp aria-hidden="true" className="w-5 h-5" /> Patrimonio
            </CardTitle>
          </CardHeader>
          <CardContent className="text-2xl font-bold">${kpi.equity.toFixed(2)}</CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <AlertTriangle
                aria-hidden="true"
                className={`w-5 h-5 ${kpi.accountingEquationCheck === 'PASS' ? 'text-success-text' : 'text-red-500'}`}
              />{' '}
              Ecuación Contable
            </CardTitle>
          </CardHeader>
          <CardContent>
            <Badge variant={kpi.accountingEquationCheck === 'PASS' ? 'default' : 'destructive'}>
              {kpi.accountingEquationCheck}
            </Badge>
          </CardContent>
        </Card>
      </div>

      {/* Alertas */}
      <Card role="region" aria-label="Estado de integridad contable">
        <CardHeader>
          <CardTitle>Estado de Integridad</CardTitle>
        </CardHeader>
        <CardContent className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <div
            className={`p-3 rounded ${alerts.pendingReconciliation > 0 ? 'bg-warning/10' : 'bg-success/10'}`}
          >
            <p className="text-sm text-muted-foreground">Conciliaciones Pendientes</p>
            <p className="text-xl font-bold">{alerts.pendingReconciliation}</p>
          </div>
          <div
            className={`p-3 rounded ${alerts.unlockedPastPeriods > 0 ? 'bg-red-50' : 'bg-success/10'}`}
          >
            <p className="text-sm text-muted-foreground">Períodos Pasados Abiertos</p>
            <p className="text-xl font-bold">{alerts.unlockedPastPeriods}</p>
          </div>
          <div
            className={`p-3 rounded ${alerts.draftsInLockedPeriods > 0 ? 'bg-red-50' : 'bg-success/10'}`}
          >
            <p className="text-sm text-muted-foreground">Borradores en Período Cerrado</p>
            <p className="text-xl font-bold">{alerts.draftsInLockedPeriods}</p>
          </div>
          <div
            className={`p-3 rounded ${alerts.status === 'HEALTHY' ? 'bg-success/10' : 'bg-warning/10'}`}
          >
            <p className="text-sm text-muted-foreground">Estado General</p>
            <p className="text-xl font-bold flex items-center gap-2">
              {alerts.status === 'HEALTHY' ? (
                <CheckCircle aria-hidden="true" className="w-5 h-5 text-success-text" />
              ) : (
                <AlertTriangle aria-hidden="true" className="w-5 h-5 text-warning" />
              )}
              {alerts.status}
            </p>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
