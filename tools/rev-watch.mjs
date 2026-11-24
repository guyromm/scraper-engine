#!/usr/bin/env node
// rev-watch.mjs — TELL THIS INSTANCE'S CLAUDE WHEN P2P BRINGS IN A NEW ENGINE / APP REV (2026-10-07).
//
// Peers used to coordinate by the user hand-copying "pull this, here's what changed" messages between
// the Claude sessions on each machine. This worker makes that semi-automatic: when P2P downloads commits
// into the DB's git store (scraper_git_ref / scraper_git_object — engine and every app), it reads the new
// commits' messages and types a summary into THIS session's Claude pane via notify-agent.sh, with the full
// messages written to .rev-watch/<ts>-<slug>.md. Claude then decides what to do (review, merge, build,
// pull the app rev) under its normal rules — this worker only INFORMS, it never merges or applies anything.
//
// WHAT COUNTS AS "FROM A PEER": a commit the local working repo (engine = this repo, app = apps/<slug>)
// does NOT already have. Our own pushes (./app push, app-dev, git push p2p://local) move the same refs but
// their commits exist locally, so they are recorded silently — no self-notification noise.
//
// ALSO, every cycle (2026-10-08 — the dev-instance operating mode, see CLAUDE.md "DEV INSTANCE"):
//   - re-asserts the persistent trust file (.dev-instance.json → tools/p2p-trust-sync.mjs), so trusted
//     peers stay trusted across DB wipes and peer-id rotation;
//   - alerts on every P2P code transfer that did NOT land cleanly (p2p_code_history: auto-pull/merge
//     with conflicts, refused, failed) — a diverged app needs a manual merge, and nothing else says so.
//
// Read-only on the DB apart from what p2p-trust-sync re-asserts: one small SELECT over scraper_git_ref per
// cycle (a few dozen rows), one over new p2p_code_history rows, plus a by-sha lookup of only the new
// commit objects. Heartbeat: .monitor-heartbeats/revs (watched by monitor-watchdog).
//   CfT_PORT=9223 node tools/rev-watch.mjs           (run as the `rev-watch` tmux worker)
import { execFileSync } from 'node:child_process';
import { inflateSync } from 'node:zlib';
import { mkdirSync, readFileSync, writeFileSync, existsSync, utimesSync, closeSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const INTERVAL_S = Number(process.env.INTERVAL || 120);
const MAX_COMMITS = 25;                                   // per ref change; older ones are summarised as "+N more"
const STATE_DIR = join(DIR, '.rev-watch');
const STATE = join(STATE_DIR, 'state.json');
const HB = join(DIR, '.monitor-heartbeats', 'revs');
mkdirSync(STATE_DIR, { recursive: true }); mkdirSync(dirname(HB), { recursive: true });

const say = (m) => console.log(`[rev-watch ${new Date().toTimeString().slice(0, 8)}] ${m}`);
const beat = () => { try { const t = new Date(); if (!existsSync(HB)) closeSync(openSync(HB, 'w')); utimesSync(HB, t, t); } catch {} };
const notify = (msg) => { try { execFileSync('bash', [join(DIR, 'tools/notify-agent.sh'), msg], { stdio: 'inherit' }); } catch (e) { say('notify failed: ' + e.message); } };
// Names a TRUSTED peer's pulled branch may carry: label and displayName from .dev-instance.json, normalized.
const trustedRemoteNames = () => {
  const out = new Set();
  try {
    const j = JSON.parse(readFileSync(join(DIR, '.dev-instance.json'), 'utf8'));
    for (const p of j.trustedPeers || []) for (const n of [p.label, p.displayName]) if (n) out.add(String(n).toLowerCase().replace(/[^a-z0-9]/g, ''));
  } catch {}
  return out;
};

function q(sql) {
  const out = execFileSync('node', [join(DIR, 'tools/db.mjs'), '--json', sql],
    { encoding: 'utf8', timeout: 60000, maxBuffer: 64 << 20, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const j = JSON.parse(out.slice(out.indexOf('[')));
  return Array.isArray(j) ? j : (j.rows || []);
}
const safe = (s) => /^[A-Za-z0-9_.\/-]+$/.test(s) ? s : null;   // ids/shas/refs come from the DB — never splice anything else

function localRepo(id) {
  if (id === 'engine') return DIR;
  const d = join(DIR, 'apps', id);
  return existsSync(join(d, '.git')) ? d : null;
}
function haveLocally(repo, sha) {
  if (!repo) return false;
  try { execFileSync('git', ['-C', repo, 'cat-file', '-e', sha + '^{commit}'], { stdio: 'ignore' }); return true; } catch { return false; }
}
function readCommit(id, sha) {
  const rows = q(`SELECT hex(content) AS h FROM scraper_git_object WHERE scraper_id='${id}' AND sha='${sha}' LIMIT 1`);
  if (!rows[0]?.h) return null;
  const raw = inflateSync(Buffer.from(rows[0].h, 'hex')).toString('utf8');
  const body = raw.slice(raw.indexOf('\0') + 1);
  const [hdr, ...msg] = body.split('\n\n');
  const parents = [...hdr.matchAll(/^parent ([0-9a-f]+)$/gm)].map((m) => m[1]);
  const author = (hdr.match(/^author (.+?) <[^>]*> (\d+)/m) || []);
  return { sha, parents, author: author[1] || '?', when: author[2] ? new Date(author[2] * 1000).toISOString().slice(0, 16).replace('T', ' ') : '?', message: msg.join('\n\n').trim() };
}
// New commits reachable from `head` but not from `stop`, and not already in the local repo (those are ours).
function newPeerCommits(id, head, stop, repo) {
  const out = [], seen = new Set(), queue = [head];
  let more = 0;
  while (queue.length) {
    const sha = queue.shift();
    if (!sha || seen.has(sha) || sha === stop) continue;
    seen.add(sha);
    if (haveLocally(repo, sha)) continue;                 // ours (or already pulled) — and so is its history
    if (out.length >= MAX_COMMITS) { more++; continue; }
    const c = readCommit(id, sha);
    if (!c) continue;                                     // object not in the store (shallow/partial) — stop this branch
    out.push(c);
    queue.push(...c.parents);
  }
  return { commits: out, more };
}

let state = {};
try { state = JSON.parse(readFileSync(STATE, 'utf8')); } catch {}
let firstRun = !Object.keys(state).length;
say(`watching scraper_git_ref every ${INTERVAL_S}s${firstRun ? ' (first run: recording baseline, no alerts)' : ''}`);

const PULL_OK = new Set(['ok', 'noop', 'ff', 'fast-forward', 'merged', 'clean', 'up-to-date']);

for (;;) {
  beat();
  // Persistent trust → DB (cheap; only sends a message when a trust row is missing).
  try { execFileSync('node', [join(DIR, 'tools/p2p-trust-sync.mjs')], { stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000, env: process.env }).toString().split('\n').filter(Boolean).forEach((l) => say(l)); }
  catch (e) { say('trust sync failed: ' + String(e.stdout || e.message || e).split('\n').filter(Boolean).pop()); }
  // P2P code transfers that did not land cleanly → Claude.
  try {
    const last = Number(state['#code_history_id'] ?? -1);
    const rows = q(`SELECT id, peer_label, slug, action, relation, conflicts, result, error, substr(to_head,1,8) AS head FROM p2p_code_history WHERE id > ${last < 0 ? '(SELECT COALESCE(MAX(id),0) FROM p2p_code_history)' : last} ORDER BY id LIMIT 50`);
    for (const r of rows) {
      state['#code_history_id'] = Math.max(Number(state['#code_history_id'] ?? 0), Number(r.id));
      if (!['auto-pull', 'merge', 'clone', 'pull-branch', 'fork'].includes(r.action)) continue;
      const bad = !PULL_OK.has(String(r.result || '').toLowerCase()) || Number(r.conflicts) > 0 || r.error;
      if (!bad) { say(`code transfer ok: ${r.action} ${r.slug} from ${r.peer_label || '?'} → ${r.result}${r.relation ? ' (' + r.relation + ')' : ''}`); continue; }
      notify(`P2P PULL PROBLEM (rev-watch): ${r.action} of '${r.slug}' from ${r.peer_label || 'a peer'} → ${r.result}${r.relation ? ' (' + r.relation + ')' : ''}${Number(r.conflicts) ? `, ${r.conflicts} conflict(s)` : ''}${r.error ? ': ' + String(r.error).slice(0, 200) : ''}${r.head ? ' @' + r.head : ''} — the peer's commits did NOT land; ${r.slug === 'engine' ? 'merge the engine rev by hand (needs the user\'s go)' : `merge apps/${r.slug} with the peer rev, verify migrations, push to p2p://local/${r.slug}`}.`);
    }
    if (rows.length) writeFileSync(STATE, JSON.stringify(state, null, 1));
    if (last < 0) { state['#code_history_id'] = Number(q(`SELECT COALESCE(MAX(id),0) AS m FROM p2p_code_history`)[0]?.m || 0); writeFileSync(STATE, JSON.stringify(state, null, 1)); }
  } catch (e) { say('code-history check failed: ' + String(e.message || e).split('\n')[0].slice(0, 160)); }
  try {
    const refs = q(`SELECT scraper_id, ref, sha FROM scraper_git_ref WHERE ref <> 'HEAD'`);
    let dirty = false;
    for (const { scraper_id: id0, ref: ref0, sha: sha0 } of refs) {
      const id = safe(id0), ref = safe(ref0), sha = safe(sha0);
      if (!id || !ref || !sha) continue;
      const key = `${id} ${ref}`, old = state[key];
      if (old === sha) continue;
      // REMOTE-TRACKING NOISE (2026-10-08): app stores carry refs/remotes/origin/*, scraper-engine/*, */peers/* from
      // the apps' old git history; when a peer pull moved them we alerted "17 peer commits" of months-old
      // app-dev history. Only branches (refs/heads/*) and a TRUSTED peer's pulled branch
      // (refs/remotes/<trusted label|displayName>/*, made by p2p:pull-peer-branch) are revs to act on.
      if (ref.startsWith('refs/remotes/')) {
        const remote = ref.split('/')[2] || '';
        const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!trustedRemoteNames().has(norm(remote)) || ref.includes('/peers/')) { state[key] = sha; dirty = true; say(`${key}: remote-tracking ref moved — not a peer rev, no alert`); continue; }
      }
      state[key] = sha; dirty = true;
      if (firstRun) continue;
      const repo = localRepo(id);
      const found = newPeerCommits(id, sha, old, repo);
      // One alert per COMMIT, not per ref: a pull moves several refs (refs/heads/master AND
      // refs/remotes/origin/master) to the same commits, which used to alert twice.
      const seenSet = new Set(state['#alerted'] || []);
      const commits = found.commits.filter((c) => !seenSet.has(c.sha)), more = found.more;
      if (!commits.length) { say(`${key}: ${old?.slice(0, 7) || 'new'} → ${sha.slice(0, 7)} (${found.commits.length ? 'already alerted' : 'own push'} — no alert)`); continue; }
      state['#alerted'] = [...seenSet, ...commits.map((c) => c.sha)].slice(-500);
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const file = join(STATE_DIR, `${ts}Z-${id}.md`);   // UTC (the Z), unique per alert
      writeFileSync(file, [
        `# P2P brought new ${id === 'engine' ? 'ENGINE' : 'APP'} commits: ${id}`,
        `ref \`${ref}\`: ${old ? old.slice(0, 10) : '(new ref)'} → ${sha.slice(0, 10)}  (local repo: ${repo || 'none'})`, '',
        ...commits.map((c) => `## ${c.sha.slice(0, 10)} — ${c.author}, ${c.when}\n\n${c.message}\n`),
        more ? `(+${more} older commits not shown)` : '',
      ].join('\n'));
      const subjects = commits.map((c) => `[${c.sha.slice(0, 7)} ${c.message.split('\n')[0].slice(0, 110)}]`).join(' ');
      const action = id === 'engine'
        ? 'ENGINE: integrate per CLAUDE.md DEV INSTANCE MODE (review the diff — a CLAUDE.md/permission change needs the user\'s OK; merge into ext-sqlite, check-app-migrations, build, restart changed workers, push to p2p://local/engine); never let autoupdate apply a diverged head blindly.'
        : `APP: integrate per CLAUDE.md DEV INSTANCE MODE (bring apps/${id} to the store head, tools/check-app-migrations.mjs apps/${id}, push p2p); destructive/heavy migrations need consent.`;
      // Retrieval keyed on the COMMIT ID (stable everywhere), not on this alert's file name.
      const r = repo || (id === 'engine' ? DIR : join(DIR, 'apps', id));
      const remote = id === 'engine' ? 'p2p://local/engine' : `p2p://local/${id}`;
      const fetchRef = ref.startsWith('refs/heads/') ? ref.slice(11) : null;
      const show = `git -C ${r} show --stat ${commits[0].sha}` + (fetchRef ? ` (if missing: git -C ${r} fetch ${remote} ${fetchRef})` : '');
      notify(`P2P NEW REV (rev-watch): ${id} ${ref} ${old ? old.slice(0, 7) : 'new'}→${sha.slice(0, 7)}, ${commits.length}${more ? '+' + more : ''} peer commit(s): ${subjects} — inspect: ${show} — full messages: ${file} (alert time ${ts.replace(/-(\d\d)-(\d\d)$/, ':$1:$2')}Z UTC) — ${action}`.slice(0, 2500));
    }
    if (dirty) writeFileSync(STATE, JSON.stringify(state, null, 1));
    if (firstRun) { say(`baseline recorded for ${Object.keys(state).length} refs`); firstRun = false; }
  } catch (e) {
    say('probe failed (Chrome down / DB busy?): ' + String(e.message || e).split('\n')[0].slice(0, 160));
  }
  if (process.env.REV_WATCH_ONCE === '1') break;        // one cycle (testing / manual check)
  await new Promise((r) => setTimeout(r, INTERVAL_S * 1000));
}
