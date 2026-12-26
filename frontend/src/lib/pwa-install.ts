import { isIosSafariLikely, isStandaloneDisplayMode } from './pwa';

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export interface InstallGuidance {
  title: string;
  body: string;
}

export interface PwaInstallSnapshot {
  /** True when the browser provided a deferred native install prompt ready for explicit click. */
  canPrompt: boolean;
  /** True only when running in standalone/fullscreen display mode or after `appinstalled`. */
  installed: boolean;
  /** True while awaiting the native install prompt promise. */
  installing: boolean;
  /** Outcome of the latest native prompt interaction (`null` before any prompt). */
  promptOutcome: 'accepted' | 'dismissed' | null;
}

const SERVER_SNAPSHOT: PwaInstallSnapshot = {
  canPrompt: false,
  installed: false,
  installing: false,
  promptOutcome: null,
};

let initialized = false;
let deferredPrompt: BeforeInstallPromptEvent | null = null;
let installed = false;
let installing = false;
let promptOutcome: 'accepted' | 'dismissed' | null = null;
let cachedSnapshot: PwaInstallSnapshot = SERVER_SNAPSHOT;
const listeners = new Set<() => void>();

let detachListeners: (() => void) | null = null;

function rebuildSnapshot(): void {
  const next: PwaInstallSnapshot = {
    canPrompt: !installed && deferredPrompt !== null,
    installed,
    installing,
    promptOutcome,
  };
  if (
    cachedSnapshot.canPrompt === next.canPrompt &&
    cachedSnapshot.installed === next.installed &&
    cachedSnapshot.installing === next.installing &&
    cachedSnapshot.promptOutcome === next.promptOutcome
  ) {
    return;
  }
  cachedSnapshot = next;
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Registers global `beforeinstallprompt`, `appinstalled`, and standalone display-mode listeners
 * exactly once for the entire application lifetime so responsive navigation switches, mobile
 * drawer mounts, and lazy route transitions never lose a captured install prompt.
 */
export function initPwaInstallStore(): void {
  if (initialized || typeof window === 'undefined') return;
  initialized = true;

  installed = isStandaloneDisplayMode();
  rebuildSnapshot();

  const onBeforeInstallPrompt = (event: Event) => {
    event.preventDefault();
    if (installed) return;
    deferredPrompt = event as BeforeInstallPromptEvent;
    promptOutcome = null;
    rebuildSnapshot();
  };

  const onAppInstalled = () => {
    installed = true;
    deferredPrompt = null;
    installing = false;
    promptOutcome = 'accepted';
    rebuildSnapshot();
  };

  const mq =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(display-mode: standalone)')
      : null;
  const mqFullscreen =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(display-mode: fullscreen)')
      : null;

  const onDisplayModeChange = (e: MediaQueryListEvent) => {
    if (e.matches) {
      installed = true;
      deferredPrompt = null;
      installing = false;
      rebuildSnapshot();
    }
  };

  window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt);
  window.addEventListener('appinstalled', onAppInstalled);
  mq?.addEventListener?.('change', onDisplayModeChange);
  mqFullscreen?.addEventListener?.('change', onDisplayModeChange);

  detachListeners = () => {
    window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt);
    window.removeEventListener('appinstalled', onAppInstalled);
    mq?.removeEventListener?.('change', onDisplayModeChange);
    mqFullscreen?.removeEventListener?.('change', onDisplayModeChange);
    detachListeners = null;
  };
}

export function subscribePwaInstall(listener: () => void): () => void {
  initPwaInstallStore();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getPwaInstallSnapshot(): PwaInstallSnapshot {
  if (!initialized && typeof window !== 'undefined') {
    initPwaInstallStore();
  }
  return cachedSnapshot;
}

export function getServerPwaInstallSnapshot(): PwaInstallSnapshot {
  return SERVER_SNAPSHOT;
}

/**
 * Triggers the browser's native install prompt strictly following an explicit user gesture.
 * Invokes `prompt()` synchronously BEFORE updating React state so the browser retains the
 * active user gesture and the button does not unmount mid-click. Does NOT falsely mark the
 * app as installed until the browser fires `appinstalled` or enters standalone display mode.
 */
export async function triggerNativeInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
  if (!deferredPrompt || installing || installed) return 'unavailable';
  const promptEvent = deferredPrompt;
  let promptCall: Promise<void>;
  try {
    // Invoke synchronously inside the user-click stack frame.
    promptCall = Promise.resolve(promptEvent.prompt());
  } catch {
    deferredPrompt = null;
    promptOutcome = null;
    installing = false;
    rebuildSnapshot();
    return 'unavailable';
  }

  installing = true;
  rebuildSnapshot();

  try {
    await promptCall;
    const choice = await promptEvent.userChoice;
    promptOutcome = choice.outcome;
    return choice.outcome;
  } catch {
    promptOutcome = null;
    return 'unavailable';
  } finally {
    // Per spec, a BeforeInstallPromptEvent can only be prompted once.
    if (deferredPrompt === promptEvent) {
      deferredPrompt = null;
    }
    installing = false;
    rebuildSnapshot();
  }
}

/**
 * Returns browser-appropriate manual installation guidance when the native install prompt is
 * unavailable (e.g., iOS Safari, desktop Safari, Firefox, or dismissed Chromium prompt).
 */
export function getInstallGuidance(userAgent?: string, iosSafariOverride?: boolean): InstallGuidance {
  const ua = userAgent ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const iosSafari = iosSafariOverride ?? (userAgent ? /iPad|iPhone|iPod/.test(ua) && /WebKit/.test(ua) && !/CriOS|FxiOS|OPiOS|EdgiOS/.test(ua) : isIosSafariLikely());

  if (iosSafari) {
    return {
      title: 'Add to Home Screen',
      body: 'In Safari, tap the Share icon and choose Add to Home Screen to install Krikbuzz Live.',
    };
  }

  const isAndroid = /Android/i.test(ua);
  const isEdge = /Edg\//i.test(ua);
  const isChrome = /Chrome\//i.test(ua) && !/Edg\//i.test(ua) && !/OPR\//i.test(ua);
  const isFirefox = /Firefox\//i.test(ua);
  const isDesktopSafari = /Safari\//i.test(ua) && !/Chrome\/|Chromium\/|Edg\/|OPR\//i.test(ua) && !/iPad|iPhone|iPod/i.test(ua);

  if (isAndroid && isChrome) {
    return {
      title: 'Install Krikbuzz Live',
      body: 'Tap your browser menu and choose Install app or Add to Home screen to open Krikbuzz Live standalone.',
    };
  }
  if (isEdge || isChrome) {
    return {
      title: 'Install Krikbuzz Live',
      body: 'Open your browser menu or click the install icon in the address bar to install Krikbuzz Live as a standalone app.',
    };
  }
  if (isDesktopSafari) {
    return {
      title: 'Add to Dock',
      body: 'In Safari, open the File menu and choose Add to Dock to launch Krikbuzz Live as a standalone app.',
    };
  }
  if (isFirefox) {
    return {
      title: 'Browser installation note',
      body: 'Firefox desktop does not show an automatic install prompt. On Android, use the menu and choose Install. On desktop, bookmark Krikbuzz Live or open it in Chrome/Edge to install.',
    };
  }
  return {
    title: 'Install Krikbuzz Live',
    body: 'Use your browser menu to install or add Krikbuzz Live to your home screen for quick standalone access.',
  };
}

/** Test-only reset helper ensuring deterministic isolated Vitest runs. */
export function resetPwaInstallStoreForTests(): void {
  detachListeners?.();
  initialized = false;
  deferredPrompt = null;
  installed = false;
  installing = false;
  promptOutcome = null;
  cachedSnapshot = SERVER_SNAPSHOT;
  listeners.clear();
}
