import type { CommentaryStatusMode } from '../api/ask';
import type { MatchTabId } from '../lib/match-ui';
import type { BallEvent, MatchSummary } from '../types/realtime';
import {
  ChatIcon,
  ChevronRightIcon,
  SparklesIcon,
  TargetIcon,
  TrophyIcon,
} from './Icons';
import { Badge, Card } from './ui';

export interface MatchSidebarProps {
  match: MatchSummary;
  latestBall: BallEvent | null;
  commentaryMode: CommentaryStatusMode | null;
  activeTab: MatchTabId;
  onSelectTab: (tab: MatchTabId) => void;
}

/**
 * Lightweight right-hand match centre sidebar (presentational shortcuts only).
 * - Never mounts duplicate Prediction, Leaderboard, Chat, or Ask panels.
 * - Never issues extra HTTP requests, polling, timers, or WebSocket subscriptions.
 * - Displays active batter/bowler names only when `latestBall` matches the current cycle & innings.
 */
export function MatchSidebar({
  match,
  latestBall,
  commentaryMode,
  activeTab,
  onSelectTab,
}: MatchSidebarProps) {
  const inn = match.currentInnings;
  const ballMatchesCurrent =
    latestBall !== null &&
    inn !== null &&
    latestBall.cycleNumber === match.cycleNumber &&
    latestBall.innings === inn.inningsNumber;

  const navItems: ReadonlyArray<{
    tab: MatchTabId;
    title: string;
    subtitle: string;
    accentClass: string;
    iconClass: string;
    badge?: { tone: 'prediction' | 'ai' | 'emerald' | 'sky'; label: string };
    icon: typeof TargetIcon;
  }> = [
    {
      tab: 'predictions',
      title: 'Over Predictions',
      subtitle: 'Pick run buckets (0–5, 6–10, 11+) — Exact 10 / Adjacent 3 / Else 0 pts.',
      accentClass:
        activeTab === 'predictions'
          ? 'border-[var(--color-accent-predict)]/65 bg-[var(--color-accent-predict)]/8'
          : 'border-[var(--color-border-subtle)] hover:border-[var(--color-accent-predict)]/50',
      iconClass: 'bg-[var(--color-accent-predict)]/15 text-[var(--color-accent-predict)]',
      badge: { tone: 'prediction', label: 'Predict' },
      icon: TargetIcon,
    },
    {
      tab: 'ask',
      title: 'Ask the Match',
      subtitle:
        commentaryMode === 'disabled'
          ? 'Snapshot-grounded Q&A with voice support (AI commentary disabled).'
          : 'Snapshot-grounded cricket Q&A with voice input & read-aloud.',
      accentClass:
        activeTab === 'ask'
          ? 'border-[var(--color-accent-ai)]/65 bg-[var(--color-accent-ai)]/8'
          : 'border-[var(--color-border-subtle)] hover:border-[var(--color-accent-ai)]/50',
      iconClass: 'bg-[var(--color-accent-ai)]/15 text-[var(--color-accent-ai)]',
      badge: { tone: 'ai', label: 'AI' },
      icon: SparklesIcon,
    },
    {
      tab: 'leaderboard',
      title: 'Live Leaderboard',
      subtitle: 'View live fan standings across the current cycle and overall.',
      accentClass:
        activeTab === 'leaderboard'
          ? 'border-[var(--color-accent-primary)]/65 bg-[var(--color-accent-primary)]/8'
          : 'border-[var(--color-border-subtle)] hover:border-[var(--color-accent-primary)]/50',
      iconClass: 'bg-[var(--color-accent-primary)]/15 text-[var(--color-accent-primary)]',
      badge: { tone: 'emerald', label: 'Rankings' },
      icon: TrophyIcon,
    },
    {
      tab: 'chat',
      title: 'Fan Zone',
      subtitle: 'Join AI-moderated match chat synced with live deliveries.',
      accentClass:
        activeTab === 'chat'
          ? 'border-[var(--color-status-info)]/65 bg-[var(--color-status-info)]/8'
          : 'border-[var(--color-border-subtle)] hover:border-[var(--color-status-info)]/50',
      iconClass: 'bg-[var(--color-status-info)]/15 text-[var(--color-status-info)]',
      badge: { tone: 'sky', label: 'Community' },
      icon: ChatIcon,
    },
  ];

  return (
    <aside aria-label="Match centre shortcuts" className="min-w-0 space-y-4">
      {ballMatchesCurrent && latestBall && (
        <Card labelledBy="sidebar-crease-heading" className="p-4 sm:p-4">
          <div className="flex items-center justify-between gap-2 border-b border-[var(--color-border-subtle)] pb-2.5">
            <h2 id="sidebar-crease-heading" className="kb-heading-card">
              Latest Delivery Matchup
            </h2>
            <span className="font-mono text-[11px] text-[var(--color-text-secondary)] tabular-nums">
              Over {latestBall.over}.{latestBall.ballInOver}
            </span>
          </div>
          <dl className="mt-3 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[var(--color-text-secondary)]">Striker</dt>
              <dd className="truncate font-semibold text-[var(--color-text-primary)]">
                {latestBall.batter}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[var(--color-text-secondary)]">Non-striker</dt>
              <dd className="truncate font-medium text-[var(--color-text-primary)]">
                {latestBall.nonStriker}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-[var(--color-border-subtle)] pt-2">
              <dt className="text-[var(--color-text-secondary)]">Bowler</dt>
              <dd className="truncate font-semibold text-[var(--color-accent-primary-text)]">
                {latestBall.bowler}
              </dd>
            </div>
          </dl>
        </Card>
      )}

      <Card labelledBy="sidebar-quick-heading" className="p-4 sm:p-4">
        <div className="border-b border-[var(--color-border-subtle)] pb-2.5">
          <h2 id="sidebar-quick-heading" className="kb-heading-card">
            Match Centre
          </h2>
          <p className="mt-0.5 text-[11px] text-[var(--color-text-secondary)]">
            Jump between predictions, AI Q&amp;A, leaderboard, and chat.
          </p>
        </div>

        <div className="mt-3 space-y-2.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isCurrent = activeTab === item.tab;
            return (
              <button
                key={item.tab}
                type="button"
                aria-current={isCurrent ? 'true' : undefined}
                onClick={() => onSelectTab(item.tab)}
                className={`kb-focus flex w-full items-start gap-3 rounded-[var(--radius-control)] border bg-[var(--color-bg-base)]/75 p-3 text-left transition ${item.accentClass}`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--radius-control)] ${item.iconClass}`}
                >
                  <Icon className="h-4 w-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate text-xs font-semibold text-[var(--color-text-primary)]">
                      {item.title}
                    </span>
                    {item.badge && (
                      <Badge tone={item.badge.tone} className="shrink-0">
                        {item.badge.label}
                      </Badge>
                    )}
                  </div>
                  <p className="mt-1 text-[11px] leading-snug text-[var(--color-text-secondary)]">
                    {item.subtitle}
                  </p>
                  <span className="mt-1.5 inline-flex items-center gap-0.5 text-[11px] font-semibold text-[var(--color-accent-primary-text)]">
                    <span>{isCurrent ? 'Viewing' : 'Open tab'}</span>
                    <ChevronRightIcon className="h-3 w-3" />
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </Card>
    </aside>
  );
}
