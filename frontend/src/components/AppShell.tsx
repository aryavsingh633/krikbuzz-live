import { useEffect, useState, type ReactNode } from 'react';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { CloseIcon, CricketBallIcon, MenuIcon, ShieldIcon, UserIcon } from './Icons';
import { InstallAppButton } from './InstallAppButton';

export interface AppShellProps {
  children: ReactNode;
  /** Optional header status badge (e.g., Live/Reconnecting WS indicator on match page). */
  headerExtra?: ReactNode;
  /** Container width preset: narrow for auth/forms, default for match centre. */
  maxWidth?: 'md' | 'xl' | '7xl';
}

function navLinkClass(isActive: boolean): string {
  return isActive
    ? 'kb-focus rounded-lg bg-emerald-500/15 px-3 py-2 text-sm font-semibold text-emerald-300'
    : 'kb-focus rounded-lg px-3 py-2 text-sm font-medium text-slate-300 transition hover:bg-pitch-800/80 hover:text-white';
}

/**
 * Shared responsive application shell for Krikbuzz Live:
 * - Consistent dark stadium header with Krikbuzz Live branding & accessible navigation.
 * - Admin navigation link is shown only when the signed-in session has role ADMIN
 *   (actual authorization is always enforced server-side by Express RBAC middleware).
 * - Keyboard-accessible mobile menu that closes on route change or Escape.
 */
export function AppShell({ children, headerExtra, maxWidth = '7xl' }: AppShellProps) {
  const { user, isAuthenticated, logout } = useAuth();
  const location = useLocation();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  const isAdmin = isAuthenticated && user?.role === 'ADMIN';

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname]);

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
    <div className="flex min-h-screen flex-col bg-pitch-950 text-slate-100">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:rounded-lg focus:bg-emerald-500 focus:px-3 focus:py-2 focus:text-sm focus:font-semibold focus:text-slate-950"
      >
        Skip to main content
      </a>

      <header className="sticky top-0 z-30 border-b border-pitch-800/90 bg-pitch-950/95 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-7xl items-center justify-between gap-3 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-4">
            <Link
              to="/"
              className="kb-focus flex shrink-0 items-center gap-2 rounded-lg py-1 text-white"
            >
              <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/15 text-emerald-400">
                <CricketBallIcon className="h-5 w-5" />
              </span>
              <span className="text-base font-bold tracking-tight">
                Krikbuzz <span className="text-emerald-400">Live</span>
              </span>
            </Link>

            <nav aria-label="Primary" className="hidden items-center gap-1 md:flex">
              <NavLink to="/" end className={({ isActive }) => navLinkClass(isActive)}>
                Live Matches
              </NavLink>
              <NavLink to="/matches/demo" className={({ isActive }) => navLinkClass(isActive)}>
                Match Centre
              </NavLink>
              {isAdmin && (
                <NavLink to="/admin" className={({ isActive }) => navLinkClass(isActive)}>
                  <span className="inline-flex items-center gap-1.5">
                    <ShieldIcon className="h-3.5 w-3.5" />
                    Admin
                  </span>
                </NavLink>
              )}
            </nav>
          </div>

          <div className="flex items-center gap-2">
            {headerExtra && <div className="hidden sm:block">{headerExtra}</div>}
            <div className="hidden md:block">
              <InstallAppButton />
            </div>

            <nav aria-label="Account" className="hidden items-center gap-2 md:flex">
              {isAuthenticated && user ? (
                <>
                  <NavLink to="/profile" className={({ isActive }) => navLinkClass(isActive)}>
                    <span className="inline-flex items-center gap-1.5">
                      <UserIcon className="h-3.5 w-3.5" />
                      <span className="max-w-32 truncate">{user.name}</span>
                      <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-bold tracking-wider text-emerald-300">
                        {user.role}
                      </span>
                    </span>
                  </NavLink>
                  <button
                    type="button"
                    onClick={logout}
                    className="kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:bg-pitch-800 hover:text-white"
                  >
                    Sign out
                  </button>
                </>
              ) : (
                <>
                  <Link
                    to="/login"
                    className="kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:bg-pitch-800 hover:text-white"
                  >
                    Sign in
                  </Link>
                  <Link
                    to="/signup"
                    className="kb-focus rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400"
                  >
                    Sign up
                  </Link>
                </>
              )}
            </nav>

            <button
              type="button"
              onClick={() => setMobileMenuOpen((v) => !v)}
              aria-expanded={mobileMenuOpen}
              aria-controls="mobile-nav-drawer"
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              className="kb-focus inline-flex h-10 w-10 items-center justify-center rounded-lg border border-pitch-700 bg-pitch-900 text-slate-200 transition hover:bg-pitch-800 md:hidden"
            >
              {mobileMenuOpen ? <CloseIcon /> : <MenuIcon />}
            </button>
          </div>
        </div>

        {mobileMenuOpen && (
          <nav
            id="mobile-nav-drawer"
            aria-label="Mobile navigation"
            className="border-t border-pitch-800 bg-pitch-900 px-4 py-3 md:hidden"
          >
            <div className="flex flex-col gap-1">
              {headerExtra && <div className="mb-2 sm:hidden">{headerExtra}</div>}
              <NavLink to="/" end className={({ isActive }) => navLinkClass(isActive)}>
                Live Matches
              </NavLink>
              <NavLink to="/matches/demo" className={({ isActive }) => navLinkClass(isActive)}>
                Match Centre
              </NavLink>
              {isAdmin && (
                <NavLink to="/admin" className={({ isActive }) => navLinkClass(isActive)}>
                  <span className="inline-flex items-center gap-1.5">
                    <ShieldIcon className="h-4 w-4" />
                    Admin Console
                  </span>
                </NavLink>
              )}

              <div className="my-2 border-t border-pitch-800" />
              <div className="mb-1">
                <InstallAppButton compact />
              </div>

              {isAuthenticated && user ? (
                <>
                  <NavLink to="/profile" className={({ isActive }) => navLinkClass(isActive)}>
                    <span className="inline-flex items-center gap-2">
                      <UserIcon className="h-4 w-4" />
                      <span className="truncate">{user.name}</span>
                      <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-bold text-emerald-300">
                        {user.role}
                      </span>
                    </span>
                  </NavLink>
                  <button
                    type="button"
                    onClick={() => {
                      setMobileMenuOpen(false);
                      logout();
                    }}
                    className="kb-focus mt-1 rounded-lg border border-pitch-700 bg-pitch-850 px-3 py-2.5 text-left text-sm font-medium text-slate-200 hover:bg-pitch-800"
                  >
                    Sign out
                  </button>
                </>
              ) : (
                <div className="grid grid-cols-2 gap-2 pt-1">
                  <Link
                    to="/login"
                    className="kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-3 py-2.5 text-center text-sm font-semibold text-slate-100 hover:bg-pitch-800"
                  >
                    Sign in
                  </Link>
                  <Link
                    to="/signup"
                    className="kb-focus rounded-lg bg-emerald-500 px-3 py-2.5 text-center text-sm font-semibold text-slate-950 hover:bg-emerald-400"
                  >
                    Sign up
                  </Link>
                </div>
              )}
            </div>
          </nav>
        )}
      </header>

      <main
        id="main-content"
        className={`mx-auto w-full flex-1 px-4 py-5 sm:px-6 sm:py-7 ${widthClass}`}
      >
        {children}
      </main>

      <footer className="border-t border-pitch-800/80 bg-pitch-950">
        <div className="mx-auto flex max-w-7xl flex-col gap-1.5 px-4 py-5 text-xs text-slate-400 sm:flex-row sm:items-center sm:justify-between sm:px-6">
          <p className="font-medium text-slate-300">
            Krikbuzz Live <span className="font-normal text-slate-500">· Real-time cricket match centre</span>
          </p>
          <p>
            Demo match data (India vs Australia, T20) is continuously simulated and is not real
            international cricket scoring.
          </p>
        </div>
      </footer>
    </div>
  );
}
