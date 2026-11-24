// Builds the APP collector (the yad2 content script) as a SINGLE self-contained IIFE
// bundle — the artifact the app carries in its DB scraper package and that the engine
// registers via chrome.userScripts. A userScript is injected as a PLAIN script string
// (NOT a module), so top-level `import` statements are a SyntaxError that silently kills
// the collector. Therefore the collector's imports (./backend.js and the engine
// db/shared utils it pulls) MUST be inlined into one import-free IIFE at build time.
//
// This mirrors vite.dashboard.config.js (the app's UI bundle). The engine never bundles
// this; it lives in apps/<slug>/content/ and is pushed into the app's DB git store.
//
// Usage: npx vite build --config vite.collector.config.js
// Output: apps/yad2/content/collector.bundle.js  (checked in, pushed via ./app yad2 push;
//         manifest.collector.file points at it)
import { defineConfig } from 'vite';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const ROOT = dirname(fileURLToPath(import.meta.url));
// Which app's collector to bundle. Defaults to yad2; set COLLECTOR_APP=facebook (etc.) to
// build another app's content/index.js → content/collector.bundle.js. Every engine app that
// ships a userScript collector uses this same config — the collector must be one import-free
// IIFE (a userScript is injected as a plain script string, so top-level imports silently die).
const APP = process.env.COLLECTOR_APP || 'yad2';
const APP_CONTENT = join(ROOT, 'apps', APP, 'content');

export default defineConfig({
  root: APP_CONTENT,
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: APP_CONTENT,
    emptyOutDir: false,
    lib: {
      entry: join(APP_CONTENT, 'index.js'),
      formats: ['iife'],
      name: APP.charAt(0).toUpperCase() + APP.slice(1) + 'Collector',
      fileName: () => 'collector.bundle.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,   // one file — no code-split chunks a userScript can't load
      },
    },
    assetsInlineLimit: 100000000,
    minify: true,
    target: 'esnext',
  },
});
