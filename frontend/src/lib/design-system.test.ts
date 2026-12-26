import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  Badge,
  Button,
  Card,
  ChartCard,
  ConnectionBadge,
  DataTableContainer,
  DeliveryChip,
  getDeliveryChipClass,
  Input,
  LoadingBlock,
  ScoreNumber,
  Skeleton,
  SkeletonCard,
  SkeletonScoreboard,
  SkeletonStat,
  SkeletonTable,
  StatCard,
  StatusIndicator,
  Textarea,
} from '../components/ui';
import { SHELL_CACHE_PREFIX } from './pwa';

const FRONTEND_DIR = path.resolve(__dirname, '../..');
const INDEX_CSS_PATH = path.join(FRONTEND_DIR, 'src/index.css');
const INDEX_HTML_PATH = path.join(FRONTEND_DIR, 'index.html');
const MANIFEST_PATH = path.join(FRONTEND_DIR, 'public/manifest.webmanifest');
const SW_PATH = path.join(FRONTEND_DIR, 'public/sw.js');

describe('Light sports theme — Typography & design tokens', () => {
  it('uses Arial/Helvetica system font stack with zero external CDN or unused font references', () => {
    const html = readFileSync(INDEX_HTML_PATH, 'utf8');
    const css = readFileSync(INDEX_CSS_PATH, 'utf8');
    expect(css).toContain('--font-sans: Arial, Helvetica, sans-serif');
    expect(css).toContain('--font-display: Arial, Helvetica, sans-serif');
    expect(css).toContain('--font-score: Arial, Helvetica, sans-serif');
    expect(css).not.toContain('.woff2');
    expect(html).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net/i);
    expect(css).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com|cdn\.jsdelivr\.net/i);
  });

  it('keeps theme colors aligned to Cricbuzz-inspired light palette (#009270 / #E3E6E3 / #FFFFFF)', () => {
    const html = readFileSync(INDEX_HTML_PATH, 'utf8');
    const css = readFileSync(INDEX_CSS_PATH, 'utf8');
    const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as {
      theme_color: string;
      background_color: string;
    };

    expect(html).toContain('name="theme-color" content="#009270"');
    expect(manifest.theme_color).toBe('#009270');
    expect(manifest.background_color).toBe('#E3E6E3');

    for (const token of [
      '--color-bg-base: #E3E6E3',
      '--color-bg-card: #FFFFFF',
      '--color-bg-surface: #F5F5F5',
      '--color-accent-primary: #009270',
      '--color-accent-live: #D32F2F',
      '--color-accent-link: #1866DB',
      '--color-text-primary: #222222',
      '--color-text-secondary: #666666',
      '--color-accent-ai: #7C3AED',
      '--color-border-default: #DDDDDD',
      '--color-pitch-950:',
      'prefers-reduced-motion',
    ]) {
      expect(css).toContain(token);
    }
  });
});

describe('Light sports theme — DeliveryChip palette & semantics', () => {
  it('maps wickets, boundaries, dots, regular runs, and extras to distinct light-theme colors', () => {
    expect(getDeliveryChipClass('W', true)).toContain('#D32F2F');
    expect(getDeliveryChipClass('1W', true)).toContain('#D32F2F');
    expect(getDeliveryChipClass('6', false)).toContain('#7C3AED');
    expect(getDeliveryChipClass('4', false)).toContain('#009270');
    expect(getDeliveryChipClass('0', false)).toContain('#F5F5F5');
    expect(getDeliveryChipClass('1', false)).toContain('#222222');
    expect(getDeliveryChipClass('Wd', false)).toContain('#FEF3C7');
    expect(getDeliveryChipClass('Nb+4', false)).toContain('#FEF3C7');
    expect(getDeliveryChipClass('2lb', false)).toContain('#FEF3C7');
    expect(getDeliveryChipClass('1b', false)).toContain('#FEF3C7');

    const wicketHtml = renderToStaticMarkup(
      createElement(DeliveryChip, { eventCode: 'W', isWicket: true }),
    );
    expect(wicketHtml).toContain('aria-label="Wicket (W)"');
    expect(wicketHtml).toContain('tabular-nums');

    const dotHtml = renderToStaticMarkup(
      createElement(DeliveryChip, { eventCode: '0', isWicket: false, size: 'sm' }),
    );
    expect(dotHtml).toContain('aria-label="Dot ball"');
  });
});

describe('Phase UI-1 — Reusable UI primitive contracts', () => {
  it('renders Button with accessible defaults, loading busy state, and icon hit target', () => {
    const primaryHtml = renderToStaticMarkup(
      createElement(Button, { variant: 'primary', children: 'Predict now' }),
    );
    expect(primaryHtml).toContain('type="button"');
    expect(primaryHtml).toContain('bg-[var(--color-accent-primary)]');
    expect(primaryHtml).toContain('text-white');

    const loadingHtml = renderToStaticMarkup(
      createElement(Button, {
        variant: 'danger',
        loading: true,
        type: 'submit',
        children: 'Delete',
      }),
    );
    expect(loadingHtml).toContain('type="submit"');
    expect(loadingHtml).toContain('disabled=""');
    expect(loadingHtml).toContain('aria-busy="true"');

    const iconHtml = renderToStaticMarkup(
      createElement(Button, { size: 'icon', ariaLabel: 'Refresh match', children: 'R' }),
    );
    expect(iconHtml).toContain('aria-label="Refresh match"');
    expect(iconHtml).toContain('h-11 w-11');
  });

  it('renders Card variants without adding default keyboard tabindex', () => {
    const defaultCard = renderToStaticMarkup(createElement(Card, { children: 'Body' }));
    expect(defaultCard).toContain('kb-card');
    expect(defaultCard).not.toContain('tabindex');

    const aiCard = renderToStaticMarkup(
      createElement(Card, { variant: 'ai', labelledBy: 'ai-title', children: 'Summary' }),
    );
    expect(aiCard).toContain('kb-card-ai');
    expect(aiCard).toContain('aria-labelledby="ai-title"');

    const predCard = renderToStaticMarkup(
      createElement(Card, { variant: 'prediction', as: 'article', children: 'Over 5' }),
    );
    expect(predCard).toContain('<article');
    expect(predCard).toContain('kb-card-predict');
  });

  it('renders Badge, StatusIndicator, and ConnectionBadge with text plus dot', () => {
    const badgeHtml = renderToStaticMarkup(
      createElement(Badge, { tone: 'ai', children: 'AI Summary' }),
    );
    expect(badgeHtml).toContain('#7C3AED');
    expect(badgeHtml).toContain('AI Summary');

    const statusHtml = renderToStaticMarkup(createElement(StatusIndicator, { kind: 'live' }));
    expect(statusHtml).toContain('role="status"');
    expect(statusHtml).toContain('aria-live="polite"');
    expect(statusHtml).toContain('Live');
    expect(statusHtml).toContain('aria-hidden="true"');

    const connHtml = renderToStaticMarkup(
      createElement(ConnectionBadge, { status: 'reconnecting' }),
    );
    expect(connHtml).toContain('Reconnecting');
  });

  it('wires Input and Textarea labels, hints, errors, and ARIA validation attributes', () => {
    const inputHtml = renderToStaticMarkup(
      createElement(Input, {
        id: 'email',
        label: 'Email address',
        hint: 'Used for login',
        error: null,
      }),
    );
    expect(inputHtml).toContain('for="email"');
    expect(inputHtml).toContain('aria-describedby="email-hint"');
    expect(inputHtml).not.toContain('aria-invalid="true"');

    const textareaHtml = renderToStaticMarkup(
      createElement(Textarea, {
        id: 'question',
        label: 'Ask the Match',
        error: 'Question is required',
      }),
    );
    expect(textareaHtml).toContain('for="question"');
    expect(textareaHtml).toContain('aria-invalid="true"');
    expect(textareaHtml).toContain('aria-describedby="question-error"');
    expect(textareaHtml).toContain('role="alert"');
  });

  it('renders Skeleton placeholders, ScoreNumber, StatCard, DataTableContainer, and ChartCard', () => {
    expect(renderToStaticMarkup(createElement(Skeleton))).toContain('aria-hidden="true"');
    expect(renderToStaticMarkup(createElement(SkeletonCard))).toContain('aria-busy="true"');
    expect(renderToStaticMarkup(createElement(SkeletonStat))).toContain('aria-busy="true"');
    expect(renderToStaticMarkup(createElement(SkeletonScoreboard))).toContain('aria-busy="true"');
    expect(renderToStaticMarkup(createElement(SkeletonTable))).toContain('aria-busy="true"');
    expect(renderToStaticMarkup(createElement(LoadingBlock, { label: 'Syncing' }))).toContain(
      'Syncing',
    );

    const scoreHtml = renderToStaticMarkup(
      createElement(ScoreNumber, { value: '164/4', variant: 'broadcast' }),
    );
    expect(scoreHtml).toContain('tabular-nums');
    expect(scoreHtml).toContain('kb-score');
    expect(scoreHtml).toContain('164/4');

    const statHtml = renderToStaticMarkup(
      createElement(StatCard, {
        label: 'Run rate',
        value: '8.20',
        unit: 'rpo',
        accent: 'primary',
      }),
    );
    expect(statHtml).toContain('text-[#006B52]');
    expect(statHtml).toContain('rpo');

    const tableHtml = renderToStaticMarkup(
      createElement(DataTableContainer, { children: createElement('table', null, null) }),
    );
    expect(tableHtml).toContain('overflow-x-auto');
    expect(tableHtml).toContain('<table');

    const chartHtml = renderToStaticMarkup(
      createElement(ChartCard, { id: 'rr-chart', title: 'Run Rate', children: 'SVG slot' }),
    );
    expect(chartHtml).toContain('aria-labelledby="rr-chart"');
    expect(chartHtml).toContain('Run Rate');
  });
});

describe('Phase UI-1 — Service worker WOFF2 font caching', () => {
  it('caches same-origin .woff2 assets with valid font content-type and skips invalid HTML', async () => {
    const store = new Map<string, Map<string, Response>>();
    const caches = {
      async open(name: string) {
        let bucket = store.get(name);
        if (!bucket) {
          bucket = new Map();
          store.set(name, bucket);
        }
        return {
          async put(req: string | Request, res: Response) {
            const url = typeof req === 'string' ? req : req.url;
            bucket.set(url, res.clone());
          },
          async match(req: string | Request) {
            const url = typeof req === 'string' ? req : req.url;
            const entry = bucket.get(url);
            return entry ? entry.clone() : undefined;
          },
        };
      },
      async keys() {
        return Array.from(store.keys());
      },
      async delete(name: string) {
        return store.delete(name);
      },
    };

    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const self = {
      location: { origin: 'https://krikbuzz.test' },
      skipWaiting() {},
      clients: { claim: async () => undefined, matchAll: async () => [], openWindow: async () => undefined },
      registration: { showNotification: async () => undefined },
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };

    let responseContentType = 'font/woff2';
    const context = vm.createContext({
      self,
      URL,
      caches,
      fetch: async () => {
        const res = new Response('wOF2-bytes', {
          status: 200,
          headers: { 'Content-Type': responseContentType },
        });
        Object.defineProperty(res, 'type', { value: 'basic' });
        return res;
      },
      Response,
      Headers,
      AbortController,
      setTimeout,
      clearTimeout,
    });

    const rawCode = readFileSync(SW_PATH, 'utf8').replace(
      'const EMBEDDED_SHELL_VERSION = null;',
      'const EMBEDDED_SHELL_VERSION = "ui1fonttest";',
    );
    vm.runInContext(rawCode, context);

    const dispatchFetch = (url: string) => {
      let promise: Promise<Response> | undefined;
      const event = {
        request: new Request(url),
        respondWith(p: Promise<Response> | Response) {
          promise = Promise.resolve(p);
        },
      };
      for (const fn of listeners.get('fetch') ?? []) fn(event);
      return promise!;
    };

    const validUrl = 'https://krikbuzz.test/assets/inter-latin-wght-normal-abc123.woff2';
    const validRes = await dispatchFetch(validUrl);
    expect(validRes.status).toBe(200);
    const cache = store.get(`${SHELL_CACHE_PREFIX}ui1fonttest`);
    expect(cache?.has('/assets/inter-latin-wght-normal-abc123.woff2')).toBe(true);

    responseContentType = 'text/html';
    const badUrl = 'https://krikbuzz.test/assets/bad-font-xyz.woff2';
    const badRes = await dispatchFetch(badUrl);
    expect(badRes.status).toBe(200);
    expect(cache?.has('/assets/bad-font-xyz.woff2')).toBe(false);
  });
});
