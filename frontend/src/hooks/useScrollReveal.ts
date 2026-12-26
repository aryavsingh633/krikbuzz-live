import { useEffect, useRef, useState } from 'react';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function canUseIntersectionObserver(): boolean {
  return typeof window !== 'undefined' && typeof window.IntersectionObserver === 'function';
}

/**
 * Lightweight one-shot viewport reveal hook built on native `IntersectionObserver`.
 * - Content remains visible immediately when `IntersectionObserver` is unavailable (SSR / older browsers)
 *   or when `prefers-reduced-motion: reduce` is enabled.
 * - Unobserves after first intersection so sections never re-animate during live updates.
 */
export function useScrollReveal<T extends HTMLElement = HTMLElement>(options?: {
  rootMargin?: string;
  threshold?: number;
}) {
  const rootMargin = options?.rootMargin ?? '0px 0px -24px 0px';
  const threshold = options?.threshold ?? 0.05;
  const ref = useRef<T | null>(null);
  const [revealed, setRevealed] = useState<boolean>(
    () => !canUseIntersectionObserver() || prefersReducedMotion(),
  );

  useEffect(() => {
    if (revealed) return undefined;
    const node = ref.current;
    if (!node || !canUseIntersectionObserver() || prefersReducedMotion()) {
      setRevealed(true);
      return undefined;
    }

    const observer = new window.IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setRevealed(true);
          observer.disconnect();
        }
      },
      { rootMargin, threshold },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [revealed, rootMargin, threshold]);

  return { ref, revealed };
}
