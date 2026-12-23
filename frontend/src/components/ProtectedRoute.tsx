import type { ReactNode } from 'react';
import { Link, Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { AppShell } from './AppShell';
import { ShieldIcon } from './Icons';

/**
 * Client-side route guard for UX convenience only.
 * Actual authentication and RBAC authorization are ALWAYS enforced by backend middleware.
 */
export function RequireAuth({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useAuth();
  const location = useLocation();
  if (!isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  return <>{children}</>;
}

export function RequireAdmin({ children }: { children: ReactNode }) {
  const { isAuthenticated, user } = useAuth();
  const location = useLocation();
  if (!isAuthenticated) {
    return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  }
  if (user?.role !== 'ADMIN') {
    return (
      <AppShell maxWidth="md">
        <section className="kb-card my-12 p-6 text-center">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-full border border-red-500/35 bg-red-500/10 text-red-300">
            <ShieldIcon className="h-6 w-6" />
          </div>
          <h1 className="mt-4 text-xl font-bold text-white">Administrator access required</h1>
          <p className="mt-2 text-sm text-slate-400">
            Your account ({user?.role ?? 'FAN'}) does not have permission to access simulator
            controls. All admin operations are enforced server-side.
          </p>
          <div className="mt-5 flex justify-center gap-2">
            <Link
              to="/"
              className="kb-focus rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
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
