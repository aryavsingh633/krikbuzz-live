/**
 * Lightweight skeleton shimmer placeholders respecting `prefers-reduced-motion`.
 * Avoids noisy live-region announcements; uses `aria-busy` on composite containers only.
 */
export function Skeleton({ className = 'h-4 w-full' }: { className?: string }) {
  return (
    <div
      aria-hidden="true"
      className={`kb-skeleton rounded-[var(--radius-control)] ${className}`}
    />
  );
}

export function SkeletonCard({ rows = 3 }: { rows?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading content" className="kb-card space-y-3 p-4">
      <Skeleton className="h-4 w-2/5" />
      {Array.from({ length: Math.max(1, rows - 1) }, (_, i) => (
        <Skeleton key={i} className={`h-3.5 ${i % 2 === 0 ? 'w-full' : 'w-4/5'}`} />
      ))}
    </div>
  );
}

export function SkeletonStat() {
  return (
    <div aria-busy="true" aria-label="Loading statistic" className="kb-card-muted space-y-2 p-3">
      <Skeleton className="h-3 w-20" />
      <Skeleton className="h-7 w-16" />
      <Skeleton className="h-2.5 w-24" />
    </div>
  );
}

export function SkeletonScoreboard() {
  return (
    <div aria-busy="true" aria-label="Loading scoreboard" className="kb-card space-y-3 p-4">
      <div className="flex flex-wrap gap-2">
        <Skeleton className="h-5 w-20 rounded-full" />
        <Skeleton className="h-5 w-24 rounded-full" />
      </div>
      <Skeleton className="h-6 w-64 max-w-full" />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div className="kb-card-muted col-span-2 space-y-2 p-3">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-9 w-36" />
        </div>
        <SkeletonStat />
        <SkeletonStat />
      </div>
    </div>
  );
}

export function SkeletonTable({ rows = 5 }: { rows?: number }) {
  return (
    <div aria-busy="true" aria-label="Loading table" className="space-y-2 py-2">
      <Skeleton className="h-3.5 w-full" />
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-7 w-full" />
      ))}
    </div>
  );
}

export function LoadingBlock({ label = 'Loading…', rows = 3 }: { label?: string; rows?: number }) {
  return (
    <div aria-busy="true" aria-label={label} className="space-y-2.5 py-2">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton
          key={i}
          className={`h-4 ${i === 0 ? 'w-1/2' : i === 1 ? 'w-full' : 'w-4/5'}`}
        />
      ))}
    </div>
  );
}
