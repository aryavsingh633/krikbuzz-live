import { useEffect, useState } from 'react';

/**
 * Tracks browser connectivity via `navigator.onLine` plus `online` / `offline` events.
 * Note: `onLine === true` only confirms a local network interface; backend availability
 * and WebSocket liveliness are tracked separately by `useMatchStream`.
 */
export function useOnlineStatus(): boolean {
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return isOnline;
}
