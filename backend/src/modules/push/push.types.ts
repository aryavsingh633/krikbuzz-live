export type PushSubscriptionStatus = 'ACTIVE' | 'DISABLED' | 'EXPIRED';
export type PushJobStatus = 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED' | 'EXPIRED';
export type PushDeliveryStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED_SUB' | 'FAILED';

export interface WicketPushPayload {
  readonly title: string;
  readonly body: string;
  readonly matchId: string;
  readonly cycleNumber: number;
  readonly seq: number;
  readonly battingTeam: string;
  readonly dismissedBatter: string;
  readonly dismissalType: string;
  readonly scoreRuns: number;
  readonly wickets: number;
  readonly overs: string;
  readonly url: string;
  readonly tag: string;
  readonly timestamp: string;
}

export interface PushSubscriptionInput {
  readonly endpoint: string;
  readonly keys: {
    readonly p256dh: string;
    readonly auth: string;
  };
  readonly userAgent?: string;
  readonly matchIds?: readonly string[];
}

export interface SafePushSubscriptionDto {
  readonly id: string;
  readonly endpointOrigin: string;
  readonly deviceLabel: string | null;
  readonly status: PushSubscriptionStatus;
  readonly preferences: ReadonlyArray<{ readonly matchId: string; readonly enabled: boolean }>;
  readonly lastSuccessAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ClaimedPushJob {
  readonly id: string;
  readonly matchId: string;
  readonly matchCycleId: string;
  readonly ballDeliveryId: string;
  readonly seq: bigint;
  readonly payload: WicketPushPayload;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly workerId: string;
  readonly fencingEpoch: bigint;
  readonly expiresAt: Date;
}

export interface PushSendTarget {
  readonly subscriptionId: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly auth: string;
}

export interface PushSendResult {
  readonly ok: boolean;
  readonly statusCode: number | null;
  readonly retryAfterMs: number | null;
  readonly errorCode: string | null;
  readonly subscriptionExpired: boolean;
  readonly permanent: boolean;
}

export interface PushSender {
  send(target: PushSendTarget, payload: WicketPushPayload, ttlSeconds: number, timeoutMs: number): Promise<PushSendResult>;
}

export function buildWicketPushDedupeKey(ballDeliveryId: string): string {
  return `wicket-push:${ballDeliveryId}`;
}

export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;
export const DEFAULT_PUSH_JOB_EXPIRY_MS = 5 * 60_000; // Stale wicket alerts expire after 5 minutes.
