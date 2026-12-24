import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_SPEECH_LANG,
  DEFAULT_SPEECH_RATE,
  getSpeechSynthesisEnv,
  SpeechSynthesisController,
  type SpeechSynthesisSnapshot,
} from '../lib/speech';

export interface UseSpeechSynthesisResult extends SpeechSynthesisSnapshot {
  speak: (id: string, text: string, preferredLang?: string) => boolean;
  stop: () => void;
}

/**
 * React wrapper over `SpeechSynthesisController`:
 * - Single active utterance at a time (starting a new answer cancels previous playback).
 * - Stops playback synchronously on browser tab hide (`visibilitychange`), `pagehide`, and unmount.
 */
export function useSpeechSynthesis(
  defaultRate: number = DEFAULT_SPEECH_RATE,
): UseSpeechSynthesisResult {
  const controllerRef = useRef<SpeechSynthesisController | null>(null);
  const [snapshot, setSnapshot] = useState<SpeechSynthesisSnapshot>(() => ({
    supported: getSpeechSynthesisEnv() !== null,
    isSpeaking: false,
    speakingId: null,
    voices: [],
    error: null,
  }));

  useEffect(() => {
    const controller = new SpeechSynthesisController({
      defaultRate,
      onChange: setSnapshot,
    });
    controllerRef.current = controller;
    setSnapshot(controller.getSnapshot());

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        controller.stop();
      }
    };
    const handlePageHide = () => {
      controller.stop();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('pagehide', handlePageHide);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('pagehide', handlePageHide);
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [defaultRate]);

  const speak = useCallback(
    (id: string, text: string, preferredLang: string = DEFAULT_SPEECH_LANG) => {
      return controllerRef.current?.speak(id, text, preferredLang) ?? false;
    },
    [],
  );

  const stop = useCallback(() => {
    controllerRef.current?.stop();
  }, []);

  return {
    ...snapshot,
    speak,
    stop,
  };
}
