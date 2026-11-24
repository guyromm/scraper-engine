// Builds the APP dashboard (the yad2 UI) as a SINGLE self-contained IIFE bundle — the
// artifact the app carries in its DB scraper package and the sandboxed host evals. No
// top-level imports, all deps inlined, CSS injected at runtime. The engine never bundles
// this; it lives in apps/<slug>/dashboard/ and is pushed into the app's DB git store.
//
// Usage: npx vite build --config vite.dashboard.config.js
// Output: apps/yad2/dashboard/bundle.js  (checked into the app repo, pushed via ./app yad2 push)
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { readFileSync, writeFileSync, existsSync, readdirSync, rmSync } from 'fs';

const ROOT = dirname(fileURLToPath(import.meta.url));
// Which app's dashboard to bundle. Defaults to yad2; set DASH_APP=facebook (etc.) to build
// another app's dashboard/main.js → dashboard/bundle.js. Mirrors COLLECTOR_APP in
// vite.collector.config.js — every engine app that ships a dashboard uses this same config.
const DASH_APP = process.env.DASH_APP || 'yad2';
const APP_DASH = join(ROOT, 'apps', DASH_APP, 'dashboard');

// Fold the emitted global CSS INTO bundle.js as a runtime <style> injection, so the app
// dashboard is a SINGLE self-contained JS file (the sandbox evals one string; it can't
// fetch a sidecar .css). Removes the sidecar afterward.
function inlineCssPlugin() {
  return {
    name: 'inline-css-into-bundle',
    closeBundle() {
      const bundlePath = join(APP_DASH, 'bundle.js');
      const cssFile = readdirSync(APP_DASH).find(f => f.endsWith('.css'));
      if (!cssFile || !existsSync(bundlePath)) return;
      const css = readFileSync(join(APP_DASH, cssFile), 'utf8');
      const inject = `(function(){try{var s=document.createElement('style');s.textContent=${JSON.stringify(css)};document.head.appendChild(s);}catch(e){}})();\n`;
      writeFileSync(bundlePath, inject + readFileSync(bundlePath, 'utf8'));
      rmSync(join(APP_DASH, cssFile), { force: true });
    },
  };
}

export default defineConfig({
  root: APP_DASH,
  // The dashboard imports a few thin engine utility modules (db/api.js — the
  // chrome.runtime message wrapper the sandbox broker satisfies; db/sqlite-sql.js;
  // shared/messaging.js). Alias '../../db/*' and '../../shared/*' to the engine sources so
  // they INLINE into the IIFE at build time. The app bundle is self-contained; nothing is
  // fetched at runtime. (These utils are message/SQL glue, not app-specific — safe to inline.)
  resolve: {
    // EXACT-file aliases (not prefix globs — a prefix glob also caught svelte's internal
    // shared/ imports). Only the 3 engine utils the dashboard actually imports.
    alias: [
      { find: '../../db/api.js', replacement: join(ROOT, 'src/db/api.js') },
      { find: '../../db/sqlite-sql.js', replacement: join(ROOT, 'src/db/sqlite-sql.js') },
      { find: '../../shared/messaging.js', replacement: join(ROOT, 'src/shared/messaging.js') },
    ],
  },
  plugins: [svelte({ emitCss: true }), inlineCssPlugin()],  // CSS emitted then folded into the one JS file
  define: { 'process.env.NODE_ENV': '"production"' },
  build: {
    outDir: APP_DASH,
    emptyOutDir: false,
    lib: {
      entry: join(APP_DASH, 'main.js'),
      formats: ['iife'],
      name: 'AppDashboard',
      fileName: () => 'bundle.js',
    },
    rollupOptions: {
      output: {
        inlineDynamicImports: true,   // one file — no code-split chunks the sandbox can't fetch
        // Inline all CSS into the JS (the svelte plugin with emitCss:false handles component
        // CSS; any imported .css is inlined by the assetsInlineLimit below).
      },
    },
    assetsInlineLimit: 100000000,     // inline everything (no separate asset files)
    cssCodeSplit: false,
    minify: true,
    target: 'esnext',
  },
});
