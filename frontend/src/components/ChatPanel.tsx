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
import {
  computeSnapshotRetryPlan,
  DEFAULT_CHAT_FEED_LIMIT,
  HARD_CHAT_FEED_CAP,
  mergeChatMessages,
} from '../services/websocket';
import type { ChatMessageDto, ChatStreamEvent } from '../types/realtime';

export interface ChatPanelProps {
  matchId: string;
  /** Incremented whenever the match WebSocket completes a connect/reconnect handshake. */
  syncVersion: number;
  /** Registers this panel's live WebSocket chat message handler without tearing down WS. */
  registerChatListener: (listener: ((event: ChatStreamEvent) => void) | null) => void;
}

const CHAT_PAGE_SIZE = 50;
const BOTTOM_SCROLL_THRESHOLD_PX = 80;

function formatChatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Functional realtime Fan Chat panel:
 * - Loads initial history via GET /api/matches/:id/chat with bounded exponential backoff retry.
 * - Merges live WebSocket chat events concurrently with history/catch-up deduplicated by ID.
 * - Supports loading older pages while preserving reader scroll position.
 * - Never forces scroll-to-bottom while a user is reading older messages.
 * - Renders strictly plain React text (zero dangerouslySetInnerHTML).
 * - Never automatically retries POST after ambiguous network errors (prevents duplicate posts).
 * - Invalidates pending authenticated submissions cleanly on logout or match change.
 */
export function ChatPanel({ matchId, syncVersion, registerChatListener }: ChatPanelProps) {
  const { token, isAuthenticated } = useAuth();
  const isOnline = useOnlineStatus();
  const [messages, setMessages] = useState<ChatMessageDto[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [nextBeforeCursor, setNextBeforeCursor] = useState<string | null>(null);
  const [loadingInitial, setLoadingInitial] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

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
  }, []);

  // Live WebSocket chat messages merge monotonically without disturbing older-page readers.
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
      // Preserve messages while a user is reading older history scrolled away from the bottom.
      const effectiveCap = nearBottom ? maxFeedCap : Math.max(maxFeedCap, HARD_CHAT_FEED_CAP);
      setMessages((prev) => mergeChatMessages(prev, [incoming], effectiveCap));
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

  // Reset per-match state and load recent approved chat history on mount / match change.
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

  // Bounded reconnect catch-up (runs only on WS `connected` bumps, never on every ball).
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

        // Loop bounded catch-up pages so >50 missed messages during an outage recover cleanly.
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
        // Silent best-effort catch-up; user can also click Retry if history is unreachable.
      } finally {
        catchUpInFlightRef.current = false;
      }
    })();

    return () => {
      controller.abort();
      catchUpInFlightRef.current = false;
    };
  }, [syncVersion, matchId, loadInitialHistory, isNearBottom, maxFeedCap]);

  // Logout immediately clears authenticated submission state and invalidates in-flight POSTs.
  useEffect(() => {
    if (!isAuthenticated || !token) {
      submitGenRef.current += 1;
      submitAbortRef.current?.abort();
      setSubmitting(false);
      setSubmitNotice(null);
      setRetryAfterSec(0);
    }
  }, [isAuthenticated, token]);

  // Live Retry-After countdown timer for HTTP 429 chat rate limits.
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

  // Stick to bottom only when already near bottom (or after the user's own send).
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
        {
          limit: CHAT_PAGE_SIZE,
          before: nextBeforeCursor,
        },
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

      // Restore scroll offset after prepending older messages so reading position stays put.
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
      // Single explicit POST (never auto-retried on network failure to prevent duplicate messages).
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
            text: 'Message blocked by AI moderation. Keep chat respectful and cricket-focused.',
          });
          return;
        }
        if (err.status === 503) {
          setSubmitNotice({
            kind: 'error',
            text: 'AI moderation is temporarily unavailable. Your message was not posted.',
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
    <section
      aria-labelledby="chat-heading"
      className="kb-card p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-pitch-800/90 pb-3">
        <div>
          <h2 id="chat-heading" className="text-sm font-semibold tracking-wide text-slate-100">
            Fan Chat
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            AI-moderated live discussion · Max 5 messages / 10s
          </p>
        </div>
      </div>

      {hasMore && (
        <div className="mt-3 text-center">
          <button
            type="button"
            onClick={() => void handleLoadOlder()}
            disabled={loadingOlder}
            className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 focus-visible:outline-2 focus-visible:outline-emerald-400 disabled:opacity-60"
          >
            {loadingOlder ? 'Loading older…' : 'Load older messages'}
          </button>
        </div>
      )}

      <div
        ref={listRef}
        onScroll={() => {
          shouldStickBottomRef.current = isNearBottom();
        }}
        role="log"
        aria-live="polite"
        aria-relevant="additions"
        aria-label="Fan chat messages"
        className="mt-3 max-h-72 space-y-2 overflow-y-auto rounded-lg border border-slate-800 bg-slate-950/60 p-3"
      >
        {loadingInitial && messages.length === 0 ? (
          <p className="text-sm text-slate-400">Loading recent fan chat…</p>
        ) : historyError && messages.length === 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-rose-300">
            <span>{historyError}</span>
            <button
              type="button"
              onClick={() => {
                historyRetryAttemptRef.current = 0;
                void loadInitialHistory();
              }}
              className="rounded border border-rose-400/40 px-2.5 py-1 text-xs font-medium text-rose-200 hover:bg-rose-500/10 focus-visible:outline-2 focus-visible:outline-emerald-400"
            >
              Retry
            </button>
          </div>
        ) : messages.length === 0 ? (
          <p className="text-sm text-slate-400">
            No messages yet. Cheer on your team or share your take on the match!
          </p>
        ) : (
          <ul className="space-y-2.5">
            {messages.map((msg) => (
              <li
                key={msg.id}
                className="rounded-lg border border-slate-800/80 bg-slate-900/70 px-3 py-2"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-xs font-semibold text-emerald-300">{msg.authorName}</span>
                  <time
                    dateTime={msg.createdAt}
                    className="text-[11px] tabular-nums text-slate-500"
                  >
                    {formatChatTimestamp(msg.createdAt)}
                  </time>
                </div>
                <p className="mt-1 break-words text-sm text-slate-100">{msg.text}</p>
              </li>
            ))}
          </ul>
        )}
      </div>

      {historyError && messages.length > 0 && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-200">
          <span>{historyError}</span>
          <button
            type="button"
            onClick={() => {
              historyRetryAttemptRef.current = 0;
              void loadInitialHistory();
            }}
            className="underline hover:text-white focus-visible:outline-2 focus-visible:outline-emerald-400"
          >
            Retry
          </button>
        </div>
      )}

      {!isOnline && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
        >
          Fan chat is disabled while offline. Messages are not queued in the background.
        </p>
      )}

      {!isAuthenticated ? (
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/60 p-3.5">
          <p className="text-sm text-slate-300">Sign in to join the live fan chat.</p>
          <Link
            to="/login"
            className="rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-400"
          >
            Sign in
          </Link>
        </div>
      ) : (
        <form onSubmit={handleFormSubmit} className="mt-4 space-y-2">
          <label htmlFor="fan-chat-input" className="block text-xs font-medium text-slate-300">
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
                : 'Share your cricket take (Press Enter to send)…'
            }
            aria-describedby="fan-chat-counter fan-chat-status"
            className="w-full resize-none rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 focus:outline-none disabled:opacity-60"
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              id="fan-chat-counter"
              className={
                rawCodePoints > MAX_CHAT_MESSAGE_CODE_POINTS
                  ? 'text-xs font-medium tabular-nums text-rose-300'
                  : 'text-xs tabular-nums text-slate-400'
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
              className="rounded-lg bg-emerald-500 px-4 py-1.5 text-xs font-semibold text-slate-950 hover:bg-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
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
                    ? 'text-xs text-emerald-300'
                    : submitNotice.kind === 'warning'
                      ? 'text-xs text-amber-200'
                      : 'text-xs text-rose-300'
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
