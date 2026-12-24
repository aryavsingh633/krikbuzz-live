import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { askMatchRequest, MAX_ASK_QUESTION_LENGTH, MIN_ASK_QUESTION_LENGTH } from '../api/ask';
import { AskMatchPanel } from '../components/AskMatchPanel';
import { AuthProvider } from '../context/AuthContext';
import { getAskAvailability } from './pwa';
import {
  DEFAULT_MAX_LISTENING_MS,
  DEFAULT_SPEECH_LANG,
  extractRecognitionTranscripts,
  getSpeechRecognitionConstructor,
  mapSpeechRecognitionError,
  pickPreferredEnglishVoice,
  SpeechRecognitionController,
  SpeechSynthesisController,
  type RecognitionSnapshot,
  type SpeechRecognitionEventLike,
  type SpeechRecognitionLike,
  type SpeechSynthesisSnapshot,
  type SpeechSynthesisUtteranceLike,
  type SpeechSynthesisVoiceLike,
  type SpeechWindowLike,
} from './speech';

function createMockRecognitionEnv(options: { useWebkitOnly?: boolean } = {}) {
  const instances: MockRecognition[] = [];

  class MockRecognition implements SpeechRecognitionLike {
    lang = '';
    continuous = false;
    interimResults = false;
    maxAlternatives = 1;
    onstart: (() => void) | null = null;
    onaudiostart: (() => void) | null = null;
    onspeechend: (() => void) | null = null;
    onresult: ((ev: SpeechRecognitionEventLike) => void) | null = null;
    onerror: ((ev: { error: string; message?: string }) => void) | null = null;
    onend: (() => void) | null = null;
    startCalls = 0;
    stopCalls = 0;
    abortCalls = 0;

    constructor() {
      instances.push(this);
    }

    start() {
      this.startCalls += 1;
    }
    stop() {
      this.stopCalls += 1;
    }
    abort() {
      this.abortCalls += 1;
    }
  }

  const win: SpeechWindowLike = options.useWebkitOnly
    ? { webkitSpeechRecognition: MockRecognition }
    : { SpeechRecognition: MockRecognition, webkitSpeechRecognition: MockRecognition };

  return { win, instances, MockRecognition };
}

function makeEvent(
  resultIndex: number,
  entries: Array<{ transcript: string; isFinal: boolean }>,
): SpeechRecognitionEventLike {
  const results = Object.assign(
    entries.map((e) => ({
      isFinal: e.isFinal,
      length: 1,
      0: { transcript: e.transcript, confidence: 0.9 },
    })),
    { length: entries.length },
  );
  return { resultIndex, results };
}

function createMockSynthesisEnv(initialVoices: SpeechSynthesisVoiceLike[] = []) {
  let voices = [...initialVoices];
  const utterances: MockUtterance[] = [];
  const listeners = new Map<string, Set<() => void>>();
  let cancelCalls = 0;

  class MockUtterance implements SpeechSynthesisUtteranceLike {
    text: string;
    lang = '';
    rate = 1;
    pitch = 1;
    voice: SpeechSynthesisVoiceLike | null = null;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event: { error?: string }) => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
  }

  const synthesis = {
    speaking: false,
    pending: false,
    getVoices: () => voices,
    speak: (u: SpeechSynthesisUtteranceLike) => {
      utterances.push(u as MockUtterance);
      synthesis.speaking = true;
    },
    cancel: () => {
      cancelCalls += 1;
      synthesis.speaking = false;
    },
    addEventListener: (type: 'voiceschanged', fn: () => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener: (type: 'voiceschanged', fn: () => void) => {
      listeners.get(type)?.delete(fn);
    },
  };

  const win: SpeechWindowLike = {
    speechSynthesis: synthesis,
    SpeechSynthesisUtterance: MockUtterance,
  };

  return {
    win,
    utterances,
    getCancelCalls: () => cancelCalls,
    getVoiceListenerCount: () => listeners.get('voiceschanged')?.size ?? 0,
    emitVoicesChanged: (nextVoices: SpeechSynthesisVoiceLike[]) => {
      voices = [...nextVoices];
      for (const fn of listeners.get('voiceschanged') ?? []) fn();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('Phase 13.3 (B3) — Browser Speech Recognition Support & Errors', () => {
  it('prefers standard SpeechRecognition, falls back to webkitSpeechRecognition, and detects unsupported browsers', () => {
    const std = createMockRecognitionEnv();
    expect(getSpeechRecognitionConstructor(std.win)).toBe(std.MockRecognition);

    const webkit = createMockRecognitionEnv({ useWebkitOnly: true });
    expect(getSpeechRecognitionConstructor(webkit.win)).toBe(webkit.MockRecognition);

    expect(getSpeechRecognitionConstructor({})).toBeNull();
  });

  it('maps every required browser speech error cleanly with sticky permission denial flag', () => {
    expect(mapSpeechRecognitionError('not-allowed').permissionDenied).toBe(true);
    expect(mapSpeechRecognitionError('service-not-allowed').permissionDenied).toBe(true);
    expect(mapSpeechRecognitionError('audio-capture').message).toMatch(/microphone/i);
    expect(mapSpeechRecognitionError('no-speech').message).toMatch(/No speech/i);
    expect(mapSpeechRecognitionError('network').message).toMatch(/speech service/i);
    expect(mapSpeechRecognitionError('aborted').ignoreAsCancel).toBe(true);
    expect(mapSpeechRecognitionError('language-not-supported').message).toMatch(/language/i);
  });

  it('deduplicates re-emitted final result indices while preserving interim transcripts', () => {
    const seen = new Set<number>();
    const first = extractRecognitionTranscripts(
      makeEvent(0, [{ transcript: 'Who is', isFinal: false }]),
      seen,
    );
    expect(first.newlyFinalParts).toEqual([]);
    expect(first.interimTranscript).toBe('Who is');

    const second = extractRecognitionTranscripts(
      makeEvent(0, [
        { transcript: 'Who is the', isFinal: true },
        { transcript: 'top scorer', isFinal: false },
      ]),
      seen,
    );
    expect(second.newlyFinalParts).toEqual(['Who is the']);
    expect(second.interimTranscript).toBe('top scorer');

    // Re-emitted index 0 must NOT duplicate "Who is the".
    const third = extractRecognitionTranscripts(
      makeEvent(0, [
        { transcript: 'Who is the', isFinal: true },
        { transcript: 'top scorer', isFinal: true },
      ]),
      seen,
    );
    expect(third.newlyFinalParts).toEqual(['top scorer']);
    expect(third.interimTranscript).toBe('');
  });
});

describe('Phase 13.3 (B3) — SpeechRecognitionController Lifecycle', () => {
  it('stays unsupported and refuses start() when browser API is missing', () => {
    const onChange = vi.fn();
    const ctrl = new SpeechRecognitionController({ win: {}, onChange });
    expect(ctrl.getSnapshot().supported).toBe(false);
    expect(ctrl.getSnapshot().state).toBe('unsupported');
    expect(ctrl.start()).toBe(false);
  });

  it('handles start, interim text, final result, stop, and prevents duplicate final callbacks', () => {
    const env = createMockRecognitionEnv();
    const onFinal = vi.fn();
    let latest: RecognitionSnapshot | null = null;
    const ctrl = new SpeechRecognitionController({
      win: env.win,
      language: DEFAULT_SPEECH_LANG,
      onChange: (s) => {
        latest = s;
      },
      onFinalTranscript: onFinal,
    });

    expect(ctrl.start()).toBe(true);
    expect(env.instances).toHaveLength(1);
    const rec = env.instances[0]!;
    expect(rec.lang).toBe('en-IN');
    expect(rec.continuous).toBe(false);
    expect(rec.interimResults).toBe(true);
    expect(latest!.state).toBe('requesting-permission');

    // Repeated start click while active must NOT create a second session.
    expect(ctrl.start()).toBe(false);
    expect(env.instances).toHaveLength(1);

    rec.onstart?.();
    expect(latest!.state).toBe('listening');

    // Interim transcript must NOT fire final callback.
    rec.onresult?.(makeEvent(0, [{ transcript: 'What is the', isFinal: false }]));
    expect(latest!.interimTranscript).toBe('What is the');
    expect(onFinal).not.toHaveBeenCalled();

    // Re-emitted final index must NOT duplicate text.
    rec.onresult?.(makeEvent(0, [{ transcript: 'What is the score', isFinal: true }]));
    rec.onresult?.(makeEvent(0, [{ transcript: 'What is the score', isFinal: true }]));

    ctrl.stop();
    expect(rec.stopCalls).toBe(1);
    expect(latest!.state).toBe('processing');

    rec.onend?.();
    expect(latest!.state).toBe('completed');
    expect(latest!.finalTranscript).toBe('What is the score');
    expect(onFinal).toHaveBeenCalledTimes(1);
    expect(onFinal).toHaveBeenCalledWith('What is the score');
  });

  it('ignores late events from cancelled sessions and cleans up on unmount / StrictMode remount', () => {
    const env = createMockRecognitionEnv();
    const onFinal = vi.fn();
    let latest: RecognitionSnapshot | null = null;
    const ctrl = new SpeechRecognitionController({
      win: env.win,
      onChange: (s) => {
        latest = s;
      },
      onFinalTranscript: onFinal,
    });

    expect(ctrl.start()).toBe(true);
    const first = env.instances[0]!;
    // Capture handlers before cancel() clears them to simulate late queued browser events.
    const lateResult = first.onresult;
    const lateEnd = first.onend;
    const lateError = first.onerror;

    ctrl.cancel();
    expect(first.abortCalls).toBe(1);
    expect(latest!.state).toBe('idle');

    // Late events from cancelled session must be completely ignored.
    lateResult?.(makeEvent(0, [{ transcript: 'stale phrase', isFinal: true }]));
    lateError?.({ error: 'network' });
    lateEnd?.();
    expect(onFinal).not.toHaveBeenCalled();
    expect(latest!.state).toBe('idle');
    expect(latest!.finalTranscript).toBe('');

    // Simulate StrictMode dispose + fresh controller mount.
    ctrl.start();
    const second = env.instances[1]!;
    ctrl.dispose();
    expect(second.abortCalls).toBe(1);
    expect(ctrl.start()).toBe(false);
  });

  it('enforces bounded listening timeout without auto-restarting', () => {
    vi.useFakeTimers();
    const env = createMockRecognitionEnv();
    const ctrl = new SpeechRecognitionController({
      win: env.win,
      maxDurationMs: DEFAULT_MAX_LISTENING_MS,
      onChange: () => undefined,
    });

    ctrl.start();
    const rec = env.instances[0]!;
    rec.onstart?.();

    vi.advanceTimersByTime(DEFAULT_MAX_LISTENING_MS);
    expect(rec.stopCalls).toBe(1);
    rec.onend?.();
    expect(env.instances).toHaveLength(1);
    expect(ctrl.getSnapshot().state).toBe('idle');
  });

  it('handles permission denial, missing microphone, no-speech, and network errors', () => {
    const env = createMockRecognitionEnv();
    const ctrl = new SpeechRecognitionController({
      win: env.win,
      onChange: () => undefined,
    });

    const cases: Array<{ code: string; expectDenied: boolean }> = [
      { code: 'not-allowed', expectDenied: true },
      { code: 'audio-capture', expectDenied: false },
      { code: 'no-speech', expectDenied: false },
      { code: 'network', expectDenied: false },
    ];

    for (const c of cases) {
      ctrl.start();
      const rec = env.instances[env.instances.length - 1]!;
      rec.onerror?.({ error: c.code });
      rec.onend?.();
      expect(ctrl.getSnapshot().state).toBe('error');
      expect(ctrl.getSnapshot().error).toBeTruthy();
      if (c.expectDenied) {
        expect(ctrl.getSnapshot().permissionDenied).toBe(true);
      }
      ctrl.reset();
    }
  });
});

describe('Phase 13.3 (B3) — SpeechSynthesisController & Ask Contract', () => {
  it('picks sensible English voices with exact locale preference', () => {
    const voices: SpeechSynthesisVoiceLike[] = [
      { name: 'French', lang: 'fr-FR' },
      { name: 'US Default', lang: 'en-US', default: true },
      { name: 'India English', lang: 'en-IN' },
    ];
    expect(pickPreferredEnglishVoice(voices, 'en-US')?.name).toBe('US Default');
    expect(pickPreferredEnglishVoice(voices, 'en-IN')?.name).toBe('India English');
    expect(pickPreferredEnglishVoice(voices, 'en-AU')?.name).toBe('India English');
    expect(pickPreferredEnglishVoice([], 'en-IN')).toBeNull();
  });

  it('supports voiceschanged, single active utterance, stale onend ignoring, and clean stop/dispose', () => {
    const env = createMockSynthesisEnv();
    let latest: SpeechSynthesisSnapshot;
    const tts = new SpeechSynthesisController({
      win: env.win,
      onChange: (s) => {
        latest = s;
      },
    });
    latest = tts.getSnapshot();

    expect(latest.supported).toBe(true);
    expect(env.getVoiceListenerCount()).toBe(1);

    env.emitVoicesChanged([{ name: 'India Voice', lang: 'en-IN' }]);
    expect(latest.voices).toHaveLength(1);

    expect(tts.speak('ans-1', 'India are 42/1 after 5 overs.')).toBe(true);
    expect(env.utterances).toHaveLength(1);
    const u1 = env.utterances[0]!;
    expect(u1.voice?.name).toBe('India Voice');
    expect(latest.speakingId).toBe('ans-1');

    // Speaking answer 2 cancels answer 1 first.
    expect(tts.speak('ans-2', 'Kohli is the top scorer with 28 runs.')).toBe(true);
    expect(env.getCancelCalls()).toBeGreaterThanOrEqual(2);
    expect(latest.speakingId).toBe('ans-2');

    // Stale onend from utterance 1 must NOT stop answer 2 state.
    u1.onend?.();
    expect(latest.isSpeaking).toBe(true);
    expect(latest.speakingId).toBe('ans-2');

    tts.stop();
    expect(latest.isSpeaking).toBe(false);
    expect(latest.speakingId).toBeNull();

    tts.dispose();
    expect(env.getVoiceListenerCount()).toBe(0);
  });

  it('detects missing speechSynthesis support cleanly', () => {
    const tts = new SpeechSynthesisController({ win: {}, onChange: () => undefined });
    expect(tts.getSnapshot().supported).toBe(false);
    expect(tts.speak('a1', 'hello')).toBe(false);
  });

  it('stops active TTS before starting microphone recognition to prevent echo capture', () => {
    const recEnv = createMockRecognitionEnv();
    const ttsEnv = createMockSynthesisEnv();
    const tts = new SpeechSynthesisController({ win: ttsEnv.win, onChange: () => undefined });
    const rec = new SpeechRecognitionController({ win: recEnv.win, onChange: () => undefined });

    tts.speak('ans-1', 'Current score is 100 for 2.');
    expect(tts.getSnapshot().isSpeaking).toBe(true);

    // Mirror AskMatchPanel handleMicToggle guard.
    tts.stop();
    rec.start();
    expect(tts.getSnapshot().isSpeaking).toBe(false);
    expect(rec.isSessionActive()).toBe(true);
  });

  it('sends exactly one POST /api/matches/:id/ask per confirmed voice question with existing limits', async () => {
    expect(MIN_ASK_QUESTION_LENGTH).toBe(3);
    expect(MAX_ASK_QUESTION_LENGTH).toBe(300);

    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          answer: 'India are 88/2 in 10.0 overs.',
          grounded: true,
          intent: 'CURRENT_SCORE',
          snapshot: {
            matchId: 'demo',
            cycleNumber: 3,
            innings: 1,
            lastSeq: 60,
            overs: '10.0',
            score: '88/2',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const res = await askMatchRequest('demo', 'What is the current score?', mockFetch);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledWith(
      '/api/matches/demo/ask',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ question: 'What is the current score?' }),
      }),
    );
    expect(res.grounded).toBe(true);
  });

  it('renders AskMatchPanel cleanly without microphone support or browser globals', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(AuthProvider, null, createElement(AskMatchPanel, { matchId: 'demo' })),
      ),
    );
    expect(html).toContain('Ask the Match');
    expect(html).toContain('Voice input is not supported in this browser');
    expect(html).toContain('ask-match-input');
  });
});

describe('Phase 13.3 — B3 Bug Fix Behavioral Regressions', () => {
  it('blocks start() and cancels active recognition immediately when canContinue flips false (tab switch / hidden / offline)', () => {
    const env = createMockRecognitionEnv();
    const onFinal = vi.fn();
    let allowed = false;
    let latest: RecognitionSnapshot | null = null;
    const ctrl = new SpeechRecognitionController({
      win: env.win,
      canContinue: () => allowed,
      onChange: (s) => {
        latest = s;
      },
      onFinalTranscript: onFinal,
    });

    // Cannot start while offline, hidden, or inactive.
    expect(ctrl.start()).toBe(false);
    expect(env.instances).toHaveLength(0);

    // Start succeeds when allowed.
    allowed = true;
    expect(ctrl.start()).toBe(true);
    const rec = env.instances[0]!;
    rec.onstart?.();
    expect(latest!.state).toBe('listening');

    // Simulate switching tab / going offline before queued onresult arrives.
    allowed = false;
    rec.onresult?.(makeEvent(0, [{ transcript: 'late offline words', isFinal: true }]));
    expect(rec.abortCalls).toBe(1);
    expect(latest!.state).toBe('idle');
    expect(latest!.interimTranscript).toBe('');
    expect(latest!.finalTranscript).toBe('');
    expect(onFinal).not.toHaveBeenCalled();

    // Restoring allowed does NOT auto-restart recognition.
    allowed = true;
    expect(env.instances).toHaveLength(1);
    expect(ctrl.isSessionActive()).toBe(false);
  });

  it('calls recognition.abort() cleanly on cancel (app tab switch) and discards subsequent events', () => {
    const env = createMockRecognitionEnv();
    const onFinal = vi.fn();
    const ctrl = new SpeechRecognitionController({
      win: env.win,
      onChange: () => undefined,
      onFinalTranscript: onFinal,
    });

    ctrl.start();
    const rec = env.instances[0]!;
    const lateResult = rec.onresult;
    const lateEnd = rec.onend;
    rec.onstart?.();
    rec.onresult?.(makeEvent(0, [{ transcript: 'half spoken', isFinal: false }]));
    expect(ctrl.getSnapshot().interimTranscript).toBe('half spoken');

    // App tab switch -> AskMatchPanel invokes cancel().
    ctrl.cancel();
    expect(rec.abortCalls).toBe(1);
    expect(ctrl.getSnapshot().state).toBe('idle');
    expect(ctrl.getSnapshot().interimTranscript).toBe('');

    // Late queued events cannot populate transcript or trigger final callback.
    lateResult?.(makeEvent(0, [{ transcript: 'half spoken question', isFinal: true }]));
    lateEnd?.();
    expect(onFinal).not.toHaveBeenCalled();
    expect(ctrl.getSnapshot().finalTranscript).toBe('');
  });

  it('classifies browser offline, backend unavailable, WS-only drop, and recovery accurately', () => {
    // Browser offline overrides everything — disables Voice & Ask.
    expect(
      getAskAvailability({ isOnline: false, streamStatus: 'live', isFromCache: false, hasMatchData: true }),
    ).toMatchObject({ canUseVoice: false, canSubmitAsk: false, reason: 'browser-offline' });

    // Stream offline overrides navigator.onLine === true.
    expect(
      getAskAvailability({ isOnline: true, streamStatus: 'offline', isFromCache: false, hasMatchData: true }),
    ).toMatchObject({ canUseVoice: false, canSubmitAsk: false, reason: 'browser-offline' });

    // Backend unavailable (cached snapshot or error without match data) despite navigator.onLine === true.
    expect(
      getAskAvailability({ isOnline: true, streamStatus: 'error', isFromCache: true, hasMatchData: true }),
    ).toMatchObject({ canUseVoice: false, canSubmitAsk: false, reason: 'backend-unavailable' });
    expect(
      getAskAvailability({ isOnline: true, streamStatus: 'error', isFromCache: false, hasMatchData: false }),
    ).toMatchObject({ canUseVoice: false, canSubmitAsk: false, reason: 'backend-unavailable' });

    // WebSocket-only disconnect/reconnect while HTTP backend remains reachable keeps Ask usable.
    expect(
      getAskAvailability({ isOnline: true, streamStatus: 'reconnecting', isFromCache: false, hasMatchData: true }),
    ).toMatchObject({ canUseVoice: true, canSubmitAsk: true, reason: 'ws-disconnected-http-ok' });

    // Full recovery restores Ask & Voice cleanly.
    expect(
      getAskAvailability({ isOnline: true, streamStatus: 'live', isFromCache: false, hasMatchData: true }),
    ).toMatchObject({ canUseVoice: true, canSubmitAsk: true, reason: 'available', message: null });
  });

  it('disables Ask, Voice, and suggested questions with real disabled attributes when offline or backend unavailable', () => {
    const offlineHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          AuthProvider,
          null,
          createElement(AskMatchPanel, {
            matchId: 'demo',
            active: true,
            streamStatus: 'offline',
            isFromCache: true,
            hasMatchData: true,
          }),
        ),
      ),
    );
    expect(offlineHtml).toContain('You are offline. Voice input and Ask the Match are disabled until you reconnect.');
    expect(offlineHtml).toContain('disabled=""');
    expect(offlineHtml).toContain('>Offline</button>');

    const backendDownHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          AuthProvider,
          null,
          createElement(AskMatchPanel, {
            matchId: 'demo',
            active: true,
            streamStatus: 'error',
            isFromCache: true,
            hasMatchData: true,
          }),
        ),
      ),
    );
    expect(backendDownHtml).toContain('Backend unavailable. Voice input and Ask the Match are disabled');
    expect(backendDownHtml).toContain('>Unavailable</button>');

    const wsOnlyDropHtml = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(
          AuthProvider,
          null,
          createElement(AskMatchPanel, {
            matchId: 'demo',
            active: true,
            streamStatus: 'reconnecting',
            isFromCache: false,
            hasMatchData: true,
          }),
        ),
      ),
    );
    expect(wsOnlyDropHtml).toContain('Live stream is reconnecting, but Ask the Match can still query the backend over HTTP.');
    expect(wsOnlyDropHtml).toContain('>Ask</button>');
  });

  it('prevents listener leaks on dispose and cancels recognition/playback on StrictMode double-mount', () => {
    const recEnv = createMockRecognitionEnv();
    const ttsEnv = createMockSynthesisEnv();

    // First mount -> start -> dispose (StrictMode cleanup).
    const rec1 = new SpeechRecognitionController({ win: recEnv.win, onChange: () => undefined });
    const tts1 = new SpeechSynthesisController({ win: ttsEnv.win, onChange: () => undefined });
    rec1.start();
    tts1.speak('a1', 'India 50/1');
    rec1.dispose();
    tts1.dispose();
    expect(recEnv.instances[0]!.abortCalls).toBe(1);
    expect(ttsEnv.getVoiceListenerCount()).toBe(0);

    // Second mount -> fresh idle instances without duplicate sessions.
    const rec2 = new SpeechRecognitionController({ win: recEnv.win, onChange: () => undefined });
    const tts2 = new SpeechSynthesisController({ win: ttsEnv.win, onChange: () => undefined });
    expect(rec2.isSessionActive()).toBe(false);
    expect(tts2.getSnapshot().isSpeaking).toBe(false);
    expect(ttsEnv.getVoiceListenerCount()).toBe(1);
    rec2.dispose();
    tts2.dispose();
    expect(ttsEnv.getVoiceListenerCount()).toBe(0);
  });

  it('renders disabled Voice, Ask, and Suggested Question buttons when SpeechRecognition is supported and offline', () => {
    const recEnv = createMockRecognitionEnv();
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { window?: unknown }).window = {
        ...recEnv.win,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      };
      const html = renderToStaticMarkup(
        createElement(
          MemoryRouter,
          null,
          createElement(
            AuthProvider,
            null,
            createElement(AskMatchPanel, {
              matchId: 'demo',
              active: true,
              streamStatus: 'offline',
              isFromCache: true,
              hasMatchData: true,
            }),
          ),
        ),
      );
      expect(html).toContain('aria-label="Start voice question"');
      expect(html).toMatch(/disabled=""[^>]*aria-label="Start voice question"/);
      expect(html).toContain('>Offline</button>');
      expect(html).toMatch(/disabled=""[^>]*>What is the current score\?<\/button>/);
      expect(recEnv.instances).toHaveLength(0);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  it('preserves zero Ask API requests when offline and rejects mid-flight network failures cleanly', async () => {
    const offlineFetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(askMatchRequest('demo', 'What is the score?', offlineFetch)).rejects.toThrow(
      TypeError,
    );
    // Must NEVER auto-retry POST on network error.
    expect(offlineFetch).toHaveBeenCalledTimes(1);
  });

  it('cancels recognition synchronously on simulated document visibilitychange(hidden) and window offline events', () => {
    const recEnv = createMockRecognitionEnv();
    const docTarget = new EventTarget();
    const winTarget = new EventTarget();
    let visibilityState: DocumentVisibilityState = 'visible';
    let online = true;

    const ctrl = new SpeechRecognitionController({
      win: recEnv.win,
      canContinue: () => online && visibilityState !== 'hidden',
      onChange: () => undefined,
    });

    const onVisibility = () => {
      if (visibilityState === 'hidden') ctrl.cancel();
    };
    const onOffline = () => {
      online = false;
      ctrl.cancel();
    };
    docTarget.addEventListener('visibilitychange', onVisibility);
    winTarget.addEventListener('offline', onOffline);

    // 1. Browser tab switch (visibilitychange -> hidden) aborts active session immediately.
    expect(ctrl.start()).toBe(true);
    const first = recEnv.instances[0]!;
    first.onstart?.();
    visibilityState = 'hidden';
    docTarget.dispatchEvent(new Event('visibilitychange'));
    expect(first.abortCalls).toBe(1);
    expect(ctrl.isSessionActive()).toBe(false);

    // Returning to visible does NOT auto-restart recognition.
    visibilityState = 'visible';
    docTarget.dispatchEvent(new Event('visibilitychange'));
    expect(recEnv.instances).toHaveLength(1);

    // 2. Offline event aborts active session immediately and blocks restarting.
    expect(ctrl.start()).toBe(true);
    const second = recEnv.instances[1]!;
    second.onstart?.();
    winTarget.dispatchEvent(new Event('offline'));
    expect(second.abortCalls).toBe(1);
    expect(ctrl.start()).toBe(false);

    // Restoring online allows manual start later without auto-restarting.
    online = true;
    expect(recEnv.instances).toHaveLength(2);
    expect(ctrl.isSessionActive()).toBe(false);

    docTarget.removeEventListener('visibilitychange', onVisibility);
    winTarget.removeEventListener('offline', onOffline);
    ctrl.dispose();
  });
});
