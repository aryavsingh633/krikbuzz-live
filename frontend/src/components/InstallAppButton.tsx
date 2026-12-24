import { useEffect, useRef, useState } from 'react';
import { isIosSafariLikely, isStandaloneDisplayMode } from '../lib/pwa';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

/**
 * Accessible PWA install control:
 * - Captures `beforeinstallprompt` and triggers `prompt()` strictly on explicit user click.
 * - Tracks `appinstalled` and standalone display mode so already-installed apps hide the CTA.
 * - Provides concise manual "Add to Home Screen" guidance on iOS Safari where no programmatic
 *   install prompt exists.
 */
export function InstallAppButton({ compact = false }: { compact?: boolean }) {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState<boolean>(() => isStandaloneDisplayMode());
  const [iosHintOpen, setIosHintOpen] = useState(false);
  const [installing, setInstalling] = useState(false);
  const showIosFallback = !installed && !deferredPrompt && isIosSafariLikely();
  const popoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (isStandaloneDisplayMode()) {
      setInstalled(true);
      return;
    }

    const onBeforeInstallPrompt = (event: Event) => {
      event.preventDefault();
      setDeferredPrompt(event as BeforeInstallPromptEvent);
    };
    const onAppInstalled = () => {
      setInstalled(true);
      setDeferredPrompt(null);
      setIosHintOpen(false);
    };
    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(display-mode: standalone)')
        : null;
    const onDisplayModeChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        setInstalled(true);
        setDeferredPrompt(null);
      }
    };

    window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.addEventListener('appinstalled', onAppInstalled);
    mq?.addEventListener?.('change', onDisplayModeChange);

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
      window.removeEventListener('appinstalled', onAppInstalled);
      mq?.removeEventListener?.('change', onDisplayModeChange);
    };
  }, []);

  useEffect(() => {
    if (!iosHintOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIosHintOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [iosHintOpen]);

  if (installed) return null;
  if (!deferredPrompt && !showIosFallback) return null;

  const handleInstallClick = async () => {
    if (!deferredPrompt || installing) return;
    setInstalling(true);
    try {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      if (choice.outcome === 'accepted') {
        setInstalled(true);
      }
      setDeferredPrompt(null);
    } catch {
      setDeferredPrompt(null);
    } finally {
      setInstalling(false);
    }
  };

  if (deferredPrompt) {
    return (
      <button
        type="button"
        onClick={() => void handleInstallClick()}
        disabled={installing}
        className={
          compact
            ? 'kb-focus w-full rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-left text-sm font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-60'
            : 'kb-focus inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-60'
        }
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0"
        >
          <path d="M12 3v12m0 0-4-4m4 4 4-4" />
          <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
        </svg>
        <span>{installing ? 'Installing…' : 'Install App'}</span>
      </button>
    );
  }

  return (
    <div className="relative" ref={popoverRef}>
      <button
        type="button"
        onClick={() => setIosHintOpen((v) => !v)}
        aria-expanded={iosHintOpen}
        className={
          compact
            ? 'kb-focus w-full rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-2 text-left text-sm font-semibold text-emerald-200 transition hover:bg-emerald-500/25'
            : 'kb-focus inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 text-xs font-semibold text-emerald-200 transition hover:bg-emerald-500/25'
        }
      >
        <span>Install App</span>
      </button>
      {iosHintOpen && (
        <div
          role="dialog"
          aria-label="Install Krikbuzz Live on iOS"
          className="kb-card absolute right-0 z-40 mt-2 w-64 p-3 text-xs text-slate-200 shadow-xl"
        >
          <p className="font-semibold text-white">Add to Home Screen</p>
          <p className="mt-1 leading-relaxed text-slate-300">
            In Safari, tap the <strong>Share</strong> icon and choose{' '}
            <strong>Add to Home Screen</strong> to install Krikbuzz Live.
          </p>
        </div>
      )}
    </div>
  );
}
