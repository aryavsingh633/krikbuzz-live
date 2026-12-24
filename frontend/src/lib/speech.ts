/**
 * Strictly typed browser-native Web Speech API wrappers and lifecycle controllers (Phase 13.3 B3).
 *
 * Uses zero external libraries, zero audio uploads, and zero backend changes:
 * - Speech-to-Text: native `SpeechRecognition` / `webkitSpeechRecognition`
 * - Text-to-Speech: native `window.speechSynthesis` / `SpeechSynthesisUtterance`
 *
 * Framework-free controller classes isolate session IDs, stale-event ignoring, duplicate final
 * result prevention, bounded listening timeouts, and safe cleanup so Vitest can verify every
 * lifecycle race deterministically without external DOM/testing packages.
 */

export const DEFAULT_SPEECH_LANG = 'en-IN';
export const DEFAULT_MAX_LISTENING_MS = 30_000;
export const DEFAULT_SPEECH_RATE = 1.0;

export const SUPPORTED_SPEECH_LANGUAGES = [
  { code: 'en-IN', label: 'English (India)' },
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-GB', label: 'English (UK)' },
] as const;

export type SpeechRecognitionLanguage = (typeof SUPPORTED_SPEECH_LANGUAGES)[number]['code'];

export type SpeechRecognitionState =
  | 'unsupported'
  | 'idle'
  | 'requesting-permission'
  | 'listening'
  | 'processing'
  | 'completed'
  | 'error';

export interface SpeechRecognitionAlternativeLike {
  readonly transcript: string;
  readonly confidence?: number;
}

export interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly length: number;
  [index: number]: SpeechRecognitionAlternativeLike | undefined;
}

export interface SpeechRecognitionResultListLike {
  readonly length: number;
  [index: number]: SpeechRecognitionResultLike | undefined;
}

export interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: SpeechRecognitionResultListLike;
}

export interface SpeechRecognitionErrorEventLike {
  readonly error: string;
  readonly message?: string;
}

export interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onstart: (() => void) | null;
  onaudiostart?: (() => void) | null;
  onspeechend?: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

export interface SpeechWindowLike {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
  speechSynthesis?: SpeechSynthesisLike;
  SpeechSynthesisUtterance?: SpeechSynthesisUtteranceConstructor;
}

export interface SpeechSynthesisVoiceLike {
  readonly name: string;
  readonly lang: string;
  readonly default?: boolean;
  readonly localService?: boolean;
}

export interface SpeechSynthesisUtteranceLike {
  text: string;
  lang: string;
  rate: number;
  pitch: number;
  voice: SpeechSynthesisVoiceLike | null;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
}

export type SpeechSynthesisUtteranceConstructor = new (text: string) => SpeechSynthesisUtteranceLike;

export interface SpeechSynthesisLike {
  readonly speaking: boolean;
  readonly pending?: boolean;
  getVoices(): SpeechSynthesisVoiceLike[];
  speak(utterance: SpeechSynthesisUtteranceLike): void;
  cancel(): void;
  addEventListener?(type: 'voiceschanged', listener: () => void): void;
  removeEventListener?(type: 'voiceschanged', listener: () => void): void;
  onvoiceschanged?: (() => void) | null;
}

export interface SpeechErrorMapping {
  message: string;
  permissionDenied: boolean;
  ignoreAsCancel?: boolean;
}

export function getSpeechRecognitionConstructor(
  win: SpeechWindowLike | undefined = typeof window !== 'undefined'
    ? (window as unknown as SpeechWindowLike)
    : undefined,
): SpeechRecognitionConstructor | null {
  if (!win) return null;
  if (typeof win.SpeechRecognition === 'function') return win.SpeechRecognition;
  if (typeof win.webkitSpeechRecognition === 'function') return win.webkitSpeechRecognition;
  return null;
}

export function getSpeechSynthesisEnv(
  win: SpeechWindowLike | undefined = typeof window !== 'undefined'
    ? (window as unknown as SpeechWindowLike)
    : undefined,
): { synthesis: SpeechSynthesisLike; Utterance: SpeechSynthesisUtteranceConstructor } | null {
  if (!win?.speechSynthesis || typeof win.SpeechSynthesisUtterance !== 'function') {
    return null;
  }
  return {
    synthesis: win.speechSynthesis,
    Utterance: win.SpeechSynthesisUtterance,
  };
}

export function mapSpeechRecognitionError(code: string): SpeechErrorMapping {
  switch (code) {
    case 'not-allowed':
      return {
        message:
          'Microphone permission was denied. Allow microphone access in your browser site settings or type your question.',
        permissionDenied: true,
      };
    case 'service-not-allowed':
      return {
        message:
          'Speech recognition service is blocked or unavailable in this browser. Type your question instead.',
        permissionDenied: true,
      };
    case 'audio-capture':
      return {
        message: 'No working microphone was detected. Check your audio device or type your question.',
        permissionDenied: false,
      };
    case 'no-speech':
      return {
        message: 'No speech was detected. Try speaking clearly closer to your microphone.',
        permissionDenied: false,
      };
    case 'network':
      return {
        message:
          'Speech recognition could not reach your browser speech service. Check your connection or type your question.',
        permissionDenied: false,
      };
    case 'aborted':
      return {
        message: 'Voice input stopped.',
        permissionDenied: false,
        ignoreAsCancel: true,
      };
    case 'language-not-supported':
      return {
        message:
          'Selected recognition language is not supported by this browser. Try English (US) or English (UK).',
        permissionDenied: false,
      };
    default:
      return {
        message: 'Voice input encountered an unexpected error. Please type your question instead.',
        permissionDenied: false,
      };
  }
}

export interface RecognitionExtraction {
  newlyFinalParts: string[];
  interimTranscript: string;
}

/**
 * Extracts newly finalized transcript segments and live interim text while tracking
 * `processedFinalIndices` so browsers that re-emit already finalized entries never duplicate text.
 */
export function extractRecognitionTranscripts(
  event: SpeechRecognitionEventLike,
  processedFinalIndices: Set<number>,
): RecognitionExtraction {
  const newlyFinalParts: string[] = [];
  const interimParts: string[] = [];
  const startIdx = Math.max(0, Number.isFinite(event.resultIndex) ? event.resultIndex : 0);

  for (let i = startIdx; i < event.results.length; i += 1) {
    const result = event.results[i];
    if (!result || result.length === 0) continue;
    const alt = result[0];
    const text = typeof alt?.transcript === 'string' ? alt.transcript.trim() : '';
    if (!text) continue;

    if (result.isFinal) {
      if (!processedFinalIndices.has(i)) {
        processedFinalIndices.add(i);
        newlyFinalParts.push(text);
      }
    } else {
      interimParts.push(text);
    }
  }

  return {
    newlyFinalParts,
    interimTranscript: interimParts.join(' ').trim(),
  };
}

export function pickPreferredEnglishVoice(
  voices: ReadonlyArray<SpeechSynthesisVoiceLike>,
  preferredLang: string = DEFAULT_SPEECH_LANG,
): SpeechSynthesisVoiceLike | null {
  if (voices.length === 0) return null;
  const target = preferredLang.toLowerCase();
  const exact = voices.find((v) => v.lang.toLowerCase() === target);
  if (exact) return exact;

  const enIn = voices.find((v) => v.lang.toLowerCase() === 'en-in');
  if (enIn) return enIn;

  const englishDefault = voices.find(
    (v) => v.lang.toLowerCase().startsWith('en') && v.default,
  );
  if (englishDefault) return englishDefault;

  const anyEnglish = voices.find((v) => v.lang.toLowerCase().startsWith('en'));
  return anyEnglish ?? voices[0] ?? null;
}

export interface RecognitionSnapshot {
  supported: boolean;
  state: SpeechRecognitionState;
  language: string;
  interimTranscript: string;
  finalTranscript: string;
  error: string | null;
  permissionDenied: boolean;
}

export interface RecognitionControllerOptions {
  language?: string;
  maxDurationMs?: number;
  win?: SpeechWindowLike;
  /** Optional synchronous guard (e.g. online + tab visible + active) checked on start and events. */
  canContinue?: () => boolean;
  onChange: (snapshot: RecognitionSnapshot) => void;
  onFinalTranscript?: (transcript: string) => void;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (id: ReturnType<typeof setTimeout>) => void;
}

/**
 * Single-session speech recognition state machine:
 * - Guards every callback with a monotonic `sessionId` so late events from aborted, stopped,
 *   or unmounted sessions never corrupt newer state.
 * - Prevents overlapping sessions on repeated start clicks.
 * - Stops automatically after `maxDurationMs` (default 30s) and never auto-restarts.
 */
export class SpeechRecognitionController {
  private readonly ctor: SpeechRecognitionConstructor | null;
  private readonly maxDurationMs: number;
  private readonly canContinue?: () => boolean;
  private readonly onChange: (snapshot: RecognitionSnapshot) => void;
  private readonly onFinalTranscript?: (transcript: string) => void;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (id: ReturnType<typeof setTimeout>) => void;

  private activeSessionId = 0;
  private recognition: SpeechRecognitionLike | null = null;
  private timeoutId: ReturnType<typeof setTimeout> | null = null;
  private processedFinalIndices = new Set<number>();
  private finalParts: string[] = [];
  private disposed = false;
  private snapshot: RecognitionSnapshot;

  constructor(options: RecognitionControllerOptions) {
    this.ctor = getSpeechRecognitionConstructor(options.win);
    this.maxDurationMs = options.maxDurationMs ?? DEFAULT_MAX_LISTENING_MS;
    this.canContinue = options.canContinue;
    this.onChange = options.onChange;
    this.onFinalTranscript = options.onFinalTranscript;
    this.setTimer = options.setTimer ?? ((fn, ms) => globalThis.setTimeout(fn, ms));
    this.clearTimer = options.clearTimer ?? ((id) => globalThis.clearTimeout(id));
    this.snapshot = {
      supported: this.ctor !== null,
      state: this.ctor !== null ? 'idle' : 'unsupported',
      language: options.language ?? DEFAULT_SPEECH_LANG,
      interimTranscript: '',
      finalTranscript: '',
      error: null,
      permissionDenied: false,
    };
  }

  getSnapshot(): RecognitionSnapshot {
    return this.snapshot;
  }

  setLanguage(language: string): void {
    if (this.disposed || this.snapshot.language === language) return;
    this.update({ language });
  }

  reset(): void {
    if (this.disposed || !this.snapshot.supported) return;
    if (this.isSessionActive()) {
      this.cancel();
      return;
    }
    this.processedFinalIndices.clear();
    this.finalParts = [];
    this.update({
      state: 'idle',
      interimTranscript: '',
      finalTranscript: '',
      error: null,
    });
  }

  isSessionActive(): boolean {
    return (
      this.recognition !== null &&
      (this.snapshot.state === 'requesting-permission' ||
        this.snapshot.state === 'listening' ||
        this.snapshot.state === 'processing')
    );
  }

  start(): boolean {
    if (this.disposed || !this.ctor) return false;
    // Refuse to start when offline, tab hidden, or panel inactive.
    if (this.canContinue && !this.canContinue()) return false;
    // Prevent overlapping sessions from rapid or repeated clicks.
    if (this.isSessionActive()) return false;

    this.clearTimeoutTimer();
    this.detachRecognition();
    this.processedFinalIndices.clear();
    this.finalParts = [];

    const mySessionId = this.activeSessionId + 1;
    this.activeSessionId = mySessionId;

    let instance: SpeechRecognitionLike;
    try {
      instance = new this.ctor();
    } catch {
      this.update({
        state: 'error',
        error: 'Unable to initialize browser speech recognition.',
      });
      return false;
    }

    instance.lang = this.snapshot.language;
    instance.continuous = false;
    instance.interimResults = true;
    instance.maxAlternatives = 1;

    let sawError = false;

    instance.onstart = () => {
      if (this.disposed || mySessionId !== this.activeSessionId) return;
      this.update({ state: 'listening', error: null });
    };

    instance.onaudiostart = () => {
      if (this.disposed || mySessionId !== this.activeSessionId) return;
      if (this.snapshot.state === 'requesting-permission') {
        this.update({ state: 'listening', error: null });
      }
    };

    instance.onspeechend = () => {
      if (this.disposed || mySessionId !== this.activeSessionId) return;
      if (this.snapshot.state === 'listening') {
        this.update({ state: 'processing' });
      }
    };

    instance.onresult = (event) => {
      if (this.disposed || mySessionId !== this.activeSessionId) return;
      if (this.canContinue && !this.canContinue()) {
        this.cancel();
        return;
      }
      const { newlyFinalParts, interimTranscript } = extractRecognitionTranscripts(
        event,
        this.processedFinalIndices,
      );
      if (newlyFinalParts.length > 0) {
        this.finalParts.push(...newlyFinalParts);
      }
      const finalTranscript = this.finalParts.join(' ').replace(/\s+/g, ' ').trim();
      this.update({
        state: this.snapshot.state === 'processing' ? 'processing' : 'listening',
        interimTranscript,
        finalTranscript,
      });
    };

    instance.onerror = (event) => {
      if (this.disposed || mySessionId !== this.activeSessionId) return;
      const mapped = mapSpeechRecognitionError(event?.error ?? '');
      if (mapped.ignoreAsCancel) {
        return;
      }
      sawError = true;
      this.clearTimeoutTimer();
      this.update({
        state: 'error',
        interimTranscript: '',
        error: mapped.message,
        permissionDenied: mapped.permissionDenied || this.snapshot.permissionDenied,
      });
    };

    instance.onend = () => {
      if (this.disposed || mySessionId !== this.activeSessionId) return;
      this.clearTimeoutTimer();
      this.detachRecognition();
      if (this.canContinue && !this.canContinue()) {
        this.update({ state: 'idle', interimTranscript: '', finalTranscript: '', error: null });
        return;
      }
      const finalTranscript = this.finalParts.join(' ').replace(/\s+/g, ' ').trim();
      if (sawError) {
        return;
      }
      if (finalTranscript.length > 0) {
        this.update({
          state: 'completed',
          interimTranscript: '',
          finalTranscript,
          error: null,
          permissionDenied: false,
        });
        this.onFinalTranscript?.(finalTranscript);
      } else {
        this.update({
          state: 'idle',
          interimTranscript: '',
          error: null,
        });
      }
    };

    this.recognition = instance;
    this.update({
      state: 'requesting-permission',
      interimTranscript: '',
      finalTranscript: '',
      error: null,
    });

    // Bounded listening window prevents open microphones from lingering indefinitely.
    this.timeoutId = this.setTimer(() => {
      if (this.disposed || mySessionId !== this.activeSessionId) return;
      this.stop();
    }, this.maxDurationMs);

    try {
      instance.start();
      return true;
    } catch {
      this.clearTimeoutTimer();
      this.detachRecognition();
      this.update({
        state: 'error',
        error: 'Microphone could not be started. Please check permissions and try again.',
      });
      return false;
    }
  }

  /** Requests the engine to stop listening and finalize any captured speech. */
  stop(): void {
    if (this.disposed || !this.recognition) return;
    this.clearTimeoutTimer();
    if (this.snapshot.state === 'requesting-permission' || this.snapshot.state === 'listening') {
      this.update({ state: 'processing' });
    }
    try {
      this.recognition.stop();
    } catch {
      // If stop throws (already ended), finalize cleanly without hanging.
      this.cancel();
    }
  }

  /** Immediately invalidates the active session so any late callbacks are discarded. */
  cancel(): void {
    this.activeSessionId += 1;
    this.clearTimeoutTimer();
    const rec = this.recognition;
    this.detachRecognition();
    if (rec) {
      try {
        rec.abort();
      } catch {
        // ignore abort errors on already-stopped recognition instances
      }
    }
    this.processedFinalIndices.clear();
    this.finalParts = [];
    if (!this.disposed && this.snapshot.supported) {
      this.update({
        state: 'idle',
        interimTranscript: '',
        finalTranscript: '',
        error: null,
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }

  private detachRecognition(): void {
    if (!this.recognition) return;
    this.recognition.onstart = null;
    this.recognition.onaudiostart = null;
    this.recognition.onspeechend = null;
    this.recognition.onresult = null;
    this.recognition.onerror = null;
    this.recognition.onend = null;
    this.recognition = null;
  }

  private clearTimeoutTimer(): void {
    if (this.timeoutId !== null) {
      this.clearTimer(this.timeoutId);
      this.timeoutId = null;
    }
  }

  private update(patch: Partial<RecognitionSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.onChange(this.snapshot);
  }
}

export interface SpeechSynthesisSnapshot {
  supported: boolean;
  isSpeaking: boolean;
  speakingId: string | null;
  voices: SpeechSynthesisVoiceLike[];
  error: string | null;
}

export interface SpeechSynthesisControllerOptions {
  win?: SpeechWindowLike;
  defaultRate?: number;
  onChange: (snapshot: SpeechSynthesisSnapshot) => void;
}

/**
 * Single-utterance text-to-speech controller:
 * - Cancels previous playback automatically before speaking a new answer.
 * - Uses monotonic `utteranceSeq` so cancelled `onend`/`onerror` events cannot reset newer playback.
 * - Handles `voiceschanged` loading and cleanup cleanly.
 */
export class SpeechSynthesisController {
  private readonly env: ReturnType<typeof getSpeechSynthesisEnv>;
  private readonly defaultRate: number;
  private readonly onChange: (snapshot: SpeechSynthesisSnapshot) => void;
  private readonly handleVoicesChanged = () => {
    if (this.disposed || !this.env) return;
    this.update({ voices: this.env.synthesis.getVoices() });
  };

  private utteranceSeq = 0;
  private disposed = false;
  private snapshot: SpeechSynthesisSnapshot;

  constructor(options: SpeechSynthesisControllerOptions) {
    this.env = getSpeechSynthesisEnv(options.win);
    this.defaultRate = options.defaultRate ?? DEFAULT_SPEECH_RATE;
    this.onChange = options.onChange;
    this.snapshot = {
      supported: this.env !== null,
      isSpeaking: false,
      speakingId: null,
      voices: this.env ? this.env.synthesis.getVoices() : [],
      error: null,
    };

    if (this.env) {
      if (typeof this.env.synthesis.addEventListener === 'function') {
        this.env.synthesis.addEventListener('voiceschanged', this.handleVoicesChanged);
      } else {
        this.env.synthesis.onvoiceschanged = this.handleVoicesChanged;
      }
    }
  }

  getSnapshot(): SpeechSynthesisSnapshot {
    return this.snapshot;
  }

  speak(id: string, rawText: string, preferredLang: string = DEFAULT_SPEECH_LANG): boolean {
    if (this.disposed || !this.env) return false;
    const text = rawText.trim();
    if (!text) return false;

    // Cancel any previous playback immediately so only one answer speaks at a time.
    this.utteranceSeq += 1;
    const mySeq = this.utteranceSeq;
    try {
      this.env.synthesis.cancel();
    } catch {
      // ignore cancel errors before starting fresh utterance
    }

    const utterance = new this.env.Utterance(text);
    const voices = this.env.synthesis.getVoices();
    const chosen = pickPreferredEnglishVoice(voices, preferredLang);
    utterance.lang = chosen?.lang ?? preferredLang;
    utterance.rate = this.defaultRate;
    utterance.pitch = 1.0;
    utterance.voice = chosen;

    utterance.onstart = () => {
      if (this.disposed || mySeq !== this.utteranceSeq) return;
      this.update({ isSpeaking: true, speakingId: id, error: null });
    };

    utterance.onend = () => {
      if (this.disposed || mySeq !== this.utteranceSeq) return;
      this.update({ isSpeaking: false, speakingId: null, error: null });
    };

    utterance.onerror = (event) => {
      if (this.disposed || mySeq !== this.utteranceSeq) return;
      const code = event?.error ?? '';
      if (code === 'canceled' || code === 'interrupted') {
        this.update({ isSpeaking: false, speakingId: null });
        return;
      }
      this.update({
        isSpeaking: false,
        speakingId: null,
        error: 'Unable to play audio in this browser.',
      });
    };

    this.update({ isSpeaking: true, speakingId: id, error: null, voices });
    try {
      this.env.synthesis.speak(utterance);
      return true;
    } catch {
      this.update({
        isSpeaking: false,
        speakingId: null,
        error: 'Unable to start speech playback.',
      });
      return false;
    }
  }

  stop(): void {
    this.utteranceSeq += 1;
    if (this.env) {
      try {
        this.env.synthesis.cancel();
      } catch {
        // ignore cancel errors during cleanup
      }
    }
    if (!this.disposed) {
      this.update({ isSpeaking: false, speakingId: null, error: null });
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.env) {
      if (typeof this.env.synthesis.removeEventListener === 'function') {
        this.env.synthesis.removeEventListener('voiceschanged', this.handleVoicesChanged);
      } else if (this.env.synthesis.onvoiceschanged === this.handleVoicesChanged) {
        this.env.synthesis.onvoiceschanged = null;
      }
    }
    this.stop();
  }

  private update(patch: Partial<SpeechSynthesisSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    this.onChange(this.snapshot);
  }
}
