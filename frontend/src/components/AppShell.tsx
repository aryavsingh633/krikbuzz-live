import { useEffect, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { getActiveNavKey, type PrimaryNavKey } from '../lib/match-ui';
import { BrandLogo } from './BrandLogo';
import {
  BroadcastIcon,
  CloseIcon,
  HomeIcon,
  LogOutIcon,
  MenuIcon,
  ShieldIcon,
  TrophyIcon,
  UserIcon,
} from './Icons';
import { InstallAppButton } from './InstallAppButton';
import { UserAccountMenu } from './UserAccountMenu';

export interface AppShellProps {
  children: ReactNode;
  /** Optional header status badge (e.g., Live/Reconnecting WS indicator passed from LiveMatchPage). */
  headerExtra?: ReactNode;
  /** Container width preset: narrow for auth/forms, default for dashboard/match centre. */
  maxWidth?: 'md' | 'xl' | '7xl';
}

function desktopNavClass(isActive: boolean): string {
  return isActive
    ? 'kb-focus inline-flex min-h-9 items-center gap-1.5 rounded-[var(--radius-control)] bg-[#00795C] px-3 py-1.5 text-[13px] font-bold text-white shadow-inner'
    : 'kb-focus inline-flex min-h-9 items-center gap-1.5 rounded-[var(--radius-control)] px-3 py-1.5 text-[13px] font-semibold text-white/95 hover:bg-white/15 hover:text-white';
}

function drawerNavClass(isActive: boolean): string {
  return isActive
    ? 'kb-focus inline-flex min-h-10 items-center gap-2 rounded-[var(--radius-control)] bg-[#E6F4F1] px-3 py-2 text-sm font-bold text-[#006B52]'
    : 'kb-focus inline-flex min-h-10 items-center gap-2 rounded-[var(--radius-control)] px-3 py-2 text-sm font-semibold text-[#222222] hover:bg-[#F5F5F5]';
}

function bottomNavClass(isActive: boolean): string {
  return isActive
    ? 'kb-focus flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-control)] border-t-2 border-[#009270] bg-[#F2F9F7] px-1 py-1 text-[11px] font-bold text-[#006B52]'
    : 'kb-focus flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-[var(--radius-control)] border-t-2 border-transparent px-1 py-1 text-[11px] font-medium text-[#555555] hover:text-[#222222]';
}

/**
 * Cricbuzz-inspired green navigation bar + light-grey portal shell:
 * - Solid #009270 top bar with white Krikbuzz Live branding & links.
 * - Clean #E3E6E3 page canvas with white panels.
 * - Responsive mobile drawer (with smooth CSS entrance) and fixed white bottom nav.
 * - Preserves singleton PWA Install App button and strict server-backed Admin visibility.
 */
export function AppShell({ children, headerExtra, maxWidth = '7xl' }: AppShellProps) {
  const { user, isAuthenticated, logout } = useAuth();
  const location = useLocation();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const isAdmin = isAuthenticated && user?.role === 'ADMIN';
  const activeKey: PrimaryNavKey | null = getActiveNavKey(location.pathname, location.search);

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileMenuOpen]);

  const widthClass =
    maxWidth === 'md' ? 'max-w-md' : maxWidth === 'xl' ? 'max-w-5xl' : 'max-w-7xl';

  return (
    <div className="flex min-h-screen flex-col bg-[var(--color-bg-base)] text-[var(--color-text-primary)]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-[var(--radius-control)] focus:bg-[#222222] focus:px-3 focus:py-2 focus:text-sm focus:font-bold focus:text-white"
      >
        Skip to main content
      </a>

      <header className="sticky top-0 z-30 bg-[#009270] text-white shadow-sm">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-2 px-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-4 lg:gap-6">
            <Link
              to="/"
              aria-label="Krikbuzz Live home"
              className="kb-focus shrink-0 rounded-[var(--radius-control)] py-1 focus-visible:outline-white"
            >
              <span className="hidden sm:inline-flex">
                <BrandLogo variant="header" />
              </span>
              <span className="inline-flex sm:hidden">
                <BrandLogo compact variant="header" />
              </span>
            </Link>

            <nav aria-label="Primary" className="hidden items-center gap-1 md:flex">
              <Link
                to="/"
                aria-current={activeKey === 'home' ? 'page' : undefined}
                className={desktopNavClass(activeKey === 'home')}
              >
                <HomeIcon className="h-4 w-4" />
                <span>Home</span>
              </Link>
              <Link
                to="/matches/demo"
                aria-current={activeKey === 'matches' ? 'page' : undefined}
                className={desktopNavClass(activeKey === 'matches')}
              >
                <BroadcastIcon className="h-4 w-4" />
                <span>Live Matches</span>
              </Link>
              <Link
                to="/matches/demo?tab=leaderboard"
                aria-current={activeKey === 'leaderboard' ? 'page' : undefined}
                className={desktopNavClass(activeKey === 'leaderboard')}
              >
                <TrophyIcon className="h-4 w-4" />
                <span>Leaderboard</span>
              </Link>
              {isAdmin && (
                <Link
                  to="/admin"
                  aria-current={activeKey === 'admin' ? 'page' : undefined}
                  className={desktopNavClass(activeKey === 'admin')}
                >
                  <ShieldIcon className="h-4 w-4" />
                  <span>Admin</span>
                </Link>
              )}
            </nav>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {headerExtra && <div className="hidden sm:block">{headerExtra}</div>}
            <div className="hidden md:block">
              <InstallAppButton onGreenHeader />
            </div>

            <div className="hidden items-center gap-2 md:flex">
              {isAuthenticated && user ? (
                <UserAccountMenu user={user} onLogout={logout} onGreenHeader />
              ) : (
                <>
                  <Link
                    to="/login"
                    className="kb-focus inline-flex min-h-8 items-center rounded-[var(--radius-control)] border border-white/40 bg-transparent px-3 py-1 text-xs font-bold text-white hover:bg-white/15"
                  >
                    Sign in
                  </Link>
                  <Link
                    to="/signup"
                    className="kb-focus inline-flex min-h-8 items-center rounded-[var(--radius-control)] bg-white px-3 py-1 text-xs font-bold text-[#006B52] hover:bg-[#F2F9F7]"
                  >
                    Sign up
                  </Link>
                </>
              )}
            </div>

            {!isAuthenticated && (
              <Link
                to="/login"
                className="kb-focus inline-flex min-h-8 items-center rounded-[var(--radius-control)] bg-white px-2.5 py-1 text-xs font-bold text-[#006B52] hover:bg-[#F2F9F7] md:hidden"
              >
                Sign in
              </Link>
            )}

            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-expanded={mobileMenuOpen}
              aria-controls="mobile-menu-drawer"
              aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
              className="kb-focus inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-white/35 bg-white/10 text-white hover:bg-white/20 md:hidden"
            >
              {mobileMenuOpen ? <CloseIcon /> : <MenuIcon />}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <div
            id="mobile-menu-drawer"
            role="region"
            aria-label="More options"
            className="kb-anim-drawer border-t border-[#DDDDDD] bg-white px-4 py-3 text-[#222222] shadow-md md:hidden"
          >
            <div className="flex flex-col gap-1.5">
              {headerExtra && <div className="mb-1 sm:hidden">{headerExtra}</div>}

              <Link
                to="/"
                aria-current={activeKey === 'home' ? 'page' : undefined}
                className={drawerNavClass(activeKey === 'home')}
              >
                <HomeIcon className="h-4 w-4 text-[#009270]" />
                <span>Home</span>
              </Link>
              <Link
                to="/matches/demo"
                aria-current={activeKey === 'matches' ? 'page' : undefined}
                className={drawerNavClass(activeKey === 'matches')}
              >
                <BroadcastIcon className="h-4 w-4 text-[#D32F2F]" />
                <span>Live Matches</span>
              </Link>
              <Link
                to="/matches/demo?tab=leaderboard"
                aria-current={activeKey === 'leaderboard' ? 'page' : undefined}
                className={drawerNavClass(activeKey === 'leaderboard')}
              >
                <TrophyIcon className="h-4 w-4 text-[#D97706]" />
                <span>Leaderboard</span>
              </Link>

              {isAdmin && (
                <Link
                  to="/admin"
                  aria-current={activeKey === 'admin' ? 'page' : undefined}
                  className={drawerNavClass(activeKey === 'admin')}
                >
                  <ShieldIcon className="h-4 w-4 text-[#009270]" />
                  <span>Admin Console</span>
                </Link>
              )}

              <div className="my-1 border-t border-[#EAEAEA]" />

              <InstallAppButton compact />

              {isAuthenticated && user ? (
                <>
                  <div className="my-1 border-t border-[#EAEAEA]" />
                  <div className="px-3 py-1">
                    <p className="truncate text-xs font-bold text-[#222222]">
                      {user.name}
                    </p>
                    <p className="truncate text-[11px] text-[#666666]">
                      {user.role}
                    </p>
                  </div>
                  <Link
                    to="/profile"
                    aria-current={activeKey === 'profile' ? 'page' : undefined}
                    className={drawerNavClass(activeKey === 'profile')}
                  >
                    <UserIcon className="h-4 w-4" />
                    <span>Profile</span>
                  </Link>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      logout();
                    }}
                    className="kb-focus mt-1 inline-flex min-h-11 items-center gap-2 rounded-[var(--radius-control)] border border-[#D32F2F]/35 bg-[#FDECEC] px-3 py-2 text-left text-sm font-bold text-[#B71C1C] hover:bg-[#FEE2E2]"
                  >
                    <LogOutIcon className="h-4 w-4" />
                    <span>Sign out</span>
                  </button>
                </>
              ) : (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <Link
                    to="/login"
                    className="kb-focus inline-flex min-h-10 items-center justify-center rounded-[var(--radius-control)] border border-[#CCCCCC] bg-[#F5F5F5] px-3 py-2 text-sm font-bold text-[#222222]"
                  >
                    Sign in
                  </Link>
                  <Link
                    to="/signup"
                    className="kb-focus inline-flex min-h-10 items-center justify-center rounded-[var(--radius-control)] bg-[#009270] px-3 py-2 text-sm font-bold text-white"
                  >
                    Sign up
                  </Link>
                </div>
              )}
            </div>
          </div>
        )}
      </header>

      <main
        id="main-content"
        tabIndex={-1}
        className={`mx-auto w-full flex-1 px-3 pt-4 pb-24 focus:outline-none sm:px-5 sm:pt-5 md:pb-6 ${widthClass}`}
      >
        {children}
      </main>

      <footer className="border-t border-[#CCCCCC] bg-white pb-[calc(4.25rem+env(safe-area-inset-bottom))] md:pb-0">
        <div className="mx-auto max-w-7xl px-4 py-6 sm:px-5">
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-2">
              <BrandLogo compact variant="light" />
              <p className="text-xs leading-relaxed text-[#666666]">
                Mobile-first real-time cricket match centre with live ball-by-ball updates,
                authoritative scorecards, fan predictions, and grounded AI insights.
              </p>
            </div>

            <div>
              <h2 className="text-xs font-bold uppercase tracking-wide text-[#222222]">
                Match Centre
              </h2>
              <ul className="mt-2 space-y-1.5 text-xs">
                <li>
                  <Link to="/" className="text-[#1866DB] hover:underline">Home</Link>
                </li>
                <li>
                  <Link to="/matches/demo" className="text-[#1866DB] hover:underline">Live Match</Link>
                </li>
                <li>
                  <Link to="/matches/demo?tab=scorecard" className="text-[#1866DB] hover:underline">Scorecard</Link>
                </li>
                <li>
                  <Link to="/matches/demo?tab=commentary" className="text-[#1866DB] hover:underline">Commentary</Link>
                </li>
              </ul>
            </div>

            <div>
              <h2 className="text-xs font-bold uppercase tracking-wide text-[#222222]">
                Features
              </h2>
              <ul className="mt-2 space-y-1.5 text-xs">
                <li>
                  <Link to="/matches/demo?tab=stats" className="text-[#1866DB] hover:underline">Match Analytics</Link>
                </li>
                <li>
                  <Link to="/matches/demo?tab=predictions" className="text-[#1866DB] hover:underline">Predictions</Link>
                </li>
                <li>
                  <Link to="/matches/demo?tab=leaderboard" className="text-[#1866DB] hover:underline">Leaderboard</Link>
                </li>
                <li>
                  <Link to="/matches/demo?tab=ask" className="text-[#1866DB] hover:underline">Ask the Match AI</Link>
                </li>
                <li>
                  <Link to="/matches/demo?tab=chat" className="text-[#1866DB] hover:underline">Fan Zone Chat</Link>
                </li>
              </ul>
            </div>

            <div>
              <h2 className="text-xs font-bold uppercase tracking-wide text-[#222222]">
                Account & Disclosure
              </h2>
              <ul className="mt-2 space-y-1.5 text-xs">
                {isAuthenticated ? (
                  <li>
                    <Link to="/profile" className="text-[#1866DB] hover:underline">Your Profile</Link>
                  </li>
                ) : (
                  <>
                    <li>
                      <Link to="/login" className="text-[#1866DB] hover:underline">Sign in</Link>
                    </li>
                    <li>
                      <Link to="/signup" className="text-[#1866DB] hover:underline">Create account</Link>
                    </li>
                  </>
                )}
              </ul>
              <p className="mt-3 rounded-[var(--radius-control)] border border-[#EAEAEA] bg-[#F5F5F5] p-2 text-[11px] leading-relaxed text-[#555555]">
                Demo match data (India vs Australia, T20) is continuously simulated and is not real
                international cricket scoring. Prediction points are virtual only.
              </p>
            </div>
          </div>

          <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[#EAEAEA] pt-3 text-[11px] text-[#666666]">
            <p>© Krikbuzz Live · Real-time cricket match centre</p>
            <p>Offline-ready PWA · Public read-only scorecards cached locally</p>
          </div>
        </div>
      </footer>

      <nav
        aria-label="Mobile navigation"
        className="fixed inset-x-0 bottom-0 z-30 border-t border-[#DDDDDD] bg-white pb-[env(safe-area-inset-bottom)] shadow-[0_-1px_4px_rgba(0,0,0,0.06)] md:hidden"
      >
        <div className="mx-auto flex max-w-lg items-stretch gap-0.5 px-1">
          <Link
            to="/"
            aria-current={activeKey === 'home' ? 'page' : undefined}
            className={bottomNavClass(activeKey === 'home')}
          >
            <HomeIcon className="h-5 w-5" />
            <span>Home</span>
          </Link>
          <Link
            to="/matches/demo"
            aria-current={activeKey === 'matches' ? 'page' : undefined}
            className={bottomNavClass(activeKey === 'matches')}
          >
            <BroadcastIcon className="h-5 w-5" />
            <span>Matches</span>
          </Link>
          <Link
            to="/matches/demo?tab=leaderboard"
            aria-current={activeKey === 'leaderboard' ? 'page' : undefined}
            className={bottomNavClass(activeKey === 'leaderboard')}
          >
            <TrophyIcon className="h-5 w-5" />
            <span>Leaders</span>
          </Link>
          <Link
            to={isAuthenticated ? '/profile' : '/login'}
            aria-current={activeKey === 'profile' ? 'page' : undefined}
            className={bottomNavClass(activeKey === 'profile')}
          >
            <UserIcon className="h-5 w-5" />
            <span>{isAuthenticated ? 'Profile' : 'Sign in'}</span>
          </Link>
        </div>
      </nav>
    </div>
  );
}
