'use client';

import React from 'react';
import { RefreshCw, Database } from 'lucide-react';
import { Button } from '@/components/ui/button';

interface LoadingStateProps {
  mounted: boolean;
  loadingText: string;
}

export function LoadingState({ mounted, loadingText }: LoadingStateProps) {
  // S11 — a spinner alone is silent for assistive tech: the wrapper is a live
  // status region so the loading text is announced when it appears.
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className="flex flex-col items-center justify-center min-h-[450px]"
    >
      <RefreshCw aria-hidden="true" className="w-10 h-10 animate-spin text-primary-text mb-4" />
      {mounted && (
        <span className="text-sm font-bold text-muted-foreground uppercase tracking-widest animate-pulse">
          {loadingText}
        </span>
      )}
    </div>
  );
}

interface EmptyStateProps {
  title: string;
  description: string;
  buttonLabel: string;
  onGoImport: () => void;
}

export function EmptyState({ title, description, buttonLabel, onGoImport }: EmptyStateProps) {
  return (
    <div className="flex flex-col items-center justify-center min-h-[500px] space-y-6 text-center px-4">
      <div className="p-6 rounded-3xl bg-muted border border-border">
        <Database aria-hidden="true" className="w-16 h-16 text-muted-foreground mx-auto" />
      </div>
      <div className="space-y-2">
        <h2 className="text-xl font-bold text-foreground">{title}</h2>
        <p className="text-sm text-muted-foreground max-w-md">{description}</p>
      </div>
      <Button
        onClick={onGoImport}
        className="bg-primary hover:bg-primary/90 text-white rounded-xl px-6 py-2.5 font-bold"
      >
        {buttonLabel}
      </Button>
    </div>
  );
}
