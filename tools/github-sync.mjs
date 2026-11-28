#!/usr/bin/env node
// GITHUB SYNC (#185/1): keep the engine's public GitHub copy current, one commit per merged review.
//
// The public repo is NOT our history: our commits carry per-instance author addresses and the tree differs from the
// public build. So, as for the first publish, each sync builds the PUBLIC TREE of an engine ref with
// tools/public-export.mjs build (exclusions, scrub, secret + identity scan; it refuses on any blocker) and adds ONE
// commit on the public master: tree = that build, parent = the public master's current tip, author = the tip's author
// (the public noreply identity), message = the ref's subject, signed with this instance's commit-signing key.
// Fast-forward push only. Nothing in this repo changes (no refs, no index): the commit is made in a separate bare
// mirror under ~/.cache/github-sync/.
//
// Settings (per instance, untracked): .dev-instance.json "githubSync": {"url": "<ssh url>", "key": "<ssh key path>"}.
// Usage: node tools/github-sync.mjs [--ref ext-sqlite] [--dry-run]
// Run after each merged review (part of the merge steps), from a host whose .dev-instance.json has githubSync.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ENGINE_ROOT: the live repo (its untracked .dev-instance.json and terms file), e.g. when running a worktree copy.
const ROOT = process.env.ENGINE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const REF = opt('--ref', 'ext-sqlite');
const DRY = args.includes('--dry-run');
const die = (m) => { console.error('github-sync: ' + m); process.exit(2); };

const inst = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, '.dev-instance.json'), 'utf8')); } catch { return {}; } })();
const cfg = inst.githubSync || {};
if (!cfg.url || !cfg.key) die('no githubSync {url, key} in .dev-instance.json on this instance');
const key = cfg.key.replace(/^~(?=\/)/, os.homedir());
if (!fs.existsSync(key)) die('githubSync.key does not exist');
const sshEnv = { ...process.env, GIT_SSH_COMMAND: `ssh -i ${JSON.stringify(key)} -o IdentitiesOnly=yes -o BatchMode=yes` };

const git = (repoArgs, gargs, extra = {}) => execFileSync('git', [...repoArgs, ...gargs],
  { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...extra }).trim();
const main = (g, e) => git(['-C', ROOT], g, e);

const sha = main(['rev-parse', '--verify', REF + '^{commit}']);
const rawSubject = main(['log', '-1', '--format=%s', sha]);

// The message must pass the same identity scan as the tree.
const termsFile = process.env.PUBLIC_EXPORT_TERMS || path.join(ROOT, '.public-export-terms.json');
let terms;
try { terms = JSON.parse(fs.readFileSync(termsFile, 'utf8')); } catch { die('no ' + path.basename(termsFile) + ': the identity scan cannot run'); }
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The tree's scrub (the terms file's "replace" pairs) applies to the message too, then the scan.
let subject = rawSubject;
for (const [a, b] of (terms.replace || [])) if (a) subject = subject.replace(new RegExp(`(?<![A-Za-z0-9])${esc(a)}(?![A-Za-z0-9])`, 'gi'), b);
const hit = [...(terms.identity || []), ...(terms.hosts || [])].filter(Boolean)
  .some((t) => new RegExp(`(?<![A-Za-z0-9])${esc(t)}(?![A-Za-z0-9])`, 'i').test(subject));
if (hit) die(`the subject of ${sha.slice(0, 7)} has an identity/host term; not published (fix the next merge message)`);

// Mirror of the public repo.
const mirror = path.join(os.homedir(), '.cache', 'github-sync', 'scraper-engine.git');
if (!fs.existsSync(mirror)) { fs.mkdirSync(path.dirname(mirror), { recursive: true }); git([], ['init', '-q', '--bare', mirror]); }
const mg = (g, e) => git(['-C', mirror], g, e);
mg(['fetch', '-q', '--no-tags', cfg.url, '+refs/heads/master:refs/heads/master'], { env: sshEnv });
const tip = mg(['rev-parse', 'refs/heads/master']);

// Public build of the ref.
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'github-sync-'));
const cleanup = () => fs.rmSync(out, { recursive: true, force: true });
try {
  execFileSync('node', [path.join(ROOT, 'tools', 'public-export.mjs'), 'build', ROOT, '--ref', sha, '--out', path.join(out, 'tree')],
    { stdio: ['ignore', 'pipe', 'inherit'] });
} catch { cleanup(); die('public-export build refused (see above); nothing published'); }

const index = path.join(out, 'index');
const ie = { env: { ...process.env, GIT_INDEX_FILE: index } };
mg(['--work-tree', path.join(out, 'tree'), 'add', '-A', '-f', '.'], ie);
const tree = mg(['write-tree'], ie);
cleanup();
if (tree === mg(['rev-parse', tip + '^{tree}'])) { console.log(`up to date: public master ${tip.slice(0, 7)} already has the tree of ${sha.slice(0, 7)}`); process.exit(0); }

// Same public identity as the current tip; signed like the public root.
const [an, ae] = mg(['log', '-1', '--format=%an%x00%ae', tip]).split('\0');
const signingKey = main(['config', '--get', 'user.signingkey']);
const env = { ...process.env, GIT_AUTHOR_NAME: an, GIT_AUTHOR_EMAIL: ae, GIT_COMMITTER_NAME: an, GIT_COMMITTER_EMAIL: ae };
const commit = git(['-C', mirror, '-c', 'gpg.format=ssh', '-c', `user.signingkey=${signingKey}`],
  ['commit-tree', tree, '-p', tip, '-S', '-m', subject], { env });
mg(['update-ref', 'refs/heads/master', commit, tip]);
const files = mg(['diff', '--name-only', tip, commit]).split('\n').filter(Boolean).length;
console.log(`${DRY ? 'would publish' : 'publishing'} ${commit.slice(0, 7)} on ${tip.slice(0, 7)}: "${subject}" (${files} files changed, from ${sha.slice(0, 7)})`);
if (DRY) { mg(['update-ref', 'refs/heads/master', tip, commit]); process.exit(0); }
mg(['push', '-q', cfg.url, `${commit}:refs/heads/master`], { env: sshEnv });
console.log('pushed');
