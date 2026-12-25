import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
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
const SW_VERSION_PLACEHOLDER = 'const EMBEDDED_SHELL_VERSION = null;';

/**
 * Emits `dist/precache-manifest.json` and stamps the deterministic build version directly into
 * `dist/sw.js` during production builds so:
 * - Different application builds (JS, CSS, HTML, manifest, icons, or sw.js) always produce
 *   byte-different `dist/sw.js` files, reliably triggering browser service worker updates.
 * - Identical builds produce identical `dist/sw.js` and `precache-manifest.json` bytes.
 * - `frontend/public/sw.js` stays untouched for Vite dev mode and standalone unit tests.
 */
function krikbuzzPrecacheManifestPlugin(): Plugin {
  let rootDir = process.cwd();
  let publicDir = path.resolve(rootDir, 'public');
  let buildVersion = '';

  return {
    name: 'krikbuzz-precache-manifest',
    apply: 'build',
    configResolved(config) {
      rootDir = config.root;
      publicDir = config.publicDir;
    },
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
        hash.update(`bundle:${fileName}\0`);
        const entry = bundle[fileName];
        if (entry && entry.type === 'chunk') {
          hash.update(entry.code);
        } else if (entry && entry.type === 'asset') {
          hash.update(
            typeof entry.source === 'string' ? entry.source : Buffer.from(entry.source),
          );
        }
      }

      // Include static public shell assets (manifest, icons, and sw.js source) so updates to any
      // shell resource also bump the service worker version deterministically.
      for (const staticPath of STATIC_SHELL_ASSETS.slice().sort()) {
        if (staticPath === '/' || staticPath === '/index.html') continue;
        const diskPath = path.join(publicDir, staticPath.replace(/^\/+/, ''));
        if (existsSync(diskPath)) {
          hash.update(`public:${staticPath}\0`);
          hash.update(readFileSync(diskPath));
        }
      }
      const swSourcePath = path.join(publicDir, 'sw.js');
      if (existsSync(swSourcePath)) {
        hash.update('public:/sw.js\0');
        hash.update(readFileSync(swSourcePath));
      }

      const assets = Array.from(assetSet).sort();
      buildVersion = hash.digest('hex').slice(0, 12);

      this.emitFile({
        type: 'asset',
        fileName: 'precache-manifest.json',
        source: JSON.stringify({ version: buildVersion, assets }, null, 2),
      });
    },
    writeBundle(outputOptions) {
      if (!buildVersion) return;
      const outDir = outputOptions.dir ?? path.resolve(rootDir, 'dist');
      const swSourcePath = path.join(publicDir, 'sw.js');
      const swOutPath = path.join(outDir, 'sw.js');
      if (!existsSync(swSourcePath)) {
        throw new Error(`Missing service worker template at ${swSourcePath}`);
      }
      const source = readFileSync(swSourcePath, 'utf8');
      if (!source.includes(SW_VERSION_PLACEHOLDER)) {
        throw new Error(
          `Expected "${SW_VERSION_PLACEHOLDER}" placeholder in ${swSourcePath}`,
        );
      }
      const stamped = `/* Krikbuzz SW Build: ${buildVersion} */\n${source.replace(
        SW_VERSION_PLACEHOLDER,
        `const EMBEDDED_SHELL_VERSION = ${JSON.stringify(buildVersion)};`,
      )}`;
      writeFileSync(swOutPath, stamped, 'utf8');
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
