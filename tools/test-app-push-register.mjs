#!/usr/bin/env node
// `./app <slug> push` registers a first-pushed app (#185): the scraper row is created from the committed manifest.json,
// DISABLED, and the git objects are keyed by the manifest's scraperId. Runs tools/app.mjs for real against a node:sqlite
// stand-in for tools/db.mjs (same flags: -tA / --json, SQL as argv or stdin), in a temp copy of the tree.
// Usage: node tools/test-app-push-register.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, symlinkSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const T = mkdtempSync(join(tmpdir(), 'app-push-reg-'));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ok  ', m); } else { fail++; console.log('  FAIL', m); } };

try {
  // temp tree: a real copy of app.mjs (so its ROOT is the temp dir), the rest linked
  mkdirSync(join(T, 'tools'));
  copyFileSync(join(REPO, 'tools/app.mjs'), join(T, 'tools/app.mjs'));
  for (const f of readdirSync(join(REPO, 'tools'))) if (f !== 'app.mjs' && f !== 'db.mjs') symlinkSync(join(REPO, 'tools', f), join(T, 'tools', f));
  for (const d of ['src', 'sql', 'node_modules', 'package.json']) symlinkSync(join(REPO, d), join(T, d));
  const DB = join(T, 'db.sqlite');
  const db = new DatabaseSync(DB);
  for (const t of ['scraper', 'scraper_git_object', 'scraper_git_ref']) db.exec(readFileSync(join(REPO, 'sql/schema', `${t}.TABLE.sql`), 'utf8'));
  db.exec(`INSERT INTO scraper (id, scraper_id, table_prefix, enabled) VALUES ('other','other','oth_',1)`);
  db.close();
  writeFileSync(join(T, 'tools/db.mjs'), `
import { DatabaseSync } from 'node:sqlite'; import { readFileSync } from 'node:fs';
const a = process.argv.slice(2); const json = a.includes('--json'); const sql = a.filter(x => !x.startsWith('-'))[0] ?? readFileSync(0, 'utf8');
const db = new DatabaseSync(${JSON.stringify(DB)});
const st = db.prepare(sql);
if (/^\\s*(SELECT|WITH)/i.test(sql)) { const rows = st.all(); process.stdout.write(json ? JSON.stringify(rows) : rows.map(r => Object.values(r).join('|')).join('\\n')); }
else { st.run(); if (json) process.stdout.write('[]'); }
`);
  const q = (s) => { const d = new DatabaseSync(DB); try { return d.prepare(s).all(); } finally { d.close(); } };
  const app = (...args) => { try { return { out: execFileSync('node', [join(T, 'tools/app.mjs'), ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), code: 0 }; }
                              catch (e) { return { out: String(e.stdout) + String(e.stderr), code: e.status }; } };
  const mkRepo = (name, manifest) => {
    const d = join(T, 'apps', name); mkdirSync(d, { recursive: true });
    if (manifest) writeFileSync(join(d, 'manifest.json'), JSON.stringify(manifest, null, 2));
    writeFileSync(join(d, 'README.md'), `# ${name}\n`);
    const g = (...x) => execFileSync('git', ['-C', d, ...x], { stdio: 'ignore' });
    g('init', '-q', '-b', 'master'); g('add', '-A'); g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
    return d;
  };

  console.log('first push of a cloned app');
  const d1 = mkRepo('demo', { scraperId: 'demo-app', name: 'Demo', description: 'A demo', tablePrefix: 'demo_' });
  const head = execFileSync('git', ['-C', d1, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const r1 = app('demo', 'push');
  ok(r1.code === 0, `push exits 0 (${r1.code})${r1.code ? ': ' + r1.out.slice(-300) : ''}`);
  const row = q(`SELECT * FROM scraper WHERE id='demo'`)[0];
  ok(row && row.enabled === 0, 'row created, disabled');
  ok(row?.scraper_id === 'demo-app' && row?.table_prefix === 'demo_' && row?.name === 'Demo', 'scraper_id, prefix, name from the manifest');
  ok(row?.installed_sha === head, 'installed_sha = pushed HEAD');
  ok(row?.source_kind === 'local' && row?.source_ref === null, "source_kind 'local', no host path stored");
  ok(q(`SELECT COUNT(*) n FROM scraper_git_object WHERE scraper_id='demo-app'`)[0].n > 0 && q(`SELECT COUNT(*) n FROM scraper_git_object WHERE scraper_id='demo'`)[0].n === 0,
     "objects keyed by the manifest's scraperId");
  ok(/registered 'demo'.*DISABLED/.test(r1.out), 'push says it registered the app disabled');

  console.log('second push keeps the row');
  const r2 = app('demo', 'push');
  ok(r2.code === 0 && !/registered/.test(r2.out), 'no re-registration');
  ok(q(`SELECT enabled FROM scraper WHERE id='demo'`)[0].enabled === 0, 'still disabled');

  console.log('refusals');
  mkRepo('nomani', null);
  const r3 = app('nomani', 'push');
  ok(r3.code !== 0 && /no readable manifest\.json/.test(r3.out) && !q(`SELECT 1 FROM scraper WHERE id='nomani'`).length, 'no manifest: refused, no row');
  mkRepo('badpfx', { tablePrefix: 'Bad-' });
  const r4 = app('badpfx', 'push');
  ok(r4.code !== 0 && /no valid tablePrefix/.test(r4.out), 'invalid tablePrefix: refused');
  mkRepo('clash', { tablePrefix: 'oth_' });
  const r5 = app('clash', 'push');
  ok(r5.code !== 0 && /already used by installed app 'other'/.test(r5.out) && !q(`SELECT 1 FROM scraper WHERE id='clash'`).length, 'prefix clash: refused, no row');
} finally {
  rmSync(T, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
