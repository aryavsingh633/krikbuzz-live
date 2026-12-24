import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  deletePushSubscriptionRequest,
  ensureActiveServiceWorker,
  fetchPushConfigRequest,
  isWebPushSupported,
  listPushSubscriptionsRequest,
  PushApiError,
  registerPushSubscriptionRequest,
  setActiveSessionPushSubscriptionId,
  urlBase64ToUint8Array,
} from '../api/push';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { StatusPill } from './ui';

export type WicketAlertUiState =
  | 'unsupported'
  | 'unavailable'
  | 'unauthenticated'
  | 'default'
  | 'denied'
  | 'subscribing'
  | 'subscribed'
  | 'unsubscribing'
  | 'error';

/**
 * Accessible opt-in Wicket Push Notification control inside the Live Match Centre.
 * - Never requests browser notification permission on page load (explicit click only).
 * - Waits for an activated root Service Worker before calling `pushManager.subscribe()`.
 * - Guards against concurrent/duplicate enable or disable clicks via `inFlightRef`.
 */
export function WicketAlertControl({ matchId }: { matchId: string }) {
  const { token, user } = useAuth();
  const isOnline = useOnlineStatus();
  const [uiState, setUiState] = useState<WicketAlertUiState>(() =>
    isWebPushSupported() ? 'default' : 'unsupported',
  );
  const [vapidPublicKey, setVapidPublicKey] = useState<string | null>(null);
  const [activeSubId, setActiveSubId] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const inFlightRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncState = useCallback(
    async (signal?: AbortSignal) => {
      if (!isWebPushSupported()) {
        if (mountedRef.current) setUiState('unsupported');
        return;
      }
      try {
        const cfg = await fetchPushConfigRequest(undefined, signal);
        if (signal?.aborted || !mountedRef.current) return;
        if (!cfg.enabled || !cfg.vapidPublicKey) {
          setUiState('unavailable');
          setVapidPublicKey(null);
          return;
        }
        setVapidPublicKey(cfg.vapidPublicKey);

        if (Notification.permission === 'denied') {
          setUiState('denied');
          return;
        }
        if (!token || !user) {
          setUiState('unauthenticated');
          setActiveSubId(null);
          setActiveSessionPushSubscriptionId(null);
          return;
        }

        const subs = await listPushSubscriptionsRequest(token, undefined, signal);
        if (signal?.aborted || !mountedRef.current) return;
        const activeForMatch = subs.find(
          (s) =>
            s.status === 'ACTIVE' &&
            s.preferences.some((p) => p.matchId === matchId && p.enabled),
        );
        if (activeForMatch) {
          setActiveSubId(activeForMatch.id);
          setActiveSessionPushSubscriptionId(activeForMatch.id);
          setUiState('subscribed');
        } else {
          setActiveSubId(null);
          setActiveSessionPushSubscriptionId(null);
          setUiState('default');
        }
      } catch {
        if (!signal?.aborted && mountedRef.current) {
          setUiState('unavailable');
        }
      }
    },
    [matchId, token, user],
  );

  useEffect(() => {
    const controller = new AbortController();
    void syncState(controller.signal);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void syncState();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [syncState]);

  const handleEnable = async () => {
    if (!isOnline || inFlightRef.current || !token || !vapidPublicKey) return;
    inFlightRef.current = true;
    setMessage(null);
    setUiState('subscribing');
    try {
      const permission = await Notification.requestPermission();
      if (!mountedRef.current) return;
      if (permission === 'denied') {
        setUiState('denied');
        setMessage('Notifications are blocked in your browser site settings.');
        return;
      }
      if (permission !== 'granted') {
        setUiState('default');
        return;
      }

      // Wait until /sw.js is genuinely activated before calling pushManager.subscribe().
      const reg = await ensureActiveServiceWorker();
      if (!mountedRef.current) return;
      let browserSub = await reg.pushManager.getSubscription();
      if (!browserSub) {
        browserSub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
        });
      }
      const json = browserSub.toJSON();
      if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
        throw new Error('Browser returned an incomplete push subscription.');
      }

      const saved = await registerPushSubscriptionRequest(token, {
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
        userAgent: navigator.userAgent.slice(0, 160),
        matchIds: [matchId],
      });
      if (!mountedRef.current) return;
      setActiveSubId(saved.id);
      setActiveSessionPushSubscriptionId(saved.id);
      setUiState('subscribed');
      setMessage('Wicket alerts enabled for this browser.');
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof PushApiError && err.code === 'ENDPOINT_ALREADY_OWNED') {
        setMessage(err.message);
      } else {
        setMessage(err instanceof Error ? err.message : 'Unable to enable wicket alerts.');
      }
      setUiState('error');
    } finally {
      inFlightRef.current = false;
    }
  };

  const handleDisable = async () => {
    if (!isOnline || inFlightRef.current || !token || !activeSubId) return;
    inFlightRef.current = true;
    setMessage(null);
    setUiState('unsubscribing');
    try {
      await deletePushSubscriptionRequest(token, activeSubId);
      setActiveSessionPushSubscriptionId(null);
      const reg = await navigator.serviceWorker.getRegistration('/');
      const browserSub = await reg?.pushManager.getSubscription();
      if (browserSub) {
        await browserSub.unsubscribe().catch(() => undefined);
      }
      if (!mountedRef.current) return;
      setActiveSubId(null);
      setUiState('default');
      setMessage('Wicket alerts disabled for this device.');
    } catch (err) {
      if (!mountedRef.current) return;
      setMessage(err instanceof Error ? err.message : 'Unable to disable wicket alerts.');
      setUiState('error');
    } finally {
      inFlightRef.current = false;
    }
  };

  return (
    <div
      className="kb-card-muted flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 text-xs"
      aria-live="polite"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="font-semibold text-white">Wicket Push Alerts</span>
        {uiState === 'subscribed' && <StatusPill tone="emerald">Subscribed</StatusPill>}
        {uiState === 'denied' && <StatusPill tone="red">Permission Blocked</StatusPill>}
        {uiState === 'unavailable' && <StatusPill tone="slate">Disabled on Server</StatusPill>}
        {uiState === 'unsupported' && <StatusPill tone="slate">Browser Unsupported</StatusPill>}
        <span className="text-slate-400">
          {uiState === 'unsupported'
            ? 'Use a modern browser over HTTPS (or localhost) to enable background wicket alerts.'
            : uiState === 'unavailable'
              ? 'Server Web Push keys are not configured yet (PUSH_ENABLED=false).'
              : uiState === 'denied'
                ? 'Enable Notifications in your browser site settings, then reload.'
                : uiState === 'subscribed'
                  ? 'Browser notifications active whenever a wicket falls.'
                  : uiState === 'unauthenticated'
                    ? 'Sign in to receive background wicket alerts.'
                    : 'Get browser alerts when a wicket falls, even with this tab closed.'}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        {uiState === 'unauthenticated' ? (
          <Link
            to="/login"
            className="kb-focus rounded-lg border border-emerald-500/40 bg-emerald-500/15 px-3 py-1.5 font-semibold text-emerald-200 hover:bg-emerald-500/25"
          >
            Sign in to enable
          </Link>
        ) : uiState === 'subscribed' ? (
          <button
            type="button"
            disabled={!isOnline}
            onClick={() => void handleDisable()}
            className="kb-focus rounded-lg border border-pitch-700 bg-pitch-850 px-3 py-1.5 font-semibold text-slate-200 hover:bg-pitch-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {!isOnline ? 'Offline' : 'Disable alerts'}
          </button>
        ) : uiState === 'default' || uiState === 'error' ? (
          <button
            type="button"
            disabled={!isOnline}
            onClick={() => void handleEnable()}
            className="kb-focus rounded-lg bg-emerald-500 px-3 py-1.5 font-semibold text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {!isOnline ? 'Offline' : 'Enable wicket alerts'}
          </button>
        ) : uiState === 'subscribing' || uiState === 'unsubscribing' ? (
          <span className="text-slate-300">
            {uiState === 'subscribing' ? 'Enabling...' : 'Disabling...'}
          </span>
        ) : null}
      </div>

      {message && (
        <p className="w-full text-[11px] text-amber-200" role="status">
          {message}
        </p>
      )}
    </div>
  );
}
