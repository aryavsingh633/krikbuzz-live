import { Link } from 'react-router-dom';
import { AppShell } from '../components/AppShell';
import { BrandMark } from '../components/BrandLogo';

export function NotFoundPage() {
  return (
    <AppShell maxWidth="md">
      <section className="kb-card my-12 p-6 text-center sm:p-8">
        <div className="flex justify-center">
          <BrandMark variant="light" className="h-11 w-11" />
        </div>
        <p className="mt-4 font-[var(--font-score)] text-5xl font-bold leading-none text-[var(--color-accent-primary)] tabular-nums">
          404
        </p>
        <h1 className="kb-heading-page mt-2 text-2xl">Page not found</h1>
        <p className="mt-2 text-sm text-[var(--color-text-secondary)]">
          The route you requested does not exist in Krikbuzz Live.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2.5">
          <Link
            to="/"
            className="kb-focus inline-flex min-h-11 items-center rounded-[var(--radius-control)] bg-[var(--color-accent-primary)] px-4 py-2 text-sm font-semibold text-[var(--color-text-on-accent)] hover:bg-[var(--color-accent-primary-hover)]"
          >
            Live Matches
          </Link>
          <Link
            to="/matches/demo"
            className="kb-focus inline-flex min-h-11 items-center rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-4 py-2 text-sm font-semibold text-[var(--color-text-primary)] hover:bg-[var(--color-surface-hover)]"
          >
            Open Demo Match
          </Link>
        </div>
      </section>
    </AppShell>
  );
}
