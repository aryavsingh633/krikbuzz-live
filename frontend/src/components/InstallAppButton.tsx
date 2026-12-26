import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  getInstallGuidance,
  getPwaInstallSnapshot,
  getServerPwaInstallSnapshot,
  subscribePwaInstall,
  triggerNativeInstall,
} from '../lib/pwa-install';

function InstallIcon({ className = 'h-3.5 w-3.5 shrink-0' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 3v12m0 0-4-4m4 4 4-4" />
      <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
    </svg>
  );
}

/**
 * Accessible PWA install control backed by the singleton `pwa-install` store.
 */
export function InstallAppButton({
  compact = false,
  onGreenHeader = false,
}: {
  compact?: boolean;
  onGreenHeader?: boolean;
}) {
  const { canPrompt, installed, installing, promptOutcome } = useSyncExternalStore(
    subscribePwaInstall,
    getPwaInstallSnapshot,
    getServerPwaInstallSnapshot,
  );
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!guidanceOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setGuidanceOpen(false);
    };
    const onPointerDown = (e: PointerEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setGuidanceOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    document.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('pointerdown', onPointerDown);
    };
  }, [guidanceOpen]);

  useEffect(() => {
    if (installed || canPrompt) {
      setGuidanceOpen(false);
    }
  }, [installed, canPrompt]);

  if (installed) return null;

  const buttonClass = compact
    ? 'kb-focus inline-flex min-h-11 w-full items-center gap-2 rounded-[var(--radius-control)] border border-[#009270]/40 bg-[#E6F4F1] px-3 py-2 text-left text-sm font-bold text-[#006B52] transition hover:bg-[#D5EDE7] disabled:opacity-60'
    : onGreenHeader
      ? 'kb-focus inline-flex min-h-8 items-center gap-1.5 rounded-[var(--radius-control)] border border-white/45 bg-white/15 px-2.5 py-1 text-xs font-bold text-white transition hover:bg-white/25 disabled:opacity-60'
      : 'kb-focus inline-flex min-h-8 items-center gap-1.5 rounded-[var(--radius-control)] border border-[#009270]/40 bg-[#E6F4F1] px-2.5 py-1 text-xs font-bold text-[#006B52] transition hover:bg-[#D5EDE7] disabled:opacity-60';

  if (canPrompt || installing) {
    return (
      <button
        type="button"
        onClick={() => void triggerNativeInstall()}
        disabled={installing}
        className={buttonClass}
      >
        <InstallIcon className={compact ? 'h-4 w-4 shrink-0' : 'h-3.5 w-3.5 shrink-0'} />
        <span>{installing ? 'Opening…' : 'Install App'}</span>
      </button>
    );
  }

  const guidance = getInstallGuidance();
  const noteText =
    promptOutcome === 'accepted'
      ? 'Installation was accepted. If Krikbuzz Live does not open automatically, check your browser or home screen to launch it.'
      : promptOutcome === 'dismissed'
        ? 'The install prompt was dismissed. You can install Krikbuzz Live anytime from your browser menu (Install app / Add to Home Screen).'
        : guidance.body;

  return (
    <div className={compact ? 'w-full' : 'relative'} ref={containerRef}>
      <button
        type="button"
        onClick={() => setGuidanceOpen((v) => !v)}
        aria-expanded={guidanceOpen}
        aria-controls={compact ? 'install-guidance-mobile' : 'install-guidance-desktop'}
        className={buttonClass}
      >
        <InstallIcon className={compact ? 'h-4 w-4 shrink-0' : 'h-3.5 w-3.5 shrink-0'} />
        <span>Install App</span>
      </button>

      {guidanceOpen && (
        <div
          id={compact ? 'install-guidance-mobile' : 'install-guidance-desktop'}
          role="dialog"
          aria-label="Install Krikbuzz Live"
          className={
            compact
              ? 'kb-anim-drawer mt-2 rounded-[var(--radius-control)] border border-[#DDDDDD] bg-[#F5F5F5] p-3 text-xs text-[#444444]'
              : 'kb-card kb-anim-drawer absolute right-0 z-40 mt-2 w-72 border border-[#DDDDDD] bg-white p-3.5 text-xs text-[#444444] shadow-lg'
          }
        >
          <div className="flex items-start justify-between gap-2">
            <p className="font-bold text-[#222222]">{guidance.title}</p>
            <button
              type="button"
              onClick={() => setGuidanceOpen(false)}
              aria-label="Close installation instructions"
              className="kb-focus rounded px-1 text-[#666666] hover:text-[#222222]"
            >
              ×
            </button>
          </div>
          <p className="mt-1.5 leading-relaxed">{noteText}</p>
        </div>
      )}
    </div>
  );
}
