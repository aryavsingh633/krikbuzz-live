import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  AskApiError,
  askMatchRequest,
  MAX_ASK_QUESTION_LENGTH,
  MIN_ASK_QUESTION_LENGTH,
  type AskMatchResponse,
} from '../api/ask';
import { useOnlineStatus } from '../hooks/useOnlineStatus';

export interface AskMatchPanelProps {
  matchId: string;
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

/**
 * Public grounded "Ask the Match" panel:
 * - Posts questions to POST /api/matches/:id/ask (zero fake/hardcoded stats).
 * - Displays verified snapshot metadata alongside grounded answers.
 * - Handles unsupported refusals, 429 Retry-After, and 503 unavailability cleanly.
 * - Uses generation guards + AbortController so stale responses never overwrite newer state.
 * - Never auto-retries POST on ambiguous network failures.
 * - Renders strictly plain React text (zero dangerouslySetInnerHTML).
 */
export function AskMatchPanel({ matchId }: AskMatchPanelProps) {
  const isOnline = useOnlineStatus();
  const [question, setQuestion] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState(0);
  const [history, setHistory] = useState<AskHistoryItem[]>([]);

  const genRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const activeMatchRef = useRef(matchId);
  activeMatchRef.current = matchId;

  useEffect(() => {
    genRef.current += 1;
    abortRef.current?.abort();
    setLoading(false);
    setError(null);
    setRetryAfterSec(0);
    setHistory([]);
    return () => {
      genRef.current += 1;
      abortRef.current?.abort();
    };
  }, [matchId]);

  useEffect(() => {
    if (retryAfterSec <= 0) return;
    const t = window.setTimeout(() => {
      setRetryAfterSec((s) => Math.max(0, s - 1));
    }, 1_000);
    return () => window.clearTimeout(t);
  }, [retryAfterSec]);

  const submitQuestion = async (rawQuestion: string) => {
    const trimmed = rawQuestion.trim();
    const len = Array.from(trimmed).length;
    if (!isOnline || loading || retryAfterSec > 0) return;
    if (len < MIN_ASK_QUESTION_LENGTH || len > MAX_ASK_QUESTION_LENGTH) {
      setError(`Question must be ${MIN_ASK_QUESTION_LENGTH}–${MAX_ASK_QUESTION_LENGTH} characters.`);
      return;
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
      setError('Network error while asking question. Please try again.');
    } finally {
      if (genRef.current === myGen) {
        setLoading(false);
      }
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void submitQuestion(question);
  };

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
            Answers grounded strictly in verified PostgreSQL match statistics
          </p>
        </div>
      </div>

      {!isOnline && (
        <p
          role="status"
          aria-live="polite"
          className="mt-3 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
        >
          Ask the Match requires live backend and AI access and is disabled while offline.
        </p>
      )}

      <div className="mt-3 flex flex-wrap gap-1.5" aria-label="Suggested questions">
        {SUGGESTED_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            disabled={!isOnline || loading || retryAfterSec > 0}
            onClick={() => void submitQuestion(q)}
            className="rounded-full border border-slate-700 bg-slate-950/60 px-2.5 py-1 text-xs text-slate-300 hover:border-emerald-500/50 hover:text-emerald-200 focus-visible:outline-2 focus-visible:outline-emerald-400 disabled:opacity-50"
          >
            {q}
          </button>
        ))}
      </div>

      <form onSubmit={handleSubmit} className="mt-3 flex gap-2">
        <label htmlFor="ask-match-input" className="sr-only">
          Ask a question about this match
        </label>
        <input
          id="ask-match-input"
          type="text"
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          disabled={loading || !isOnline}
          maxLength={MAX_ASK_QUESTION_LENGTH}
          placeholder={!isOnline ? 'Offline — reconnect to ask questions' : 'Ask about score, top scorer, run rate…'}
          className="min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-500 focus:border-emerald-400 focus:outline-none disabled:opacity-60"
        />
        <button
          type="submit"
          disabled={!isOnline || loading || retryAfterSec > 0 || question.trim().length < MIN_ASK_QUESTION_LENGTH}
          className="shrink-0 rounded-lg bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-emerald-400 focus-visible:outline-2 focus-visible:outline-emerald-400 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {!isOnline ? 'Offline' : loading ? 'Asking…' : retryAfterSec > 0 ? `Wait ${retryAfterSec}s` : 'Ask'}
        </button>
      </form>

      <div role="status" aria-live="polite" className="mt-2 min-h-4">
        {error && <p className="text-xs text-amber-200">{error}</p>}
      </div>

      {history.length > 0 && (
        <ul className="mt-3 space-y-2.5" aria-label="Recent answers">
          {history.map((item) => (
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
              <p className="mt-1.5 text-[11px] text-slate-500">
                {item.response.grounded ? 'Verified snapshot' : 'Unsupported / refused'} · Cycle #
                {item.response.snapshot.cycleNumber} · Seq #{item.response.snapshot.lastSeq}
              </p>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
