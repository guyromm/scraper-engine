#!/usr/bin/env node
// assemble-firefox.mjs — build the Firefox extension dir (dist-ff) from an isolated build.
//
// WHY: the vite build's atomic-swap renames into the LIVE Chrome `dist/`, and the build-stamp
// auto-reload would then fire on the running Chrome and wedge its OPFS DB (see CLAUDE.md). So the FF
// build runs in an ISOLATED source copy whose own `dist/` is separate, and this script copies that
// out to `dist-ff/`, overlays the FF manifest, and emits each app's collector as a PACKAGED FILE
// (FF's browser.scripting loads a file by path, never a code string).
//
// Usage: node tools/assemble-firefox.mjs <isolated-build-dir> [slug1,slug2,...]
//   <isolated-build-dir>  a source copy already built with `npm run build` (its dist/ is the input)
//   slugs                 apps whose collectors to package (default: every apps/<slug> with a bundle)
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, cpSync, readdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [buildDir, slugArg] = process.argv.slice(2);
if (!buildDir) { console.error('usage: assemble-firefox.mjs <isolated-build-dir> [slugs]'); process.exit(1); }
const SRC_DIST = resolve(buildDir, 'dist');
if (!existsSync(join(SRC_DIST, 'manifest.json'))) { console.error(`no built dist at ${SRC_DIST}`); process.exit(1); }
const DIST_FF = join(ROOT, 'dist-ff');

// 1. Copy the isolated build's dist → dist-ff.
rmSync(DIST_FF, { recursive: true, force: true });
cpSync(SRC_DIST, DIST_FF, { recursive: true });

// 2. Overlay the Firefox manifest (derived from the Chrome manifest.json).
const { toFirefoxManifest } = await import(join(ROOT, 'build-firefox-manifest.js'));
const chrome = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8'));
writeFileSync(join(DIST_FF, 'manifest.json'), JSON.stringify(toFirefoxManifest(chrome), null, 2));

// 3. Emit each app's collector bundle to /collectors/<slug>.js (packaged file, root-relative path
//    the FF registerCollectors() registers). registerContentScripts refuses a code string on FF.
mkdirSync(join(DIST_FF, 'collectors'), { recursive: true });
const slugs = slugArg
  ? slugArg.split(',').map(s => s.trim()).filter(Boolean)
  : readdirSync(join(ROOT, 'apps')).filter(s => existsSync(join(ROOT, 'apps', s, 'content', 'collector.bundle.js')));
const emitted = [];
for (const slug of slugs) {
  const bundle = join(ROOT, 'apps', slug, 'content', 'collector.bundle.js');
  if (!existsSync(bundle)) { console.warn(`[assemble-ff] ${slug}: no collector.bundle.js — skipped`); continue; }
  cpSync(bundle, join(DIST_FF, 'collectors', `${slug}.js`));
  emitted.push(slug);
}
console.log(`[assemble-ff] dist-ff ready: manifest overlaid, collectors emitted: ${emitted.join(', ') || '(none)'}`);
