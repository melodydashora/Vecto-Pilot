// client/src/components/co-pilot/BottomTabNavigation.tsx
// Bottom navigation tabs for Co-Pilot pages using React Router

import React from 'react';
import { NavLink } from 'react-router-dom';
import { Compass, Sparkles, Wine, MessageSquare, QrCode } from 'lucide-react';

const tabs = [
  { id: 'strategy', label: 'Strategy', icon: Compass },
  { id: 'coach', label: 'Coach', icon: Sparkles },
  { id: 'bars', label: 'Lounges & Bars', icon: Wine },
  { id: 'briefing', label: 'Briefing', icon: MessageSquare },
  { id: 'concierge', label: 'Concierge', icon: QrCode },
] as const;

export function BottomTabNavigation() {
  return (
    <nav aria-label="Main navigation" data-testid="bottom-tabs"
      className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-card shadow-[0_-4px_20px_rgba(15,23,42,0.04)]"
      style={{ height: 'var(--copilot-tabs-height)', paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
      <div className="mx-auto grid h-full max-w-4xl grid-cols-5 items-stretch">
        {tabs.map(({ id, label, icon: Icon }) => (
          <NavLink key={id} to={`/co-pilot/${id}`} end aria-label={label} data-testid={`tab-${id}`}
            className={({ isActive }) => `flex min-w-0 flex-col items-center gap-1 border-t-2 pt-2 text-center text-[11px] font-medium leading-[14px] transition-colors focus-visible:outline-offset-[-3px] sm:justify-center sm:pt-0 sm:text-xs ${isActive
              ? 'border-blue-600 bg-blue-50 font-semibold text-blue-800 dark:border-blue-400 dark:bg-blue-950/50 dark:text-blue-200'
              : 'border-transparent text-slate-600 hover:bg-muted dark:text-slate-300'}`}>
            <Icon className="size-[22px] shrink-0" aria-hidden="true" />
            <span className="text-balance">{label}</span>
          </NavLink>
        ))}
      </div>
    </nav>
  );
}

export default BottomTabNavigation;
