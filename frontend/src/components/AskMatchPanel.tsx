import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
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
import { MicIcon, StopSquareIcon, VolumeUpIcon } from './Icons';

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
}

interface AskHistoryItem {
  id: string;
  question: string;
  response: AskMatchResponse;
}

const SUGGESTED_QUESTIONS = [
  'What is the current score?',
  'Who is the top scorer?',
  'Who is the top wicket taker?',
  'What happened in the last over?',
  'What is the required run rate?',
] as const;

const MAX_HISTORY_ITEMS = 10;

function isNavigatorOnlineNow(): boolean {
  return typeof navigator === 'undefined' ? true : navigator.onLine !== false;
}

function isDocumentVisibleNow(): boolean {
  return typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
}

/**
 * Public grounded "Ask the Match" panel with optional browser-native voice input & playback:
 * - Posts confirmed questions exclusively to POST /api/matches/:id/ask (zero fake stats).
 * - Voice input uses native SpeechRecognition / webkitSpeechRecognition only after explicit click.
 * - Final transcripts populate the editable question input and NEVER auto-submit.
 * - Audio is never recorded, uploaded, or stored on Krikbuzz servers.
 * - Answer playback uses native SpeechSynthesis only on explicit button click (reads strictly
 *   the returned `answer` text — zero extra API calls, zero auto-play, single active utterance).
 * - Distinguishes browser offline, backend unavailable, and WS-only disconnects accurately.
 * - Preserves editable question text across disconnects without auto-submitting or auto-restarting mic.
 */
export function AskMatchPanel({
  matchId,
  active = true,
  streamStatus,
  isFromCache = false,
  hasMatchData = true,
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

  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState(0);
  const [history, setHistory] = useState<AskHistoryItem[]>([]);
  const [speechLang, setSpeechLang] = useState<SpeechRecognitionLanguage>(DEFAULT_SPEECH_LANG);

  const genRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeMatchRef = useRef(matchId);
  const activeRef = useRef(active);
  const canUseVoiceRef = useRef(availability.canUseVoice);
  const canSubmitAskRef = useRef(availability.canSubmitAsk);
  const prevAuthRef = useRef<string | null>(authIdentity);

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
          availability.message ??
            'You are offline. Reconnect before submitting your question.',
        );
      }
      return;
    }
    if (len < MIN_ASK_QUESTION_LENGTH || len > MAX_ASK_QUESTION_LENGTH) {
      setError(`Question must be ${MIN_ASK_QUESTION_LENGTH}–${MAX_ASK_QUESTION_LENGTH} characters.`);
      return;
    }

    // Cancel any open microphone session before sending the confirmed request.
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
        [
          { id: `${Date.now()}-${myGen}`, question: trimmed, response },
          ...prev,
        ].slice(0, MAX_HISTORY_ITEMS),
      );
    } catch (err) {
      if (controller.signal.aborted || genRef.current !== myGen || activeMatchRef.current !== myMatchId) {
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
        availability.message ??
          'You are offline. Reconnect before submitting your question.',
      );
      return;
    }
    void submitQuestion(question);
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !canSubmitNow()) {
      event.preventDefault();
      setError(
        availability.message ??
          'You are offline. Reconnect before submitting your question.',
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
        setError(
          availability.message ??
            'Voice input is disabled while offline.',
        );
      }
      return;
    }
    // Prevent spoken AI answer from being picked up by the microphone.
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
    // Prevent microphone from capturing synthesized answer playback.
    if (isListeningOrActive) {
      speech.cancel();
    }
    tts.speak(item.id, item.response.answer, speechLang);
  };

  const questionLength = Array.from(question.trim()).length;
  const questionTooLong = questionLength > MAX_ASK_QUESTION_LENGTH;
  const controlsUnavailable = !availability.canSubmitAsk;
  const voiceUnavailable = !availability.canUseVoice;

  return (
    <section
      aria-labelledby="ask-heading"
      className="kb-card p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-pitch-800/90 pb-3">
        <div>
          <h2 id="ask-heading" className="text-sm font-semibold tracking-wide text-slate-100">
            Ask the Match
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Type or speak a question — answers are grounded strictly in verified match statistics
          </p>
        </div>

        {speech.supported && (
          <div className="flex items-center gap-2">
            <label htmlFor="ask-speech-lang" className="text-[11px] font-medium text-slate-400">
              Voice locale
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
              className="kb-focus rounded-lg border border-pitch-700 bg-pitch-950 px-2.5 py-1.5 text-xs text-slate-200 disabled:opacity-50"
            >
              {SUPPORTED_SPEECH_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {availability.message && (
        <p
          role="status"
          aria-live="polite"
          className={
            availability.reason === 'ws-disconnected-http-ok'
              ? 'mt-3 rounded-lg border border-sky-500/35 bg-sky-500/10 px-3 py-2 text-xs text-sky-200'
              : 'mt-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200'
          }
        >
          {availability.message}
        </p>
      )}

      {!speech.supported && !controlsUnavailable && (
        <p className="mt-3 rounded-lg border border-pitch-700 bg-pitch-950/70 px-3 py-2 text-xs text-slate-300">
          Voice input is not supported in this browser (try recent Chrome, Edge, or Safari over
          HTTPS). You can still type questions normally.
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Suggested questions">
        {SUGGESTED_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            disabled={controlsUnavailable || loading || retryAfterSec > 0}
            onClick={() => void submitQuestion(q)}
            className="kb-focus rounded-full border border-slate-700 bg-slate-950/60 px-2.5 py-1 text-xs text-slate-300 hover:border-emerald-500/50 hover:text-emerald-200 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {q}
          </button>
        ))}
      </div>

      <form onSubmit={handleFormSubmit} className="mt-3 flex flex-wrap items-center gap-2 sm:flex-nowrap">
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
                  : 'Ask about score, top scorer, run rate…'
          }
          aria-describedby={questionTooLong ? 'ask-length-warning' : undefined}
          className="kb-focus min-h-10 min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 disabled:opacity-60"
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
                  ? 'kb-focus inline-flex h-10 min-w-10 items-center justify-center gap-1.5 rounded-lg border border-red-400/70 bg-red-500/20 px-3 text-xs font-semibold text-red-100 hover:bg-red-500/30 disabled:cursor-not-allowed disabled:opacity-50'
                  : 'kb-focus inline-flex h-10 min-w-10 items-center justify-center gap-1.5 rounded-lg border border-pitch-700 bg-pitch-850 px-3 text-xs font-semibold text-slate-100 hover:border-emerald-500/50 hover:text-emerald-200 disabled:cursor-not-allowed disabled:opacity-50'
              }
            >
              {isListeningOrActive ? (
                <>
                  <StopSquareIcon className="h-3.5 w-3.5 text-red-300" />
                  <span className="hidden sm:inline">Stop</span>
                </>
              ) : (
                <>
                  <MicIcon className="h-4 w-4 text-emerald-400" />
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
            className="kb-focus h-10 shrink-0 rounded-lg bg-emerald-500 px-4 text-xs font-semibold text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {availability.reason === 'browser-offline'
              ? 'Offline'
              : availability.reason === 'backend-unavailable'
                ? 'Unavailable'
                : loading
                  ? 'Asking…'
                  : retryAfterSec > 0
                    ? `Wait ${retryAfterSec}s`
                    : 'Ask'}
          </button>
        </div>
      </form>

      {questionTooLong && (
        <p id="ask-length-warning" className="mt-1.5 text-xs text-amber-300">
          Question is {questionLength}/{MAX_ASK_QUESTION_LENGTH} characters. Shorten it before
          submitting.
        </p>
      )}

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
                ? 'mt-3 rounded-lg border border-red-500/35 bg-red-950/30 p-3 text-xs text-red-100'
                : speech.state === 'listening'
                  ? 'mt-3 rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs text-emerald-100'
                  : 'mt-3 rounded-lg border border-pitch-700 bg-pitch-950/75 p-3 text-xs text-slate-200'
            }
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2 font-medium">
                {speech.state === 'listening' && (
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0 rounded-full bg-red-500 animate-pulse"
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
                      className="kb-focus rounded border border-emerald-400/50 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-100 hover:bg-emerald-500/25"
                    >
                      Stop Listening
                    </button>
                    <button
                      type="button"
                      onClick={() => speech.cancel()}
                      className="kb-focus rounded border border-pitch-700 bg-pitch-850 px-2.5 py-1 text-[11px] font-semibold text-slate-200 hover:bg-pitch-800"
                    >
                      Cancel
                    </button>
                  </>
                )}
                {speech.state === 'completed' && (
                  <button
                    type="button"
                    onClick={() => speech.reset()}
                    className="kb-focus rounded border border-pitch-700 bg-pitch-850 px-2 py-0.5 text-[11px] text-slate-300 hover:text-white"
                  >
                    Dismiss
                  </button>
                )}
              </div>
            </div>

            {speech.interimTranscript && (
              <p className="mt-2 rounded border border-emerald-500/25 bg-slate-950/60 px-2.5 py-1.5 text-sm text-slate-100">
                <span className="mr-1.5 text-[11px] uppercase tracking-wider text-emerald-300">
                  Hearing:
                </span>
                {speech.interimTranscript}
              </p>
            )}

            {speech.state === 'completed' && speech.finalTranscript && (
              <p className="mt-1.5 text-[11px] text-slate-300">
                Captured: <span className="text-white">{speech.finalTranscript}</span>
              </p>
            )}
          </div>
        )}

      {speech.supported && (
        <p className="mt-2 text-[11px] text-slate-500">
          Voice recognition runs via your browser&apos;s built-in speech service (English locales).
          Microphone audio is never sent to or stored by Krikbuzz servers. Only your confirmed text
          question is submitted.
        </p>
      )}

      <div role="status" aria-live="polite" className="mt-2 min-h-4">
        {error && <p className="text-xs text-amber-200">{error}</p>}
        {!error && tts.error && <p className="text-xs text-amber-200">{tts.error}</p>}
      </div>

      {history.length > 0 && (
        <ul className="mt-3 space-y-2.5" aria-label="Recent answers">
          {history.map((item) => {
            const isSpeakingThis = tts.speakingId === item.id;
            return (
              <li
                key={item.id}
                className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 text-sm"
              >
                <p className="text-xs font-medium text-slate-400">Q: {item.question}</p>
                <p
                  className={
                    item.response.grounded
                      ? 'mt-1 text-slate-100'
                      : 'mt-1 text-amber-200'
                  }
                >
                  {item.response.answer}
                </p>

                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-slate-500">
                    {item.response.grounded ? 'Verified snapshot' : 'Unsupported / refused'} · Cycle
                    #{item.response.snapshot.cycleNumber} · Seq #{item.response.snapshot.lastSeq}
                  </p>

                  {tts.supported && (
                    <button
                      type="button"
                      onClick={() => handleListenToggle(item)}
                      aria-pressed={isSpeakingThis}
                      aria-label={
                        isSpeakingThis ? 'Stop speaking answer' : 'Listen to answer aloud'
                      }
                      className={
                        isSpeakingThis
                          ? 'kb-focus inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/60 bg-emerald-500/20 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-500/30'
                          : 'kb-focus inline-flex items-center gap-1.5 rounded-lg border border-pitch-700 bg-pitch-900 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-emerald-500/40 hover:text-emerald-200'
                      }
                    >
                      {isSpeakingThis ? (
                        <>
                          <StopSquareIcon className="h-3 w-3 text-emerald-300" />
                          <span>Stop Speaking</span>
                        </>
                      ) : (
                        <>
                          <VolumeUpIcon className="h-3.5 w-3.5 text-emerald-400" />
                          <span>Listen to Answer</span>
                        </>
                      )}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
