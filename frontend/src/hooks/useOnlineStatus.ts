import { useSyncExternalStore } from 'react';

function subscribeOnlineStatus(onStoreChange: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener('online', onStoreChange);
  window.addEventListener('offline', onStoreChange);
  return () => {
    window.removeEventListener('online', onStoreChange);
    window.removeEventListener('offline', onStoreChange);
  };
}

function getOnlineSnapshot(): boolean {
  // Treat missing `navigator.onLine` (e.g. Node 22 SSR) as online, but strictly honor `false`.
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

function getServerOnlineSnapshot(): boolean {
  return true;
}

/**
 * Tracks browser connectivity synchronously via React's `useSyncExternalStore` over
 * `navigator.onLine` + `window` `online`/`offline` events (prevents missed events between
 * render and `useEffect`, and stays SSR-safe).
 *
 * Note: `true` only indicates a local network interface; backend HTTP availability is
 * evaluated separately via `getAskAvailability()` using `useMatchStream` state.
 */
export function useOnlineStatus(): boolean {
  return useSyncExternalStore(
    subscribeOnlineStatus,
    getOnlineSnapshot,
    getServerOnlineSnapshot,
  );
}
