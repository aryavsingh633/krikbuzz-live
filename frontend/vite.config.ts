import { createHash } from 'node:crypto';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const STATIC_SHELL_ASSETS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
];

const PRECACHE_ASSET_RE = /\.(?:js|css|svg|png|webp|woff2?|json)$/i;

/**
 * Emits `dist/precache-manifest.json` during production builds so `frontend/public/sw.js`
 * can precache exact Vite-hashed app-shell assets without hardcoding filenames or adding
 * Workbox / vite-plugin-pwa.
 */
function krikbuzzPrecacheManifestPlugin(): Plugin {
  return {
    name: 'krikbuzz-precache-manifest',
    apply: 'build',
    generateBundle(_options, bundle) {
      const hash = createHash('sha256');
      const assetSet = new Set<string>(STATIC_SHELL_ASSETS);

      const emittedNames = Object.keys(bundle).sort();
      for (const fileName of emittedNames) {
        if (
          fileName === 'sw.js' ||
          fileName === 'precache-manifest.json' ||
          fileName.endsWith('.map')
        ) {
          continue;
        }
        if (!PRECACHE_ASSET_RE.test(fileName)) continue;

        assetSet.add(`/${fileName}`);
        hash.update(fileName);
        const entry = bundle[fileName];
        if (entry && entry.type === 'chunk') {
          hash.update(entry.code);
        } else if (entry && entry.type === 'asset') {
          hash.update(
            typeof entry.source === 'string' ? entry.source : Buffer.from(entry.source),
          );
        }
      }

      const assets = Array.from(assetSet).sort();
      const version = hash.digest('hex').slice(0, 12);

      this.emitFile({
        type: 'asset',
        fileName: 'precache-manifest.json',
        source: JSON.stringify({ version, assets }, null, 2),
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  // Dev proxy target lets frontend code call relative /api URLs matching single-origin production.
  const proxyTarget = env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:4000';

  return {
    plugins: [react(), tailwindcss(), krikbuzzPrecacheManifestPlugin()],
    server: {
      port: 5173,
      strictPort: true,
      proxy: {
        '/api': {
          target: proxyTarget,
          changeOrigin: true,
        },
        '/ws': {
          target: proxyTarget,
          ws: true,
          changeOrigin: true,
        },
      },
    },
  };
});
