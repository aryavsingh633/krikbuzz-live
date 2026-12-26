import type { ReactNode } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { AppShell } from './AppShell';
import { ShieldIcon } from './Icons';
import { LoadingBlock } from './ui';

function SessionLoadingView() {
  return (
    <AppShell maxWidth="md">
      <section className="kb-card my-10 p-6" aria-busy="true" aria-live="polite">
        <p className="mb-3 text-center text-sm font-semibold text-[#555555]">
          Verifying your session…
        </p>
        <LoadingBlock label="Verifying authentication session" rows={2} />
      </section>
    </AppShell>
  );
}

/**
 * Client-side route guard for UX convenience only.
 * Actual authentication and RBAC authorization are ALWAYS enforced by backend middleware.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { isAuthenticated, isInitializing } = useAuth();
  const location = useLocation();
  if (isInitializing) {
    return <SessionLoadingView />;
  }
  if (!isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  return <>{children}</>;
}

export function RequireAdmin({ children }: { children: ReactNode }) {
  const { isAuthenticated, isInitializing, user } = useAuth();
  const location = useLocation();
  if (isInitializing) {
    return <SessionLoadingView />;
  }
  if (!isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  if (user?.role !== 'ADMIN') {
    return (
      <AppShell maxWidth="md">
        <section className="kb-card my-10 p-6 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-[#D32F2F]/35 bg-[#FDECEC] text-[#D32F2F]">
            <ShieldIcon className="h-6 w-6" />
          </div>
          <h1 className="mt-4 text-lg font-bold text-[#222222]">Administrator access required</h1>
          <p className="mt-2 text-sm text-[#666666]">
            Your account ({user?.role ?? 'FAN'}) does not have permission to access simulator
            controls. All admin operations are enforced server-side.
          </p>
          <div className="mt-5 flex justify-center gap-2">
            <Link
              to="/"
              className="kb-focus rounded-[var(--radius-control)] bg-[#009270] px-4 py-2 text-sm font-bold text-white hover:bg-[#00795C]"
            >
              Back to Live Matches
            </Link>
          </div>
        </section>
      </AppShell>
    );
  }
  return <>{children}</>;
}
