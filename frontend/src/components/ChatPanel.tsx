import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import {
  ChatApiError,
  countCodePoints,
  fetchChatHistoryRequest,
  MAX_CHAT_MESSAGE_CODE_POINTS,
  postChatMessageRequest,
} from '../api/chat';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { getUserInitials } from '../lib/match-ui';
import {
  computeSnapshotRetryPlan,
  DEFAULT_CHAT_FEED_LIMIT,
  HARD_CHAT_FEED_CAP,
  mergeChatMessages,
} from '../services/websocket';
import type { ChatMessageDto, ChatStreamEvent, ConnectionStatus } from '../types/realtime';
import { ArrowDownIcon, ChatIcon, ShieldIcon } from './Icons';
import { Badge, ConnectionBadge, EmptyState, SkeletonTable } from './ui';

export interface ChatPanelProps {
  matchId: string;
  /** Incremented whenever the match WebSocket completes a connect/reconnect handshake. */
  syncVersion: number;
  /** Registers this panel's live WebSocket chat message handler without tearing down WS. */
  registerChatListener: (listener: ((event: ChatStreamEvent) => void) | null) => void;
  /** Optional shared stream status from `LiveMatchPage` (zero extra WebSocket connections). */
  wsStatus?: ConnectionStatus;
}

const CHAT_PAGE_SIZE = 50;
const BOTTOM_SCROLL_THRESHOLD_PX = 80;

function formatChatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Real-time moderated Fan Zone chat panel:
 * - Reuses the single shared match WebSocket via `registerChatListener`.
 * - Preserves bounded exponential backoff, cursor catch-up, duplicate prevention, scroll
 *   restoration on older pages, and non-retrying POST to avoid duplicate submissions.
 * - Renders user-generated text strictly as plain React nodes (zero dangerouslySetInnerHTML).
 * - Does not guess message ownership from display names because `ChatMessageDto` has no userId.
 */
export function ChatPanel({
  matchId,
  syncVersion,
  registerChatListener,
  wsStatus,
}: ChatPanelProps) {
  const { token, isAuthenticated } = useAuth();
  const isOnline = useOnlineStatus();
  const [messages, setMessages] = useState<ChatMessageDto[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextBeforeCursor, setNextBeforeCursor] = useState<string | null>(null);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);

  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitNotice, setSubmitNotice] = useState<{
    kind: 'error' | 'warning' | 'ok';
    text: string;
  } | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState(0);
  const [maxFeedCap, setMaxFeedCap] = useState(DEFAULT_CHAT_FEED_LIMIT);

  const listRef = useRef<HTMLDivElement | null>(null);
  const shouldStickBottomRef = useRef(true);
  const disposedRef = useRef(false);
  const initialLoadedRef = useRef(false);
  const latestCursorRef = useRef<string | null>(null);
  const historyReqIdRef = useRef(0);
  const historyAbortRef = useRef<AbortController | null>(null);
  const olderAbortRef = useRef<AbortController | null>(null);
  const historyRetryTimerRef = useRef<number | null>(null);
  const historyRetryAttemptRef = useRef(0);
  const catchUpInFlightRef = useRef(false);
  const prevSyncVersionRef = useRef(syncVersion);
  const submitGenRef = useRef(0);
  const submitAbortRef = useRef<AbortController | null>(null);
  const activeTokenRef = useRef<string | null>(token);
  const activeMatchRef = useRef(matchId);
  activeTokenRef.current = isAuthenticated ? token : null;
  activeMatchRef.current = matchId;

  const codePoints = countCodePoints(draft.trim());
  const rawCodePoints = countCodePoints(draft);

  const clearHistoryRetry = useCallback(() => {
    if (historyRetryTimerRef.current !== null) {
      window.clearTimeout(historyRetryTimerRef.current);
      historyRetryTimerRef.current = null;
    }
  }, []);

  const isNearBottom = useCallback((): boolean => {
    const el = listRef.current;
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_SCROLL_THRESHOLD_PX;
  }, []);

  const scrollToBottom = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setUnreadCount(0);
  }, []);

  const handleLiveChat = useCallback(
    (event: ChatStreamEvent) => {
      if (event.matchId !== activeMatchRef.current) return;
      const incoming: ChatMessageDto = {
        id: event.message.id,
        matchId: event.matchId,
        authorName: event.message.authorName,
        text: event.message.text,
        createdAt: event.message.createdAt,
      };
      const nearBottom = isNearBottom();
      shouldStickBottomRef.current = nearBottom;
      const effectiveCap = nearBottom ? maxFeedCap : Math.max(maxFeedCap, HARD_CHAT_FEED_CAP);
      setMessages((prev) => {
        const next = mergeChatMessages(prev, [incoming], effectiveCap);
        if (!nearBottom && next.length > prev.length) {
          setUnreadCount((c) => c + 1);
        }
        return next;
      });
    },
    [isNearBottom, maxFeedCap],
  );

  useEffect(() => {
    registerChatListener(handleLiveChat);
    return () => {
      registerChatListener(null);
    };
  }, [registerChatListener, handleLiveChat]);

  const loadInitialHistory = useCallback(async () => {
    clearHistoryRetry();
    historyAbortRef.current?.abort();
    const controller = new AbortController();
    historyAbortRef.current = controller;
    const reqId = historyReqIdRef.current + 1;
    historyReqIdRef.current = reqId;

    if (!initialLoadedRef.current) {
      setLoadingInitial(true);
    }
    setHistoryError(null);

    try {
      const res = await fetchChatHistoryRequest(
        matchId,
        { limit: CHAT_PAGE_SIZE },
        undefined,
        controller.signal,
      );
      if (disposedRef.current || reqId !== historyReqIdRef.current) return;

      historyRetryAttemptRef.current = 0;
      initialLoadedRef.current = true;
      latestCursorRef.current = res.latestCursor;
      setHasMore(res.hasMore);
      setNextBeforeCursor(res.nextBeforeCursor);
      setMessages((prev) => mergeChatMessages(prev, res.messages, maxFeedCap));
      setHistoryError(null);
    } catch (err) {
      if (controller.signal.aborted || disposedRef.current || reqId !== historyReqIdRef.current) {
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setHistoryError('Offline — chat will resume when you reconnect.');
        return;
      }
      const delayMs = computeSnapshotRetryPlan(historyRetryAttemptRef.current);
      historyRetryAttemptRef.current += 1;
      setHistoryError(
        `${err instanceof Error ? err.message : 'Unable to load chat'} — retrying in ${Math.round(delayMs / 1000)}s`,
      );
      historyRetryTimerRef.current = window.setTimeout(() => {
        historyRetryTimerRef.current = null;
        if (!disposedRef.current) {
          void loadInitialHistory();
        }
      }, delayMs);
    } finally {
      if (!disposedRef.current && reqId === historyReqIdRef.current) {
        setLoadingInitial(false);
      }
    }
  }, [clearHistoryRetry, matchId, maxFeedCap]);

  useEffect(() => {
    disposedRef.current = false;
    initialLoadedRef.current = false;
    latestCursorRef.current = null;
    historyRetryAttemptRef.current = 0;
    catchUpInFlightRef.current = false;
    submitGenRef.current += 1;
    submitAbortRef.current?.abort();

    setMessages([]);
    setHasMore(false);
    setNextBeforeCursor(null);
    setMaxFeedCap(DEFAULT_CHAT_FEED_LIMIT);
    setUnreadCount(0);
    setSubmitNotice(null);
    setSubmitting(false);

    void loadInitialHistory();

    const onOffline = () => {
      clearHistoryRetry();
      historyAbortRef.current?.abort();
    };
    const onOnline = () => {
      if (disposedRef.current) return;
      historyRetryAttemptRef.current = 0;
      if (!initialLoadedRef.current) {
        void loadInitialHistory();
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);

    return () => {
      disposedRef.current = true;
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      clearHistoryRetry();
      historyAbortRef.current?.abort();
      olderAbortRef.current?.abort();
      submitAbortRef.current?.abort();
    };
  }, [matchId, loadInitialHistory, clearHistoryRetry]);

  useEffect(() => {
    if (syncVersion === prevSyncVersionRef.current) return;
    prevSyncVersionRef.current = syncVersion;

    if (!initialLoadedRef.current) {
      void loadInitialHistory();
      return;
    }
    const afterCursor = latestCursorRef.current;
    if (!afterCursor || catchUpInFlightRef.current) return;

    catchUpInFlightRef.current = true;
    const controller = new AbortController();
    const MAX_CATCHUP_PAGES = 5;
    void (async () => {
      try {
        let cursor: string | null = afterCursor;
        const collected: ChatMessageDto[] = [];
        let latestCursor: string | null = afterCursor;

        for (let page = 0; page < MAX_CATCHUP_PAGES && cursor; page += 1) {
          const res = await fetchChatHistoryRequest(
            matchId,
            { limit: CHAT_PAGE_SIZE, after: cursor },
            undefined,
            controller.signal,
          );
          if (disposedRef.current) return;
          if (res.latestCursor) latestCursor = res.latestCursor;
          if (res.messages.length > 0) collected.push(...res.messages);
          if (!res.hasMore || !res.nextAfterCursor) break;
          cursor = res.nextAfterCursor;
        }

        if (disposedRef.current) return;
        if (latestCursor) latestCursorRef.current = latestCursor;
        if (collected.length > 0) {
          const nearBottom = isNearBottom();
          shouldStickBottomRef.current = nearBottom;
          const effectiveCap = nearBottom ? maxFeedCap : Math.max(maxFeedCap, HARD_CHAT_FEED_CAP);
          setMessages((prev) => mergeChatMessages(prev, collected, effectiveCap));
        }
      } catch {
        // Silent best-effort catch-up.
      } finally {
        catchUpInFlightRef.current = false;
      }
    })();

    return () => {
      controller.abort();
      catchUpInFlightRef.current = false;
    };
  }, [syncVersion, matchId, loadInitialHistory, isNearBottom, maxFeedCap]);

  useEffect(() => {
    if (!isAuthenticated || !token) {
      submitGenRef.current += 1;
      submitAbortRef.current?.abort();
      setSubmitting(false);
      setSubmitNotice(null);
      setRetryAfterSec(0);
    }
  }, [isAuthenticated, token]);

  useEffect(() => {
    if (retryAfterSec <= 0) return;
    const timer = window.setTimeout(() => {
      setRetryAfterSec((s) => {
        const next = Math.max(0, s - 1);
        if (next === 0) {
          setSubmitNotice((prev) =>
            prev?.kind === 'warning' && prev.text.startsWith('Slow down') ? null : prev,
          );
        }
        return next;
      });
    }, 1_000);
    return () => window.clearTimeout(timer);
  }, [retryAfterSec]);

  useEffect(() => {
    if (shouldStickBottomRef.current) {
      scrollToBottom();
    }
  }, [messages.length, scrollToBottom]);

  const handleLoadOlder = async () => {
    if (!nextBeforeCursor || loadingOlder) return;
    const el = listRef.current;
    const prevScrollHeight = el?.scrollHeight ?? 0;
    const prevScrollTop = el?.scrollTop ?? 0;

    olderAbortRef.current?.abort();
    const controller = new AbortController();
    olderAbortRef.current = controller;

    setLoadingOlder(true);
    shouldStickBottomRef.current = false;
    try {
      const res = await fetchChatHistoryRequest(
        matchId,
        { limit: CHAT_PAGE_SIZE, before: nextBeforeCursor },
        undefined,
        controller.signal,
      );
      if (disposedRef.current || controller.signal.aborted || activeMatchRef.current !== matchId) {
        return;
      }

      const raisedCap = Math.min(
        HARD_CHAT_FEED_CAP,
        Math.max(maxFeedCap, messages.length + res.messages.length + 50),
      );
      setMaxFeedCap(raisedCap);
      setHasMore(res.hasMore);
      setNextBeforeCursor(res.nextBeforeCursor);
      setMessages((prev) => mergeChatMessages(prev, res.messages, raisedCap));

      window.requestAnimationFrame(() => {
        if (!listRef.current) return;
        const delta = listRef.current.scrollHeight - prevScrollHeight;
        listRef.current.scrollTop = prevScrollTop + delta;
      });
    } catch (err) {
      if (!controller.signal.aborted && !disposedRef.current) {
        setHistoryError(err instanceof Error ? err.message : 'Unable to load older messages');
      }
    } finally {
      if (!disposedRef.current && olderAbortRef.current === controller) {
        setLoadingOlder(false);
      }
    }
  };

  const submitMessage = async () => {
    if (!isOnline || !isAuthenticated || !token || submitting || retryAfterSec > 0) return;

    const trimmed = draft.trim();
    const len = countCodePoints(trimmed);
    if (len === 0) {
      setSubmitNotice({ kind: 'error', text: 'Please type a message before sending.' });
      return;
    }
    if (len > MAX_CHAT_MESSAGE_CODE_POINTS) {
      setSubmitNotice({
        kind: 'error',
        text: `Message must not exceed ${MAX_CHAT_MESSAGE_CODE_POINTS} characters.`,
      });
      return;
    }

    const myGen = submitGenRef.current + 1;
    submitGenRef.current = myGen;
    const myToken = token;
    const myMatchId = matchId;
    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;

    setSubmitting(true);
    setSubmitNotice(null);

    try {
      const saved = await postChatMessageRequest(
        myMatchId,
        myToken,
        trimmed,
        undefined,
        controller.signal,
      );
      if (
        disposedRef.current ||
        submitGenRef.current !== myGen ||
        activeTokenRef.current !== myToken ||
        activeMatchRef.current !== myMatchId
      ) {
        return;
      }

      setDraft('');
      shouldStickBottomRef.current = true;
      setMessages((prev) => mergeChatMessages(prev, [saved], maxFeedCap));
      setSubmitNotice({ kind: 'ok', text: 'Message posted.' });
    } catch (err) {
      if (
        controller.signal.aborted ||
        disposedRef.current ||
        submitGenRef.current !== myGen ||
        activeTokenRef.current !== myToken ||
        activeMatchRef.current !== myMatchId
      ) {
        return;
      }

      if (err instanceof ChatApiError) {
        if (err.status === 429) {
          const wait = err.retryAfterSec ?? 10;
          setRetryAfterSec(wait);
          setSubmitNotice({
            kind: 'warning',
            text: `Slow down — you can send again in ${wait}s.`,
          });
          return;
        }
        if (err.status === 422) {
          setSubmitNotice({
            kind: 'warning',
            text: 'Message rejected by community moderation. Keep chat respectful and cricket-focused.',
          });
          return;
        }
        if (err.status === 503) {
          setSubmitNotice({
            kind: 'error',
            text: 'Moderation service is temporarily unavailable. Your message was not posted.',
          });
          return;
        }
        setSubmitNotice({ kind: 'error', text: err.message });
        return;
      }

      setSubmitNotice({
        kind: 'error',
        text: 'Network error while sending. Check chat before resending to avoid duplicates.',
      });
    } finally {
      if (submitGenRef.current === myGen) {
        setSubmitting(false);
      }
    }
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitMessage();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submitMessage();
    }
  };

  return (
    <section aria-labelledby="chat-heading" className="kb-card p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--color-border-subtle)] pb-4">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-status-info)]/14 text-[var(--color-status-info)]"
          >
            <ChatIcon className="h-5 w-5" />
          </span>
          <div>
            <h2 id="chat-heading" className="kb-heading-page text-lg sm:text-xl">
              Fan Zone
            </h2>
            <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
              Live cricket discussion · Max 5 messages / 10s
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="sky">
            <ShieldIcon className="h-3 w-3" />
            Moderated
          </Badge>
          {wsStatus && <ConnectionBadge status={wsStatus} />}
        </div>
      </div>

      {/* Community moderation notice */}
      <p className="mt-3 rounded-[var(--radius-control)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-base)]/75 px-3 py-2 text-[11px] text-[var(--color-text-secondary)]">
        Messages are screened by server-side AI moderation before posting. Keep discussion
        respectful and match-focused.
      </p>

      {hasMore && (
        <div className="mt-3 text-center">
          <button
            type="button"
            onClick={() => void handleLoadOlder()}
            disabled={loadingOlder}
            className="kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-surface-hover)] disabled:opacity-60"
          >
            {loadingOlder ? 'Loading older…' : 'Load older messages'}
          </button>
        </div>
      )}

      <div className="relative mt-3">
        <div
          ref={listRef}
          onScroll={() => {
            const near = isNearBottom();
            shouldStickBottomRef.current = near;
            if (near && unreadCount > 0) setUnreadCount(0);
          }}
          role="log"
          aria-live="off"
          aria-label="Fan chat messages"
          className="kb-scrollbar-subtle max-h-[26rem] min-h-40 space-y-2 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-base)]/80 p-3"
        >
          {loadingInitial && messages.length === 0 ? (
            <SkeletonTable rows={4} />
          ) : historyError && messages.length === 0 ? (
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-medium text-[#B71C1C]">
              <span>{historyError}</span>
              <button
                type="button"
                onClick={() => {
                  historyRetryAttemptRef.current = 0;
                  void loadInitialHistory();
                }}
                className="kb-focus rounded border border-[#D32F2F]/40 bg-white px-2.5 py-1 text-xs font-semibold text-[#B71C1C]"
              >
                Retry
              </button>
            </div>
          ) : messages.length === 0 ? (
            <EmptyState
              title="No messages yet"
              description="Cheer on your team or share your take on the match."
            />
          ) : (
            <ul className="space-y-2.5">
              {messages.map((msg) => (
                <li
                  key={msg.id}
                  className="flex items-start gap-2.5 rounded-[var(--radius-control)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-card)] px-3 py-2.5"
                >
                  <span
                    aria-hidden="true"
                    className="mt-0.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--color-bg-surface)] text-[10px] font-bold text-[var(--color-text-primary)] ring-1 ring-[var(--color-border-strong)]/50"
                  >
                    {getUserInitials(msg.authorName)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-[var(--color-accent-primary-text)]">
                        {msg.authorName}
                      </span>
                      <time
                        dateTime={msg.createdAt}
                        className="shrink-0 text-[11px] tabular-nums text-[var(--color-text-secondary)]"
                      >
                        {formatChatTimestamp(msg.createdAt)}
                      </time>
                    </div>
                    <p className="mt-0.5 break-words text-sm leading-snug text-[var(--color-text-primary)]">
                      {msg.text}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>

        {unreadCount > 0 && (
          <div className="mt-2 flex justify-center">
            <button
              type="button"
              onClick={scrollToBottom}
              className="kb-focus inline-flex min-h-9 items-center gap-1.5 rounded-full border border-[#1866DB]/35 bg-[#EBF3FD] px-3.5 py-1 text-xs font-semibold text-[#1450B0]"
            >
              <ArrowDownIcon className="h-3.5 w-3.5" />
              {unreadCount} new message{unreadCount === 1 ? '' : 's'} — jump to latest
            </button>
          </div>
        )}
      </div>

      {historyError && messages.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-status-warning-text)]">
          <span>{historyError}</span>
          <button
            type="button"
            onClick={() => {
              historyRetryAttemptRef.current = 0;
              void loadInitialHistory();
            }}
            className="kb-focus underline hover:text-[var(--color-text-primary)]"
          >
            Retry
          </button>
        </div>
      )}

      {!isOnline && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 rounded-[var(--radius-control)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-3 py-2 text-xs text-[var(--color-status-warning-text)]"
        >
          Fan Zone posting is disabled while offline. Messages are not queued.
        </p>
      )}

      {!isAuthenticated ? (
        <div className="kb-card-muted mt-4 flex flex-wrap items-center justify-between gap-3 p-4">
          <p className="text-sm text-[var(--color-text-secondary)]">
            Sign in to join the live Fan Zone discussion.
          </p>
          <div className="flex flex-wrap gap-2">
            <Link
              to="/login"
              className="kb-focus inline-flex min-h-11 items-center rounded-[var(--radius-control)] bg-[var(--color-accent-primary)] px-4 py-2 text-xs font-semibold text-[var(--color-text-on-accent)] hover:bg-[var(--color-accent-primary-hover)]"
            >
              Sign in
            </Link>
            <Link
              to="/signup"
              className="kb-focus inline-flex min-h-11 items-center rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-4 py-2 text-xs font-semibold text-[var(--color-text-primary)]"
            >
              Sign up
            </Link>
          </div>
        </div>
      ) : (
        <form onSubmit={handleFormSubmit} className="mt-4 space-y-2">
          <label
            htmlFor="fan-chat-input"
            className="block text-xs font-semibold text-[var(--color-text-primary)]"
          >
            Send a message
          </label>
          <textarea
            id="fan-chat-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            rows={2}
            disabled={submitting || !isOnline}
            placeholder={
              !isOnline
                ? 'Offline — reconnect to send chat messages'
                : 'Share your cricket take (Enter to send, Shift+Enter for new line)…'
            }
            aria-describedby="fan-chat-counter fan-chat-status"
            className="kb-focus w-full resize-none rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-3.5 py-2.5 text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)]/70 focus:border-[var(--color-accent-primary)] disabled:opacity-60"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              id="fan-chat-counter"
              className={
                rawCodePoints > MAX_CHAT_MESSAGE_CODE_POINTS
                  ? 'text-xs font-semibold tabular-nums text-[#B71C1C]'
                  : 'text-xs tabular-nums text-[var(--color-text-secondary)]'
              }
            >
              {rawCodePoints} / {MAX_CHAT_MESSAGE_CODE_POINTS}
            </span>
            <button
              type="submit"
              disabled={
                !isOnline ||
                submitting ||
                retryAfterSec > 0 ||
                codePoints === 0 ||
                codePoints > MAX_CHAT_MESSAGE_CODE_POINTS
              }
              className="kb-focus inline-flex min-h-11 items-center rounded-[var(--radius-control)] bg-[var(--color-accent-primary)] px-5 py-2 text-xs font-bold text-[var(--color-text-on-accent)] hover:bg-[var(--color-accent-primary-hover)] disabled:cursor-not-allowed disabled:opacity-55"
            >
              {!isOnline
                ? 'Offline'
                : submitting
                  ? 'Checking & sending…'
                  : retryAfterSec > 0
                    ? `Wait ${retryAfterSec}s`
                    : 'Send'}
            </button>
          </div>

          <div id="fan-chat-status" role="status" aria-live="polite" className="min-h-4">
            {submitNotice && (
              <p
                className={
                  submitNotice.kind === 'ok'
                    ? 'text-xs font-medium text-[var(--color-accent-primary-text)]'
                    : submitNotice.kind === 'warning'
                      ? 'text-xs font-medium text-[var(--color-status-warning-text)]'
                      : 'text-xs font-medium text-[#B71C1C]'
                }
              >
                {submitNotice.kind === 'warning' && retryAfterSec > 0
                  ? `Rate limit reached — please wait ${retryAfterSec}s before sending again.`
                  : submitNotice.text}
              </p>
            )}
          </div>
        </form>
      )}
    </section>
  );
}
