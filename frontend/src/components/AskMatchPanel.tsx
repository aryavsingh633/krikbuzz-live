import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AskApiError,
  askMatchRequest,
  MAX_ASK_QUESTION_LENGTH,
  MIN_ASK_QUESTION_LENGTH,
  type AskMatchResponse,
} from '../api/ask';
import { useAuth } from '../context/AuthContext';
import { useOnlineStatus } from '../hooks/useOnlineStatus';
import { useSpeechRecognition } from '../hooks/useSpeechRecognition';
import { useSpeechSynthesis } from '../hooks/useSpeechSynthesis';
import { getAskAvailability } from '../lib/pwa';
import {
  DEFAULT_SPEECH_LANG,
  SUPPORTED_SPEECH_LANGUAGES,
  type SpeechRecognitionLanguage,
} from '../lib/speech';
import type { ConnectionStatus } from '../types/realtime';
import { MicIcon, SparklesIcon, StopSquareIcon, VolumeUpIcon } from './Icons';
import { Badge, StatusIndicator } from './ui';

export interface AskMatchPanelProps {
  matchId: string;
  /** False when another app tab is selected so active voice input and TTS stop immediately. */
  active?: boolean;
  /** Live stream status from `useMatchStream` so backend/offline states disable Ask accurately. */
  streamStatus?: ConnectionStatus;
  /** True when `useMatchStream` fell back to cached snapshot because HTTP backend is unreachable. */
  isFromCache?: boolean;
  /** True when match snapshot metadata is loaded. */
  hasMatchData?: boolean;
  /** Active innings number (1 or 2) used solely to hide RRR suggestion during innings 1. */
  currentInningsNumber?: number | null;
}

interface AskHistoryItem {
  id: string;
  question: string;
  response: AskMatchResponse;
}

const BASE_SUGGESTED_QUESTIONS = [
  'What is the current score?',
  'Who is the top scorer?',
  'Who is the top wicket taker?',
  'What happened in the last over?',
] as const;

const CHASE_SUGGESTED_QUESTION = 'What is the required run rate?' as const;
const MAX_HISTORY_ITEMS = 10;

function isNavigatorOnlineNow(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

function isDocumentVisibleNow(): boolean {
  return typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
}

/**
 * Pure helper returning verified Ask prompt chips adapted to the current innings.
 * Hides "required run rate" during first innings when no target exists.
 */
export function getSuggestedAskQuestions(currentInningsNumber: number | null | undefined): string[] {
  if (currentInningsNumber === 1) {
    return [...BASE_SUGGESTED_QUESTIONS];
  }
  return [...BASE_SUGGESTED_QUESTIONS, CHASE_SUGGESTED_QUESTION];
}

/**
 * Public grounded "Ask the Match" AI analyst panel with native voice input & playback:
 * - Posts confirmed questions exclusively to POST /api/matches/:id/ask (zero fake stats).
 * - Voice input uses native SpeechRecognition / webkitSpeechRecognition only on explicit click.
 * - Final transcripts populate the editable question input and NEVER auto-submit.
 * - Audio is never recorded, uploaded, or stored on Krikbuzz servers.
 * - Playback uses native SpeechSynthesis strictly on explicit click (single active utterance).
 * - Cancels voice & TTS immediately when switching tabs, hiding document, going offline, or logging out.
 */
export function AskMatchPanel({
  matchId,
  active = true,
  streamStatus,
  isFromCache = false,
  hasMatchData = true,
  currentInningsNumber = null,
}: AskMatchPanelProps) {
  const isOnline = useOnlineStatus();
  const { user } = useAuth();
  const authIdentity = user?.id ?? null;

  const availability = getAskAvailability({
    isOnline,
    streamStatus,
    isFromCache,
    hasMatchData,
  });

  const suggestedQuestions = useMemo(
    () => getSuggestedAskQuestions(currentInningsNumber),
    [currentInningsNumber],
  );

  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState(0);
  const [history, setHistory] = useState<AskHistoryItem[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [speechLang, setSpeechLang] = useState<SpeechRecognitionLanguage>(DEFAULT_SPEECH_LANG);

  const genRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeMatchRef = useRef(matchId);
  const activeRef = useRef(active);
  const canUseVoiceRef = useRef(availability.canUseVoice);
  const canSubmitAskRef = useRef(availability.canSubmitAsk);
  const prevAuthRef = useRef<string | null>(authIdentity);
  const copyTimerRef = useRef<number | null>(null);

  activeMatchRef.current = matchId;
  activeRef.current = active;
  canUseVoiceRef.current = availability.canUseVoice;
  canSubmitAskRef.current = availability.canSubmitAsk;

  const handleFinalTranscript = useCallback((transcript: string) => {
    // Discard late transcripts if panel became inactive, hidden, offline, or backend-unavailable.
    if (
      !activeRef.current ||
      !canUseVoiceRef.current ||
      !isNavigatorOnlineNow() ||
      !isDocumentVisibleNow()
    ) {
      return;
    }
    const cleaned = transcript.trim();
    if (!cleaned) return;
    // Populate the editable input for review — never auto-submit speech transcripts.
    setQuestion(cleaned);
    setError(null);
  }, []);

  const speech = useSpeechRecognition({
    language: speechLang,
    enabled: availability.canUseVoice && active,
    onFinalTranscript: handleFinalTranscript,
  });

  const tts = useSpeechSynthesis();

  const isListeningOrActive =
    speech.state === 'requesting-permission' ||
    speech.state === 'listening' ||
    speech.state === 'processing';

  const cancelVoiceRef = useRef(speech.cancel);
  const stopTtsRef = useRef(tts.stop);
  cancelVoiceRef.current = speech.cancel;
  stopTtsRef.current = tts.stop;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  // Reset Ask state and cancel any active voice/playback when changing matches.
  useEffect(() => {
    genRef.current += 1;
    abortRef.current?.abort();
    cancelVoiceRef.current();
    stopTtsRef.current();
    setLoading(false);
    setError(null);
    setRetryAfterSec(0);
    setHistory([]);
    setCopiedId(null);
    return () => {
      genRef.current += 1;
      abortRef.current?.abort();
      cancelVoiceRef.current();
      stopTtsRef.current();
    };
  }, [matchId]);

  // Stop voice input and speech playback when switching away from Ask, going offline, or losing backend.
  useEffect(() => {
    if (!active || !availability.canUseVoice) {
      cancelVoiceRef.current();
      stopTtsRef.current();
    }
  }, [active, availability.canUseVoice]);

  // Stop voice input and speech playback immediately on logout or account switch.
  useEffect(() => {
    if (prevAuthRef.current !== authIdentity && prevAuthRef.current !== null) {
      cancelVoiceRef.current();
      stopTtsRef.current();
    }
    prevAuthRef.current = authIdentity;
  }, [authIdentity]);

  useEffect(() => {
    if (retryAfterSec <= 0) return;
    const t = window.setTimeout(() => {
      setRetryAfterSec((s) => Math.max(0, s - 1));
    }, 1_000);
    return () => window.clearTimeout(t);
  }, [retryAfterSec]);

  const canSubmitNow = (): boolean =>
    canSubmitAskRef.current && isNavigatorOnlineNow() && activeRef.current;

  const submitQuestion = async (rawQuestion: string) => {
    const trimmed = rawQuestion.trim();
    const len = Array.from(trimmed).length;
    if (!canSubmitNow() || loading || retryAfterSec > 0) {
      if (!canSubmitAskRef.current || !isNavigatorOnlineNow()) {
        setError(
          availability.message ?? 'You are offline. Reconnect before submitting your question.',
        );
      }
      return;
    }
    if (len < MIN_ASK_QUESTION_LENGTH || len > MAX_ASK_QUESTION_LENGTH) {
      setError(`Question must be ${MIN_ASK_QUESTION_LENGTH}–${MAX_ASK_QUESTION_LENGTH} characters.`);
      return;
    }

    if (isListeningOrActive) {
      speech.cancel();
    }

    const myGen = genRef.current + 1;
    genRef.current = myGen;
    const myMatchId = matchId;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);

    try {
      const response = await askMatchRequest(myMatchId, trimmed, undefined, controller.signal);
      if (genRef.current !== myGen || activeMatchRef.current !== myMatchId) return;
      setQuestion('');
      speech.reset();
      setHistory((prev) =>
        [{ id: `${Date.now()}-${myGen}`, question: trimmed, response }, ...prev].slice(
          0,
          MAX_HISTORY_ITEMS,
        ),
      );
    } catch (err) {
      if (
        controller.signal.aborted ||
        genRef.current !== myGen ||
        activeMatchRef.current !== myMatchId
      ) {
        return;
      }
      if (err instanceof AskApiError) {
        if (err.status === 429) {
          const wait = err.retryAfterSec ?? 10;
          setRetryAfterSec(wait);
          setError(`Too many questions — please wait ${wait}s before asking again.`);
          return;
        }
        if (err.status === 503) {
          setError('Ask the Match is temporarily unavailable. Please try again shortly.');
          return;
        }
        setError(err.message);
        return;
      }
      setError(
        isNavigatorOnlineNow()
          ? 'Network error while asking question. Your text is saved — please try again.'
          : 'Connection lost while asking question. Your text is saved — reconnect and try again.',
      );
    } finally {
      if (genRef.current === myGen) {
        setLoading(false);
      }
    }
  };

  const handleFormSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmitNow()) {
      setError(
        availability.message ?? 'You are offline. Reconnect before submitting your question.',
      );
      return;
    }
    void submitQuestion(question);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !canSubmitNow()) {
      event.preventDefault();
      setError(
        availability.message ?? 'You are offline. Reconnect before submitting your question.',
      );
    }
  };

  const handleMicToggle = () => {
    if (isListeningOrActive) {
      speech.stop();
      return;
    }
    if (
      !activeRef.current ||
      !canUseVoiceRef.current ||
      !isNavigatorOnlineNow() ||
      !isDocumentVisibleNow() ||
      loading ||
      !speech.supported
    ) {
      if (!canUseVoiceRef.current || !isNavigatorOnlineNow()) {
        setError(availability.message ?? 'Voice input is disabled while offline.');
      }
      return;
    }
    tts.stop();
    setError(null);
    speech.start();
  };

  const handleListenToggle = (item: AskHistoryItem) => {
    if (!tts.supported) return;
    if (tts.speakingId === item.id) {
      tts.stop();
      return;
    }
    if (isListeningOrActive) {
      speech.cancel();
    }
    tts.speak(item.id, item.response.answer, speechLang);
  };

  const handleCopyAnswer = async (item: AskHistoryItem) => {
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return;
    try {
      await navigator.clipboard.writeText(item.response.answer);
      setCopiedId(item.id);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 2_000);
    } catch {
      // Ignore clipboard permission failures gracefully.
    }
  };

  const questionLength = Array.from(question.trim()).length;
  const questionTooLong = questionLength > MAX_ASK_QUESTION_LENGTH;
  const controlsUnavailable = !availability.canSubmitAsk;
  const voiceUnavailable = !availability.canUseVoice;

  return (
    <section aria-labelledby="ask-heading" className="kb-card-ai p-5 sm:p-6">
      {/* Krikbuzz AI analyst identity header */}
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--color-accent-ai)]/25 pb-4">
        <div className="flex items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-control)] border border-[var(--color-accent-ai)]/40 bg-[var(--color-accent-ai)]/16 text-[var(--color-accent-ai)]"
          >
            <SparklesIcon className="h-5 w-5" />
          </span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="ask-heading" className="kb-heading-page text-lg sm:text-xl">
                Ask the Match
              </h2>
              <Badge tone="ai">Krikbuzz AI</Badge>
            </div>
            <p className="mt-0.5 text-xs text-[var(--color-text-secondary)]">
              Answers are grounded in available persisted match statistics — unsupported questions are declined.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {speech.supported && (
            <div className="flex items-center gap-2">
              <label
                htmlFor="ask-speech-lang"
                className="text-[11px] font-medium text-[var(--color-text-secondary)]"
              >
                Voice
              </label>
              <select
                id="ask-speech-lang"
                value={speechLang}
                disabled={voiceUnavailable || isListeningOrActive}
                onChange={(e) => {
                  const next = e.target.value as SpeechRecognitionLanguage;
                  setSpeechLang(next);
                  speech.setLanguage(next);
                }}
                className="kb-focus min-h-9 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-2.5 py-1 text-xs text-[var(--color-text-primary)] disabled:opacity-50"
              >
                {SUPPORTED_SPEECH_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </div>
          )}
          <StatusIndicator
            kind={
              availability.reason === 'browser-offline'
                ? 'offline'
                : availability.reason === 'backend-unavailable'
                  ? 'error'
                  : 'ai'
            }
            label={
              availability.reason === 'browser-offline'
                ? 'Offline'
                : availability.reason === 'backend-unavailable'
                  ? 'Unavailable'
                  : 'Ready'
            }
            announce={false}
          />
        </div>
      </div>

      {availability.message && (
        <p
          role="status"
          aria-live="polite"
          className={
            availability.reason === 'ws-disconnected-http-ok'
              ? 'mt-3 rounded-[var(--radius-control)] border border-[var(--color-status-info)]/35 bg-[var(--color-status-info)]/10 px-3 py-2 text-xs text-[#7DD3FC]'
              : 'mt-3 rounded-[var(--radius-control)] border border-[var(--color-status-warning)]/35 bg-[var(--color-status-warning)]/10 px-3 py-2 text-xs text-[var(--color-status-warning-text)]'
          }
        >
          {availability.message}
        </p>
      )}

      {!speech.supported && !controlsUnavailable && (
        <p className="mt-3 rounded-[var(--radius-control)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-base)]/75 px-3 py-2 text-xs text-[var(--color-text-secondary)]">
          Voice input is not supported in this browser (try recent Chrome, Edge, or Safari over
          HTTPS). Typed questions work normally.
        </p>
      )}

      {/* Suggested questions (explicit user click only) */}
      <div className="mt-4 space-y-1.5">
        <p className="kb-label">Suggested Questions</p>
        <div className="flex flex-wrap gap-2" aria-label="Suggested questions">
          {suggestedQuestions.map((q) => (
            <button
              key={q}
              type="button"
              disabled={controlsUnavailable || loading || retryAfterSec > 0}
              onClick={() => void submitQuestion(q)}
              className="kb-focus min-h-9 rounded-full border border-[var(--color-accent-ai)]/35 bg-[var(--color-bg-base)]/80 px-3 py-1.5 text-xs font-medium text-[var(--color-text-primary)] hover:border-[var(--color-accent-ai)]/70 hover:bg-[var(--color-accent-ai)]/12 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {q}
            </button>
          ))}
        </div>
      </div>

      {/* Question composer */}
      <form
        onSubmit={handleFormSubmit}
        className="mt-4 flex flex-wrap items-center gap-2 sm:flex-nowrap"
      >
        <label htmlFor="ask-match-input" className="sr-only">
          Ask a question about this match
        </label>
        <input
          id="ask-match-input"
          type="text"
          value={question}
          onChange={(e) => {
            setQuestion(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={handleInputKeyDown}
          disabled={loading}
          placeholder={
            availability.reason === 'browser-offline'
              ? 'Offline — your text is kept until you reconnect'
              : availability.reason === 'backend-unavailable'
                ? 'Backend unavailable — reconnect to submit'
                : isListeningOrActive
                  ? 'Listening… your transcript will appear here'
                  : 'Ask about score, top scorer, wickets, last over…'
          }
          aria-describedby={questionTooLong ? 'ask-length-warning' : undefined}
          className="kb-focus min-h-11 min-w-0 flex-1 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-base)] px-3.5 py-2 text-sm text-[var(--color-text-primary)] placeholder:text-[var(--color-text-secondary)]/70 focus:border-[var(--color-accent-ai)] disabled:opacity-60"
        />

        <div className="flex shrink-0 items-center gap-2">
          {speech.supported && (
            <button
              type="button"
              onClick={handleMicToggle}
              disabled={voiceUnavailable || loading}
              aria-pressed={isListeningOrActive}
              aria-label={isListeningOrActive ? 'Stop listening' : 'Start voice question'}
              title={
                voiceUnavailable
                  ? availability.message ?? 'Voice input unavailable'
                  : isListeningOrActive
                    ? 'Stop listening'
                    : 'Speak your question'
              }
              className={
                isListeningOrActive
                  ? 'kb-focus inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-[var(--radius-control)] border border-[#D32F2F]/50 bg-[#FDECEC] px-3 text-xs font-semibold text-[#B71C1C] hover:bg-[#FEE2E2] disabled:cursor-not-allowed disabled:opacity-50'
                  : 'kb-focus inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-3 text-xs font-semibold text-[var(--color-text-primary)] hover:border-[var(--color-accent-ai)]/55 disabled:cursor-not-allowed disabled:opacity-50'
              }
            >
              {isListeningOrActive ? (
                <>
                  <StopSquareIcon className="h-3.5 w-3.5 text-[#D32F2F]" />
                  <span className="hidden sm:inline">Stop</span>
                </>
              ) : (
                <>
                  <MicIcon className="h-4 w-4 text-[var(--color-accent-ai)]" />
                  <span className="hidden sm:inline">Voice</span>
                </>
              )}
            </button>
          )}

          <button
            type="submit"
            disabled={
              controlsUnavailable ||
              loading ||
              retryAfterSec > 0 ||
              questionLength < MIN_ASK_QUESTION_LENGTH ||
              questionTooLong
            }
            className="kb-focus inline-flex min-h-11 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[#7C3AED] px-5 text-xs font-bold text-white hover:bg-[#6D28D9] disabled:cursor-not-allowed disabled:opacity-55"
          >
            {availability.reason === 'browser-offline'
              ? 'Offline'
              : availability.reason === 'backend-unavailable'
                ? 'Unavailable'
                : loading
                  ? 'Checking stats…'
                  : retryAfterSec > 0
                    ? `Wait ${retryAfterSec}s`
                    : 'Ask'}
          </button>
        </div>
      </form>

      {questionTooLong && (
        <p id="ask-length-warning" className="mt-1.5 text-xs text-[var(--color-status-warning-text)]">
          Question is {questionLength}/{MAX_ASK_QUESTION_LENGTH} characters. Shorten it before
          submitting.
        </p>
      )}

      {/* Voice recognition live status card */}
      {speech.supported &&
        (speech.state === 'requesting-permission' ||
          speech.state === 'listening' ||
          speech.state === 'processing' ||
          speech.state === 'completed' ||
          speech.state === 'error') && (
          <div
            role="status"
            aria-live="polite"
            className={
              speech.state === 'error'
                ? 'mt-3 rounded-[var(--radius-control)] border border-[#D32F2F]/40 bg-[#FDECEC] p-3 text-xs text-[#B71C1C]'
                : speech.state === 'listening'
                  ? 'mt-3 rounded-[var(--radius-control)] border border-[#7C3AED]/40 bg-[#F3EFFE] p-3 text-xs text-[#5B21B6]'
                  : 'mt-3 rounded-[var(--radius-control)] border border-[var(--color-border-default)] bg-[#F5F5F5] p-3 text-xs text-[var(--color-text-primary)]'
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2 font-medium">
                {speech.state === 'listening' && (
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0 rounded-full bg-[var(--color-accent-live)] animate-pulse"
                  />
                )}
                <span>
                  {speech.state === 'requesting-permission'
                    ? 'Requesting microphone permission…'
                    : speech.state === 'listening'
                      ? `Listening (${speechLang}) — max 30s`
                      : speech.state === 'processing'
                        ? 'Finalizing transcript…'
                        : speech.state === 'completed'
                          ? 'Transcript ready — review or edit above, then click Ask.'
                          : speech.error ?? 'Voice input error.'}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {isListeningOrActive && (
                  <>
                    <button
                      type="button"
                      onClick={() => speech.stop()}
                      className="kb-focus min-h-8 rounded border border-[#7C3AED]/40 bg-[#F3EFFE] px-2.5 py-1 text-[11px] font-semibold text-[#5B21B6]"
                    >
                      Stop Listening
                    </button>
                    <button
                      type="button"
                      onClick={() => speech.cancel()}
                      className="kb-focus min-h-8 rounded border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-1 text-[11px] font-semibold text-[var(--color-text-primary)]"
                    >
                      Cancel
                    </button>
                  </>
                )}
                {speech.state === 'completed' && (
                  <button
                    type="button"
                    onClick={() => speech.reset()}
                    className="kb-focus min-h-8 rounded border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2 py-0.5 text-[11px] text-[var(--color-text-primary)]"
                  >
                    Dismiss
                  </button>
                )}
              </div>
            </div>

            {speech.interimTranscript && (
              <p className="mt-2 rounded border border-[var(--color-accent-ai)]/30 bg-[var(--color-bg-base)] px-2.5 py-1.5 text-sm text-[var(--color-text-primary)]">
                <span className="mr-1.5 text-[11px] uppercase tracking-wider text-[var(--color-accent-ai-text)]">
                  Hearing:
                </span>
                {speech.interimTranscript}
              </p>
            )}

            {speech.state === 'completed' && speech.finalTranscript && (
              <p className="mt-1.5 text-[11px] text-[var(--color-text-secondary)]">
                Captured: <span className="text-[var(--color-text-primary)]">{speech.finalTranscript}</span>
              </p>
            )}
          </div>
        )}

      {speech.supported && (
        <p className="mt-2 text-[11px] text-[var(--color-text-secondary)]">
          Voice recognition runs in your browser (English locales). Audio is never uploaded or stored
          by Krikbuzz servers — only your confirmed text question is submitted.
        </p>
      )}

      <div role="status" aria-live="polite" className="mt-2 min-h-4">
        {error && <p className="text-xs text-[var(--color-status-warning-text)]">{error}</p>}
        {!error && tts.error && (
          <p className="text-xs text-[var(--color-status-warning-text)]">{tts.error}</p>
        )}
      </div>

      {/* Q&A response cards (plain text only, zero dangerouslySetInnerHTML) */}
      {history.length === 0 ? (
        <div className="kb-card-muted mt-3 px-4 py-6 text-center">
          <p className="text-sm font-semibold text-[var(--color-text-primary)]">
            Ask a question to inspect live match numbers
          </p>
          <p className="mt-1 text-xs text-[var(--color-text-secondary)]">
            Select a suggested prompt above or type your own question about this match.
          </p>
        </div>
      ) : (
        <ul className="mt-3 space-y-3" aria-label="Recent answers">
          {history.map((item) => {
            const isSpeakingThis = tts.speakingId === item.id;
            const isCopied = copiedId === item.id;
            return (
              <li key={item.id} className="space-y-2">
                <div className="rounded-[var(--radius-control)] border border-[var(--color-border-subtle)] bg-[var(--color-bg-surface)]/55 px-3.5 py-2.5">
                  <p className="kb-label mb-1">Your Question</p>
                  <p className="break-words text-sm text-[var(--color-text-primary)]">
                    {item.question}
                  </p>
                </div>

                <div
                  className={`kb-anim-ai-enter rounded-[var(--radius-control)] border px-3.5 py-3 ${
                    item.response.grounded
                      ? 'border-[#7C3AED]/30 bg-white'
                      : 'border-[#D97706]/40 bg-[#FEF3C7]/45'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Badge tone={item.response.grounded ? 'ai' : 'amber'}>
                      {item.response.grounded ? 'Grounded Answer' : 'Unsupported / Refused'}
                    </Badge>
                    <span className="font-mono text-[11px] text-[var(--color-text-secondary)] tabular-nums">
                      Cycle #{item.response.snapshot.cycleNumber}
                      {item.response.snapshot.innings !== null
                        ? ` · Inn ${item.response.snapshot.innings}`
                        : ''}{' '}
                      · Seq #{item.response.snapshot.lastSeq}
                    </span>
                  </div>

                  <p className="mt-2 break-words text-sm leading-relaxed text-[var(--color-text-primary)]">
                    {item.response.answer}
                  </p>

                  <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--color-border-subtle)] pt-2.5">
                    <button
                      type="button"
                      onClick={() => void handleCopyAnswer(item)}
                      className="kb-focus inline-flex min-h-8 items-center rounded-md border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:border-[var(--color-accent-ai)]/50"
                    >
                      {isCopied ? 'Copied' : 'Copy answer'}
                    </button>

                    {tts.supported && (
                      <button
                        type="button"
                        onClick={() => handleListenToggle(item)}
                        aria-pressed={isSpeakingThis}
                        aria-label={
                          isSpeakingThis ? 'Stop reading answer aloud' : 'Read answer aloud'
                        }
                        className={
                          isSpeakingThis
                            ? 'kb-focus inline-flex min-h-8 items-center gap-1.5 rounded-md border border-[#7C3AED]/50 bg-[#F3EFFE] px-2.5 py-1 text-[11px] font-semibold text-[#5B21B6]'
                            : 'kb-focus inline-flex min-h-8 items-center gap-1.5 rounded-md border border-[var(--color-border-default)] bg-[var(--color-bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:border-[var(--color-accent-ai)]/50'
                        }
                      >
                        {isSpeakingThis ? (
                          <>
                            <StopSquareIcon className="h-3 w-3 text-[#6D28D9]" />
                            <span>Stop reading</span>
                          </>
                        ) : (
                          <>
                            <VolumeUpIcon className="h-3.5 w-3.5 text-[var(--color-accent-ai)]" />
                            <span>Read aloud</span>
                          </>
                        )}
                      </button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
