'use client';

import { useRouter, usePathname } from 'next/navigation';
import { Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { navItems, settingsItem } from '@/lib/constants/app-navigation';
import { useAuthStore, type ViewName } from '@/store/auth-store';
import { useLanguageStore } from '@/store/language-store';
import { useNavEntitlements } from '@/hooks/use-nav-entitlements';
import { resolveNavRenderDecision } from '@/lib/nav-entitlements';

export function DesktopNavItems({ collapsed }: { collapsed: boolean }) {
  const t = useLanguageStore((s) => s.t);
  const router = useRouter();
  const pathname = usePathname();
  const currentView = useAuthStore((s) => s.currentView);
  const setCurrentView = useAuthStore((s) => s.setCurrentView);
  const activeCompany = useAuthStore((s) => s.activeCompany);
  const { rows, isLoading, error } = useNavEntitlements(activeCompany?.id);

  const setAiAssistantOpen = useAuthStore((s) => s.setAiAssistantOpen);
  const allItems = [...navItems, settingsItem];

  function handleNav(view: ViewName) {
    if (view === 'accounts') {
      router.push('/accounts');
    } else {
      setCurrentView(view);
      if (pathname !== '/') {
        router.push('/');
      }
    }
  }

  return (
    <TooltipProvider delayDuration={400}>
      {allItems.map((item) => {
        const decision = resolveNavRenderDecision(item.view, rows, { isLoading, error });
        if (decision === 'HIDE') return null;
        const itemDisabled = decision === 'RENDER_DISABLED';
        const isActive =
          item.view === 'accounts'
            ? pathname === '/accounts'
            : pathname === '/' && currentView === item.view;
        return (
          <Tooltip key={item.view}>
            <TooltipTrigger asChild>
              <button
                onClick={itemDisabled ? undefined : () => handleNav(item.view)}
                disabled={itemDisabled}
                aria-disabled={itemDisabled}
                aria-current={isActive ? 'page' : undefined}
                aria-label={collapsed ? t(item.labelKey) : undefined}
                className={cn(
                  'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors',
                  collapsed ? 'justify-center' : 'w-full',
                  isActive
                    ? 'bg-primary/10 text-primary'
                    : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
                )}
              >
                <item.icon aria-hidden="true" className="size-4 shrink-0" />
                {!collapsed && t(item.labelKey)}
              </button>
            </TooltipTrigger>
            <TooltipContent side="right" className="pointer-events-none">
              <p>{t(item.tooltipKey)}</p>
            </TooltipContent>
          </Tooltip>
        );
      })}
      {/* AI Assistant Button */}
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            onClick={() => setAiAssistantOpen(true)}
            aria-label={collapsed ? t('aiAssistant.title') : undefined}
            className={cn(
              'flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground hover:bg-purple-500/10 hover:text-purple-500 transition-colors',
              collapsed ? 'justify-center' : 'w-full',
            )}
          >
            <Sparkles aria-hidden="true" className="size-4 shrink-0" />
            {!collapsed && t('aiAssistant.title')}
          </button>
        </TooltipTrigger>
        <TooltipContent side="right" className="pointer-events-none">
          <p>{t('sidebar.aiAssistantTooltip')}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
