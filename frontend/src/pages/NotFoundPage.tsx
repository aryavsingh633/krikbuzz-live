import { Link } from 'react-router-dom';
import { AppShell } from '../components/AppShell';

export function NotFoundPage() {
  return (
    <AppShell maxWidth="md">
      <section className="kb-card my-12 p-6 text-center sm:p-8">
        <p className="font-mono text-sm font-semibold text-emerald-400">404</p>
        <h1 className="mt-2 text-2xl font-bold text-white">Page not found</h1>
        <p className="mt-2 text-sm text-slate-400">
          The route you requested does not exist in Krikbuzz Live.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <Link
            to="/"
            className="kb-focus rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Live Matches
          </Link>
          <Link
            to="/matches/demo"
            className="kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-4 py-2 text-sm font-semibold text-slate-100 hover:bg-pitch-800"
          >
            Open Demo Match
          </Link>
        </div>
      </section>
    </AppShell>
  );
}
