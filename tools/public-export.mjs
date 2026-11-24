#!/usr/bin/env node
// public-export.mjs — build the public tree of a repo (the engine or an app) and scan it for anything that must not be
// published. Plan: the scraper-engine public-release plan, sections 11.2 and 12 (board task 185, step 5).
//
// The public repo is ONE squashed root per repo, made from the CURRENT tree only (no history goes public), so only the
// tip tree needs scanning. The tree is the repo's tracked files at a ref, minus the exclusions in
// tools/public-export.config.json.
//
//   node tools/public-export.mjs scan  <repo> [--ref HEAD] [--scrub] [--report FILE] [--values] [--terms FILE]
//   node tools/public-export.mjs build <repo> --out DIR [--ref HEAD]   (refuses when the scan finds a blocker)
//
// RE-BASELINE (the maintainer, #185 11-22: no project/client/user specific info in the public histories). Every migration-managed
// package in the tree (a <dir>/schema-history.json: the engine's sql/migrations/, an app's migrations/) is published as
// a NEW EPOCH with ONE baseline entry, the last recorded schema, and none of the old NNNN_*.up/down.sql files: the same
// result as tools/new-app-migration.mjs --rebaseline (review #220), done here in memory so the scan reads exactly what
// is published. Installs on the old history adopt the epoch on their next boot (src/db/app-migrations.js). After
// writing, build runs the migration checker on each re-baselined package and refuses on any error. --keep-history
// (scan only) shows the tree with the old history instead.
//
// scan: prints counts per category and per file. Values are NEVER printed for the 'secret' category. --values prints
// file:line and the matched text for the other categories, for a local review only (not for the board).
//
// Instance-identity terms (account names, peer names, hostnames, our domains, people's names) are NOT in this file and
// NOT in the tracked config: naming them here would publish them. They come from an untracked JSON file,
// .public-export-terms.json in the engine root (gitignored; or --terms FILE / $PUBLIC_EXPORT_TERMS): {"identity": ["...", ...], "hosts": ["...", ...]}.
// Without it the scan still runs the generic rules and says that the identity scan was skipped. The same file's
// "replace": [["term", "neutral"], ...] is the scrub the build applies (scan --scrub shows what is left after it).
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, symlinkSync, chmodSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_ROOT = resolve(HERE, '..');

// Generic rules. 'secret' and 'path' and 'ip' block a build; the review categories are listed for a human to clear.
export const RULES = [
  { cat: 'secret', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g },
  { cat: 'secret', re: /AGE-SECRET-KEY-1[0-9A-Z]{20,}/g },
  { cat: 'secret', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },   // a JWT
  { cat: 'secret', re: /\bgh[pousr]_[A-Za-z0-9]{30,}/g },
  { cat: 'secret', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { cat: 'secret', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { cat: 'secret', re: /\bsk-[A-Za-z0-9_-]{24,}/g },
  { cat: 'secret', re: /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token)\b\s*[:=]\s*['"][^'"\s$<{]{8,}['"]/gi },
  { cat: 'ip', re: /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/g },
  { cat: 'path', re: /\/home\/[a-z_][a-z0-9_.-]*\//g },
  { cat: 'path', re: /\/Users\/[A-Za-z0-9_.-]+\//g },
  { cat: 'email', re: /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
  { cat: 'phone', re: /(?:\+972[- ]?|\b0)5\d[- ]?\d{3}[- ]?\d{4}\b/g },
  { cat: 'long-id', re: /(?<![\w.])\d{15,19}(?![\w.])/g },   // FB/IG object ids; review, many are fixtures
];
export const BLOCKING = new Set(['secret', 'ip', 'path', 'identity', 'host', 'code-scrub']);

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

export function termRules(terms) {
  const out = [];
  for (const t of terms?.identity || []) if (t) out.push({ cat: 'identity', re: new RegExp(`(?<![A-Za-z0-9])${escapeRe(t)}(?![A-Za-z0-9])`, 'gi') });
  for (const t of terms?.hosts || []) if (t) out.push({ cat: 'host', re: new RegExp(escapeRe(t), 'gi') });
  return out;
}

// The scrub (build, and scan --scrub): terms.replace is [[from, to], ...], applied longest first with the identity
// word boundary, case-insensitive. Published migrations are never rewritten: peers checksum their UP text, so a changed
// migration would be flagged; their hits stay findings for the owner's review. A replacement on a CODE line (not a
// comment or prose) is reported as 'code-scrub', a blocker: renaming a value in code changes behavior, so it needs a
// source fix, or an entry in terms.codeReplace when the name can be renamed across the whole published tree at once.
// The word boundary is a letter or digit only: '_' is NOT part of a word, so a term inside a snake_case name
// (term_about_targets) is found and scrubbed too (11-23: three such hits had passed the scan).
const NO_SCRUB = /(^|\/)migrations\//;
const HISTORY = /(^|\/)schema-history\.json$/;
const MIGRATION_SQL = /^\d{4}_[a-z0-9_]+\.(up|down)\.sql$/;

// The re-baselined history text for one schema-history.json (see the header). Throws on a history it cannot read.
export function rebaselineHistory(text, createdAt) {
  const h = JSON.parse(text);
  const ents = h?.entries;
  if (!Array.isArray(ents) || !ents.length || !ents[ents.length - 1]?.spec) throw new Error('no entries with a spec');
  const last = ents[ents.length - 1];
  const epoch = Number(h.epoch || 0) + 1;
  const out = { format: h.format ?? 1, epoch, entries: [{ id: 0, name: 'baseline', destructive: false, createdAt, spec: last.spec }] };
  return { text: JSON.stringify(out, null, 1) + '\n', epoch, fromId: last.id, fromName: last.name };
}

// Plan the re-baseline over a public file list: which history files to rewrite, which migration files to drop.
export function planRebaseline(files) {
  const dirs = files.filter((f) => HISTORY.test(f)).map((f) => f.slice(0, f.length - 'schema-history.json'.length));
  const drop = new Set(files.filter((f) => dirs.some((d) => f.startsWith(d) && !f.slice(d.length).includes('/') && MIGRATION_SQL.test(f.slice(d.length)))));
  return { dirs, drop };
}
const PROSE = /\.(md|txt|html?)$/i;
export function isCommentAt(line, idx, inBlock = false) {
  // inBlock: the line starts inside a /* ... */ block opened on an earlier line.
  const before = line.slice(0, idx);
  const open = before.lastIndexOf('/*'), close = before.lastIndexOf('*/');
  if (inBlock && close < 0) return true;
  if (open > close) return true;
  const t = line.trimStart();
  if (/^(\/\/|\*(?!\/)|#|--|<!--)/.test(t)) return true;
  if (/^"_doc"\s*:/.test(t)) return true;   // JSON doc strings are prose (manifests, configs)
  return /(\/\/|\s#|\s--)/.test(before);
}
// Is the end of this line inside an unclosed /* block, given the state at its start?
function blockAfter(line, inBlock) {
  for (let i = 0; i < line.length - 1; i++) {
    const two = line.slice(i, i + 2);
    if (!inBlock && two === '/*') { inBlock = true; i++; } else if (inBlock && two === '*/') { inBlock = false; i++; }
  }
  return inBlock;
}
// codePairs (terms.codeReplace): exact names that are safe to rename EVERYWHERE, code included, because the whole
// published tree is renamed together (e.g. a backup folder name or a marker flag that names the instance). They are
// applied first and never flagged; terms.replace stays comment/prose-only, and a term left in code still blocks.
// The export's scrub of ONE file, exactly as scanRepo/build apply it: migrations/ and the config's noScrub files verbatim,
// prose rules for .md/.txt/.html. Also used by tools/code-cutover.mjs to carry an instance's uncommitted edits onto the
// public text of the same file.
export function scrubFile(f, text, terms, noScrub = new Set()) {
  if (!(terms?.replace || terms?.codeReplace) || NO_SCRUB.test(f) || noScrub.has(f)) return { text, replaced: 0, codeLines: [] };
  return scrubText(text, terms.replace, { prose: PROSE.test(f), codePairs: terms.codeReplace });
}

export function scrubText(text, pairs, { prose = false, codePairs = [] } = {}) {
  const mk = (list, code) => [...(list || [])].filter(([f]) => f).sort((a, b) => b[0].length - a[0].length)
    .map(([f, to]) => ({ re: new RegExp(`(?<![A-Za-z0-9])${escapeRe(f)}(?![A-Za-z0-9])`, 'gi'), to, code }));
  const rules = [...mk(codePairs, true), ...mk(pairs, false)];
  let replaced = 0;
  const codeLines = [];
  let inBlock = false;
  const lines = text.split('\n').map((ln, i) => {
    const startBlock = inBlock;
    inBlock = blockAfter(ln, inBlock);
    let out = ln;
    for (const r of rules) {
      out = out.replace(r.re, (m, ...a) => {
        const off = a[a.length - 2];
        if (!r.code && !prose && !isCommentAt(out, off, startBlock)) codeLines.push(i + 1);
        replaced++;
        return r.to;
      });
    }
    return out;
  });
  return { text: lines.join('\n'), replaced, codeLines: [...new Set(codeLines)] };
}

// Scan one file's text; returns [{cat, line, text}] (text kept for --values; never printed for secrets).
export function scanText(text, rules) {
  const hits = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    for (const r of rules) {
      r.re.lastIndex = 0;
      let m;
      while ((m = r.re.exec(ln))) {
        hits.push({ cat: r.cat, line: i + 1, text: m[0] });
        if (m[0].length === 0) r.re.lastIndex++;
      }
    }
  }
  return hits;
}

function git(repo, args, opts = {}) {
  return execFileSync('git', ['-C', repo, ...args], { maxBuffer: 1 << 30, ...opts });
}

export function loadConfig() {
  const p = join(HERE, 'public-export.config.json');
  return JSON.parse(readFileSync(p, 'utf8'));
}

// git file modes at ref (path -> '100644' | '100755' | '120000'). build keeps them: a symlink stays a symlink (its blob is
// the target path) and a script stays executable. Without this the export wrote the engine's 6 symlinks (./app, ./psql, ...)
// as text files holding their target path, and every script lost its executable bit.
export function fileModes(repo, ref) {
  const out = new Map();
  for (const ent of git(repo, ['ls-tree', '-r', '-z', ref]).toString('utf8').split('\0').filter(Boolean)) {
    const tab = ent.indexOf('\t');
    out.set(ent.slice(tab + 1), ent.split(' ')[0]);
  }
  return out;
}

// Tracked files at ref minus the repo kind's exclusions (prefix match on a path or a directory ending in '/').
export function publicFiles(repo, ref, excludes) {
  const all = git(repo, ['ls-tree', '-r', '-z', '--name-only', ref]).toString('utf8').split('\0').filter(Boolean);
  const ex = excludes || [];
  return all.filter((f) => !ex.some((e) => (e.endsWith('/') ? f.startsWith(e) : f === e)));
}

function repoKind(repo) {
  return existsSync(join(repo, 'manifest.json')) && existsSync(join(repo, 'src', 'background')) ? 'engine' : 'app';
}

let TERMS_PATH = process.env.PUBLIC_EXPORT_TERMS || join(ENGINE_ROOT, '.public-export-terms.json');
function loadTerms() {
  const p = TERMS_PATH;
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

export function scanRepo(repo, ref = 'HEAD', { scrub = false, rebaseline = true } = {}) {
  const cfg = loadConfig();
  const kind = repoKind(repo);
  // Per-app exclusions (cfg.apps.<scraperId>.exclude), e.g. config seeds that are one user's choices (target pages,
  // search terms): a public install starts empty and the user adds their own in the UI.
  let appId = null;
  if (kind === 'app') try { appId = JSON.parse(git(repo, ['show', `${ref}:manifest.json`]).toString('utf8')).scraperId || null; } catch {}
  const excludes = [...(cfg.common?.exclude || []), ...(cfg[kind]?.exclude || []), ...((appId && cfg.apps?.[appId]?.exclude) || [])];
  const all = publicFiles(repo, ref, excludes);
  const plan = rebaseline ? planRebaseline(all) : { dirs: [], drop: new Set() };
  const files = all.filter((f) => !plan.drop.has(f));
  const createdAt = git(repo, ['log', '-1', '--format=%cI', ref]).toString().trim();
  const rebased = [];
  const terms = loadTerms();
  const rules = [...RULES, ...termRules(terms)];
  const allow = (cfg.allow || []).map((a) => ({ file: a.file, cat: a.cat, why: a.why }));
  // noScrub: files published VERBATIM, each with a reason (e.g. signers/allowed_signers, whose principals are the
  // instance names on purpose: the maintainer, plan 13.6 d). Their findings still show unless an 'allow' entry clears them.
  const noScrub = new Set((cfg.noScrub || []).map((n) => n.file));
  const perFile = [];
  const out = new Map();   // file -> text to publish (scrubbed when scrub is on)
  let binary = 0, replaced = 0;
  for (const f of files) {
    const buf = git(repo, ['show', `${ref}:${f}`]);
    if (buf.includes(0)) { binary++; out.set(f, buf); continue; }
    let text = buf.toString('utf8');
    const hits = [];
    if (rebaseline && HISTORY.test(f)) {
      const r = rebaselineHistory(text, createdAt);
      text = r.text;
      rebased.push({ dir: f.slice(0, f.length - 'schema-history.json'.length), epoch: r.epoch, fromId: r.fromId, fromName: r.fromName });
    }
    if (scrub) {
      const r = scrubFile(f, text, terms, noScrub);
      text = r.text; replaced += r.replaced;
      for (const line of r.codeLines) hits.push({ cat: 'code-scrub', line, text: '' });
    }
    out.set(f, scrub || rebaseline ? Buffer.from(text, 'utf8') : buf);
    hits.push(...scanText(text, rules));
    const kept = hits.filter((h) => !allow.some((a) => a.cat === h.cat && (a.file.endsWith('/') ? f.startsWith(a.file) : a.file === f)));
    if (kept.length) perFile.push({ file: f, hits: kept });
  }
  return { repo, ref, kind, files: files.length, binary, excluded: excludes, identityScan: !!terms, scrubbed: scrub, replaced, rebased, dropped: [...plan.drop], perFile, out, modes: fileModes(repo, ref) };
}

export function summarize(res) {
  const byCat = {};
  for (const { file, hits } of res.perFile) for (const h of hits) {
    const c = (byCat[h.cat] ||= { matches: 0, files: new Set() });
    c.matches++; c.files.add(file);
  }
  return Object.fromEntries(Object.entries(byCat).map(([k, v]) => [k, { matches: v.matches, files: v.files.size }]));
}

function printScan(res, { values }) {
  const sum = summarize(res);
  console.log(`repo ${res.repo} @ ${res.ref} (${res.kind}): ${res.files} public files (${res.binary} binary, not scanned)`);
  console.log(`excluded: ${res.excluded.join(', ') || '(none)'}`);
  if (!res.identityScan) console.log('identity/host scan SKIPPED: no .public-export-terms.json in the engine root');
  for (const b of res.rebased || []) console.log(`re-baselined ${b.dir || './'}: epoch ${b.epoch}, baseline = entry ${b.fromId} ('${b.fromName}')`);
  if (res.dropped?.length) console.log(`old migration files left out: ${res.dropped.length}`);
  if (res.scrubbed) console.log(`scrubbed: ${res.replaced} replacements (migrations/ left as is); findings below are what remains`);
  const cats = Object.keys(sum).sort();
  if (!cats.length) console.log('no findings');
  for (const c of cats) console.log(`${BLOCKING.has(c) ? 'BLOCK ' : 'review'} ${c.padEnd(9)} ${String(sum[c].matches).padStart(6)} matches in ${sum[c].files} files`);
  console.log('per file:');
  for (const { file, hits } of res.perFile) {
    const cnt = {};
    for (const h of hits) cnt[h.cat] = (cnt[h.cat] || 0) + 1;
    console.log(`  ${file}: ${Object.entries(cnt).map(([k, v]) => `${k} ${v}`).join(', ')}`);
    if (values) for (const h of hits) if (h.cat !== 'secret') console.log(`      ${h.line}: [${h.cat}] ${h.text}`);
  }
}

export function blockers(res) {
  return Object.entries(summarize(res)).filter(([c]) => BLOCKING.has(c));
}

function build(repo, ref, out) {
  const res = scanRepo(repo, ref, { scrub: true });
  const b = blockers(res);
  if (b.length) {
    printScan(res, { values: false });
    console.error(`refused: ${b.map(([c, v]) => `${c} ${v.matches}`).join(', ')} blocking matches remain`);
    process.exit(2);
  }
  if (!res.identityScan) { console.error('refused: the identity scan did not run (.public-export-terms.json missing)'); process.exit(2); }
  if (existsSync(out) && readdirSync(out).length) { console.error(`refused: ${out} exists and is not empty`); process.exit(2); }
  mkdirSync(out, { recursive: true });
  for (const [f, buf] of res.out) {
    const dst = join(out, f);
    mkdirSync(dirname(dst), { recursive: true });
    const mode = res.modes.get(f);
    if (mode === '120000') { symlinkSync(buf.toString('utf8'), dst); continue; }   // the blob is the link target
    writeFileSync(dst, buf);
    if (mode === '100755') chmodSync(dst, 0o755);
  }
  // Every re-baselined package must pass the migration checker as published (baseline = schema/, valid epoch history).
  // The checker is the exported engine's own when there is one, else this engine's (an app export);
  // $PUBLIC_EXPORT_CHECKER overrides both.
  const checker = process.env.PUBLIC_EXPORT_CHECKER
    || (existsSync(join(out, 'tools', 'check-app-migrations.mjs')) ? join(out, 'tools', 'check-app-migrations.mjs') : join(HERE, 'check-app-migrations.mjs'));
  for (const b of res.rebased) {
    const pkgDir = join(out, b.dir.replace(/(^|\/)(sql\/)?migrations\/$/, '') || '.');
    try {
      execFileSync(process.execPath, [checker, pkgDir], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      console.error(`refused: the migration checker failed on the re-baselined ${b.dir} in ${out} (left there for inspection):\n${(e.stdout || '').toString()}${(e.stderr || '').toString()}`);
      process.exit(2);
    }
    console.log(`checked: ${b.dir} re-baselined to epoch ${b.epoch} passes the migration checker`);
  }
  const tip = git(repo, ['rev-parse', ref]).toString().trim();
  writeFileSync(join(out, '.public-export.json'), JSON.stringify({ source_tip: tip, files: res.files, rebased: res.rebased }, null, 2) + '\n');
  console.log(`wrote ${res.files} files to ${out} from ${tip}. Commit it as the squashed root after review; the source tip is in .public-export.json (not part of the commit).`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, repoArg, ...rest] = process.argv.slice(2);
  const opt = (k) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : undefined; };
  if (!cmd || !repoArg || !['scan', 'build'].includes(cmd)) {
    console.error('usage: public-export.mjs scan|build <repo> [--ref R] [--scrub] [--keep-history] [--out DIR] [--report FILE] [--values] [--terms FILE]');
    process.exit(1);
  }
  const repo = resolve(repoArg);
  if (opt('--terms')) TERMS_PATH = resolve(opt('--terms'));
  const ref = opt('--ref') || 'HEAD';
  if (cmd === 'scan') {
    const res = scanRepo(repo, ref, { scrub: rest.includes('--scrub'), rebaseline: !rest.includes('--keep-history') });
    printScan(res, { values: rest.includes('--values') });
    const rp = opt('--report');
    if (rp) {
      const { out: _o, modes: _m, ...meta } = res;
      const redacted = { ...meta, perFile: res.perFile.map(({ file, hits }) => ({ file, hits: hits.map(({ cat, line }) => ({ cat, line })) })) };
      writeFileSync(rp, JSON.stringify({ summary: summarize(res), ...redacted }, null, 2) + '\n');
    }
    process.exit(blockers(res).length ? 2 : 0);
  } else {
    const out = opt('--out');
    if (!out) { console.error('build needs --out DIR'); process.exit(1); }
    build(repo, ref, resolve(out));
  }
}
