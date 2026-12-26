import { useCallback, useEffect, useState } from 'react';
import {
  deletePushSubscriptionRequest,
  listPushSubscriptionsRequest,
  updatePushPreferenceRequest,
  type SafePushSubscription,
} from '../api/push';
import { useAuth } from '../context/AuthContext';
import { RefreshIcon } from './Icons';
import { Card, EmptyState, ErrorBanner, LoadingBlock, SectionHeader, StatusPill } from './ui';

/**
 * Multi-device Web Push subscription management panel inside ProfilePage.
 */
export function PushSubscriptionsCard() {
  const { token } = useAuth();
  const [subs, setSubs] = useState<SafePushSubscription[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      setSubs(await listPushSubscriptionsRequest(token));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load push subscriptions');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleToggle = async (sub: SafePushSubscription, matchId: string, enabled: boolean) => {
    if (!token) return;
    try {
      const updated = await updatePushPreferenceRequest(token, sub.id, matchId, enabled);
      setSubs((prev) => prev.map((s) => (s.id === sub.id ? updated : s)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update preference');
    }
  };

  const handleRemove = async (id: string) => {
    if (!token) return;
    try {
      await deletePushSubscriptionRequest(token, id);
      setSubs((prev) => prev.filter((s) => s.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to remove subscription');
    }
  };

  return (
    <Card labelledBy="profile-push-heading">
      <SectionHeader
        id="profile-push-heading"
        title="Wicket Push Subscriptions"
        subtitle="Manage browser devices receiving background wicket notifications"
        action={
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="kb-focus inline-flex items-center gap-1.5 rounded-[var(--radius-control)] border border-[#DDDDDD] bg-[#F5F5F5] px-2.5 py-1.5 text-xs font-semibold text-[#222222] hover:bg-[#E8E8E8] disabled:opacity-50"
          >
            <RefreshIcon className="h-3.5 w-3.5" />
            Refresh
          </button>
        }
      />

      <div className="mt-3">
        {error && (
          <div className="mb-3">
            <ErrorBanner message={error} onRetry={() => void load()} />
          </div>
        )}
        {loading && subs.length === 0 ? (
          <LoadingBlock label="Loading push subscriptions" rows={2} />
        ) : subs.length === 0 ? (
          <EmptyState
            title="No active push subscriptions"
            description="Open the live match centre and click Enable wicket alerts on any supported browser."
          />
        ) : (
          <ul className="space-y-2.5">
            {subs.map((sub) => {
              const supportedMatches = [
                { id: 'demo', label: 'IND vs AUS' },
                { id: 'demo-2', label: 'ENG vs SA' },
              ];
              return (
                <li
                  key={sub.id}
                  className="kb-card-muted flex flex-wrap items-center justify-between gap-3 p-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-bold text-[#222222]">
                        {sub.endpointOrigin}
                      </span>
                      <StatusPill
                        tone={
                          sub.status === 'ACTIVE'
                            ? 'emerald'
                            : sub.status === 'EXPIRED'
                              ? 'red'
                              : 'slate'
                        }
                      >
                        {sub.status}
                      </StatusPill>
                    </div>
                    <p className="truncate text-[#666666]">
                      {sub.deviceLabel ?? 'Registered browser device'}
                      {sub.lastSuccessAt
                        ? ` · Last delivered ${new Date(sub.lastSuccessAt).toLocaleString()}`
                        : ' · No deliveries yet'}
                    </p>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {supportedMatches.map((target) => {
                      const enabled =
                        sub.preferences.find((p) => p.matchId === target.id)?.enabled ?? false;
                      return (
                        <button
                          key={target.id}
                          type="button"
                          onClick={() => void handleToggle(sub, target.id, !enabled)}
                          className="kb-focus rounded-[var(--radius-control)] border border-[#CCCCCC] bg-white px-2.5 py-1.5 font-semibold text-[#222222] hover:bg-[#F5F5F5]"
                        >
                          {enabled ? `Mute ${target.label}` : `Follow ${target.label}`}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => void handleRemove(sub.id)}
                      className="kb-focus rounded-[var(--radius-control)] border border-[#D32F2F]/40 bg-[#FDECEC] px-2.5 py-1.5 font-semibold text-[#B71C1C] hover:bg-[#FEE2E2]"
                    >
                      Remove
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}
