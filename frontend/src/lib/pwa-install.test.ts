import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InstallAppButton } from '../components/InstallAppButton';
import {
  getInstallGuidance,
  getPwaInstallSnapshot,
  initPwaInstallStore,
  resetPwaInstallStoreForTests,
  subscribePwaInstall,
  triggerNativeInstall,
} from './pwa-install';

const SRC_DIR = path.resolve(__dirname, '..');

function createMockWindow(standalone = false) {
  const listeners = new Map<string, Set<EventListener>>();
  const addEventListener = vi.fn((type: string, cb: EventListener) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(cb);
  });
  const removeEventListener = vi.fn((type: string, cb: EventListener) => {
    listeners.get(type)?.delete(cb);
  });
  const matchMedia = vi.fn((query: string) => ({
    matches: standalone && query.includes('standalone'),
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const dispatch = (type: string, event: Event) => {
    for (const cb of listeners.get(type) ?? []) cb(event);
  };
  return {
    win: {
      addEventListener,
      removeEventListener,
      matchMedia,
      navigator: { standalone: false },
    },
    addEventListener,
    removeEventListener,
    listeners,
    dispatch,
  };
}

describe('PWA install singleton store & lifecycle', () => {
  afterEach(() => {
    resetPwaInstallStoreForTests();
    vi.unstubAllGlobals();
  });

  it('registers window install listeners exactly once even with multiple subscribers', () => {
    const mock = createMockWindow(false);
    vi.stubGlobal('window', mock.win);

    initPwaInstallStore();
    initPwaInstallStore();
    const unsub1 = subscribePwaInstall(() => undefined);
    const unsub2 = subscribePwaInstall(() => undefined);

    expect(mock.listeners.get('beforeinstallprompt')?.size).toBe(1);
    expect(mock.listeners.get('appinstalled')?.size).toBe(1);

    unsub1();
    unsub2();
    // Singleton listener remains active across component unmounts/route swaps.
    expect(mock.listeners.get('beforeinstallprompt')?.size).toBe(1);
  });

  it('retains a captured beforeinstallprompt event for late-mounting mobile drawer subscribers', async () => {
    const mock = createMockWindow(false);
    vi.stubGlobal('window', mock.win);

    initPwaInstallStore();

    const promptFn = vi.fn(async () => undefined);
    const preventDefault = vi.fn();
    const evt = Object.assign(new Event('beforeinstallprompt'), {
      preventDefault,
      prompt: promptFn,
      userChoice: Promise.resolve({ outcome: 'accepted' as const, platform: 'web' }),
    });
    mock.dispatch('beforeinstallprompt', evt);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    // Late subscriber (e.g. mobile drawer opening later) sees canPrompt immediately.
    expect(getPwaInstallSnapshot().canPrompt).toBe(true);
    expect(getPwaInstallSnapshot().installed).toBe(false);

    // Confirm prompt() executes synchronously BEFORE canPrompt flips to false (prevents button unmount mid-click).
    let canPromptDuringPromptCall: boolean | null = null;
    promptFn.mockImplementationOnce(async () => {
      canPromptDuringPromptCall = getPwaInstallSnapshot().canPrompt;
    });

    const outcome = await triggerNativeInstall();
    expect(promptFn).toHaveBeenCalledTimes(1);
    expect(canPromptDuringPromptCall).toBe(true);
    expect(outcome).toBe('accepted');
    expect(getPwaInstallSnapshot().canPrompt).toBe(false);
    // Must NOT claim installed=true until browser fires appinstalled or enters standalone mode.
    expect(getPwaInstallSnapshot().installed).toBe(false);
    expect(getPwaInstallSnapshot().promptOutcome).toBe('accepted');

    mock.dispatch('appinstalled', new Event('appinstalled'));
    expect(getPwaInstallSnapshot().installed).toBe(true);
  });

  it('handles dismissed and failed native prompts without leaving stuck state', async () => {
    const mock = createMockWindow(false);
    vi.stubGlobal('window', mock.win);
    initPwaInstallStore();

    const dismissedEvt = Object.assign(new Event('beforeinstallprompt'), {
      preventDefault: vi.fn(),
      prompt: vi.fn(async () => undefined),
      userChoice: Promise.resolve({ outcome: 'dismissed' as const, platform: 'web' }),
    });
    mock.dispatch('beforeinstallprompt', dismissedEvt);
    expect(await triggerNativeInstall()).toBe('dismissed');
    expect(getPwaInstallSnapshot().installing).toBe(false);
    expect(getPwaInstallSnapshot().installed).toBe(false);
    expect(getPwaInstallSnapshot().promptOutcome).toBe('dismissed');

    const failEvt = Object.assign(new Event('beforeinstallprompt'), {
      preventDefault: vi.fn(),
      prompt: vi.fn(async () => {
        throw new Error('Blocked');
      }),
      userChoice: Promise.resolve({ outcome: 'dismissed' as const, platform: 'web' }),
    });
    mock.dispatch('beforeinstallprompt', failEvt);
    expect(await triggerNativeInstall()).toBe('unavailable');
    expect(getPwaInstallSnapshot().installing).toBe(false);
    expect(getPwaInstallSnapshot().canPrompt).toBe(false);
  });

  it('hides install availability when already running in standalone mode', () => {
    const mock = createMockWindow(true);
    vi.stubGlobal('window', mock.win);
    initPwaInstallStore();

    expect(getPwaInstallSnapshot().installed).toBe(true);
    expect(getPwaInstallSnapshot().canPrompt).toBe(false);

    mock.dispatch(
      'beforeinstallprompt',
      Object.assign(new Event('beforeinstallprompt'), {
        preventDefault: vi.fn(),
        prompt: vi.fn(async () => undefined),
        userChoice: Promise.resolve({ outcome: 'accepted' as const, platform: 'web' }),
      }),
    );
    expect(getPwaInstallSnapshot().canPrompt).toBe(false);
  });
});

describe('InstallAppButton rendering & browser-specific guidance', () => {
  afterEach(() => {
    resetPwaInstallStoreForTests();
    vi.unstubAllGlobals();
  });

  it('renders discoverable Install App button even before beforeinstallprompt fires', () => {
    const desktopHtml = renderToStaticMarkup(createElement(InstallAppButton));
    expect(desktopHtml).toContain('Install App');
    expect(desktopHtml).toContain('aria-expanded="false"');

    const mobileHtml = renderToStaticMarkup(createElement(InstallAppButton, { compact: true }));
    expect(mobileHtml).toContain('Install App');
    expect(mobileHtml).toContain('min-h-11');
  });

  it('provides accurate manual guidance across major browsers including iOS Safari', () => {
    expect(
      getInstallGuidance(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      ).body,
    ).toMatch(/Share.*Add to Home Screen/i);

    expect(
      getInstallGuidance(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36',
      ).body,
    ).toMatch(/Install app|Add to Home screen/i);

    expect(
      getInstallGuidance(
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      ).body,
    ).toMatch(/address bar|browser menu/i);

    expect(
      getInstallGuidance(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15',
      ).body,
    ).toMatch(/Add to Dock/i);

    expect(
      getInstallGuidance(
        'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
      ).body,
    ).toMatch(/Firefox desktop/i);
  });

  it('wires global startup init in main.tsx and removes HTTP API health UI from HomePage', () => {
    const mainSrc = readFileSync(path.join(SRC_DIR, 'main.tsx'), 'utf8');
    const shellSrc = readFileSync(path.join(SRC_DIR, 'components/AppShell.tsx'), 'utf8');
    const homeSrc = readFileSync(path.join(SRC_DIR, 'pages/HomePage.tsx'), 'utf8');

    expect(mainSrc).toContain('initPwaInstallStore()');
    expect(shellSrc).toContain('<InstallAppButton onGreenHeader />');
    expect(shellSrc).toContain('<InstallAppButton compact />');
    expect(homeSrc).not.toContain('checkBackendHealth');
    expect(homeSrc).not.toContain('HTTP API Health');
    expect(homeSrc).not.toContain('/api/health');
  });
});
