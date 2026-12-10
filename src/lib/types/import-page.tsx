import React from 'react';
import { FileSpreadsheet, FileText, File } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import type { PolicyObservationResponse } from '@/lib/operational-policy/types';

/* ─── Types ──────────────────────────────────────────────────────────── */

export interface BankAccountOption {
  id: string;
  accountName: string;
  bankName: string;
  accountNo: string | null;
}

export interface ImportStatement {
  id: string;
  bankAccountId: string;
  bankAccount: { id: string; accountName: string; bankName: string };
  startDate: string;
  endDate: string;
  openingBalance: number;
  closingBalance: number;
  format: string;
  fileName: string | null;
  createdAt: string;
  transactionCount: number;
  autoCategorizedCount: number;
  autoCategorizedPercent: number;
}

export interface ImportResult {
  statementId: string;
  transactionCount: number;
  autoCategorizedCount: number;
  duplicatesSkipped: number;
  newAccountCreated: boolean;
  bankAccountName: string;
  skippedNote?: string;
  suspiciousInstruction?: boolean;
  policyObservation?: PolicyObservationResponse;
}

export interface ValidationResult {
  requiresApproval: boolean;
  suspiciousInstruction?: boolean;
  fileName: string;
  extractedHolder: string;
  score: number;
}

export interface GlAccountData {
  id: string;
  code: string;
  name: string;
  accountType: string;
  parentId?: string | null;
}

/* ─── Constants ──────────────────────────────────────────────────────── */

export const ACCEPTED_TYPES = ['.csv', '.tsv', '.txt', '.ofx', '.qfx', '.pdf'];
export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB

export const CURRENCIES = [
  { value: 'USD', label: 'USD ($)' },
  { value: 'EUR', label: 'EUR (€)' },
  { value: 'GBP', label: 'GBP (£)' },
  { value: 'MXN', label: 'MXN ($)' },
  { value: 'CAD', label: 'CAD ($)' },
];

export const FORMAT_BADGES: { label: string; className: string }[] = [
  {
    label: 'CSV',
    className: 'bg-success/15 text-success-text',
  },
  {
    label: 'OFX',
    className: 'bg-primary/15 text-primary-text',
  },
  {
    label: 'QFX',
    className: 'bg-info/15 text-info',
  },
  {
    label: 'PDF',
    className: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300',
  },
];

/* ─── Helpers ────────────────────────────────────────────────────────── */

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function getFileIcon(fileName: string) {
  const ext = fileName.split('.').pop()?.toLowerCase();
  switch (ext) {
    case 'csv':
    case 'tsv':
      return <FileSpreadsheet className="size-8 text-success-text" />;
    case 'ofx':
    case 'qfx':
      return <FileText className="size-8 text-primary-text" />;
    case 'pdf':
      return <File className="size-8 text-red-500" />;
    default:
      return <File className="size-8 text-muted-foreground" />;
  }
}

export function getFormatBadge(format: string) {
  const config: Record<string, { className: string; label: string }> = {
    csv: {
      className: 'bg-success/15 text-success-text',
      label: 'CSV',
    },
    ofx: {
      className: 'bg-primary/15 text-primary-text',
      label: 'OFX',
    },
    qfx: {
      className: 'bg-info/15 text-info',
      label: 'QFX',
    },
    pdf: {
      className: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300',
      label: 'PDF',
    },
  };
  const c = config[format] || config.csv;
  return (
    <Badge variant="outline" className={cn('text-[10px] font-semibold uppercase', c!.className)}>
      {c!.label}
    </Badge>
  );
}

export function formatDateShort(iso: string): string {
  return new Date(iso).toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
  });
}
