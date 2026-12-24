import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_MAX_LISTENING_MS,
  DEFAULT_SPEECH_LANG,
  getSpeechRecognitionConstructor,
  SpeechRecognitionController,
  type RecognitionSnapshot,
} from '../lib/speech';

export interface UseSpeechRecognitionOptions {
  language?: string;
  maxDurationMs?: number;
  /** When false (tab hidden, offline, backend unavailable, logout), active session cancels immediately. */
  enabled?: boolean;
  /** Called strictly once per completed session with the finalized text (never interim text). */
  onFinalTranscript?: (transcript: string) => void;
}

export interface UseSpeechRecognitionResult extends RecognitionSnapshot {
  setLanguage: (language: string) => void;
  start: () => boolean;
  stop: () => void;
  cancel: () => void;
  reset: () => void;
}

function isBrowserReadyForSpeech(): boolean {
  const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
  const visible = typeof document === 'undefined' ? true : document.visibilityState !== 'hidden';
  return online && visible;
}

/**
 * React wrapper over `SpeechRecognitionController` with StrictMode-safe mount/unmount cleanup.
 * - Never requests microphone permission automatically on mount — only via explicit `start()`.
 * - Attaches direct `document.visibilitychange`, `window.offline`, and `window.pagehide`
 *   listeners so recognition aborts synchronously without waiting for a React re-render.
 */
export function useSpeechRecognition({
  language = DEFAULT_SPEECH_LANG,
  maxDurationMs = DEFAULT_MAX_LISTENING_MS,
  enabled = true,
  onFinalTranscript,
}: UseSpeechRecognitionOptions = {}): UseSpeechRecognitionResult {
  const onFinalRef = useRef(onFinalTranscript);
  const enabledRef = useRef(enabled);
  const languageRef = useRef(language);
  onFinalRef.current = onFinalTranscript;
  enabledRef.current = enabled;
  languageRef.current = language;
  const controllerRef = useRef<SpeechRecognitionController | null>(null);

  const [snapshot, setSnapshot] = useState<RecognitionSnapshot>(() => {
    const supported = getSpeechRecognitionConstructor() !== null;
    return {
      supported,
      state: supported ? 'idle' : 'unsupported',
      language,
      interimTranscript: '',
      finalTranscript: '',
      error: null,
      permissionDenied: false,
    };
  });

  useEffect(() => {
    const controller = new SpeechRecognitionController({
      language: languageRef.current,
      maxDurationMs,
      canContinue: () => enabledRef.current && isBrowserReadyForSpeech(),
      onChange: setSnapshot,
      onFinalTranscript: (transcript) => {
        if (!enabledRef.current || !isBrowserReadyForSpeech()) return;
        onFinalRef.current?.(transcript);
      },
    });
    controllerRef.current = controller;
    setSnapshot(controller.getSnapshot());

    // Cancel synchronously on browser tab switch/minimize, network offline, or page hide.
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        controller.cancel();
      }
    };
    const handleOffline = () => {
      controller.cancel();
    };
    const handlePageHide = () => {
      controller.cancel();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('offline', handleOffline);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('pagehide', handlePageHide);
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [maxDurationMs]);

  useEffect(() => {
    controllerRef.current?.setLanguage(language);
  }, [language]);

  useEffect(() => {
    if (!enabled) {
      controllerRef.current?.cancel();
    }
  }, [enabled]);

  const setLanguage = useCallback((nextLang: string) => {
    languageRef.current = nextLang;
    controllerRef.current?.setLanguage(nextLang);
  }, []);

  const start = useCallback(() => {
    if (!enabledRef.current || !isBrowserReadyForSpeech()) return false;
    return controllerRef.current?.start() ?? false;
  }, []);

  const stop = useCallback(() => {
    controllerRef.current?.stop();
  }, []);

  const cancel = useCallback(() => {
    controllerRef.current?.cancel();
  }, []);

  const reset = useCallback(() => {
    controllerRef.current?.reset();
  }, []);

  return {
    ...snapshot,
    setLanguage,
    start,
    stop,
    cancel,
    reset,
  };
}
