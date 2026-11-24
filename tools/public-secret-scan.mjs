#!/usr/bin/env node
// public-secret-scan.mjs — the gate in front of the PUBLIC scraper-engine repo (#185, plan requirement 10: "a secret-scan
// pre-push hook / CI on the public repo"). Refuses (exit 2) when either scan finds anything:
//   1. tools/public-export.mjs scan on the tree at --rev: secret shapes, private IPs, home paths, and, when the untracked
//      .public-export-terms.json is present (on our publishing hosts only, never in the public repo), our instance
//      identity terms and hosts. In public CI the terms file is absent, so only the generic rules run.
//   2. gitleaks (default rules + .gitleaks.toml) over the pushed commits: <base>..<rev>, or all of <rev>'s history when
//      there is no base (a new branch / the first push). gitleaks missing = refused: the gate must not pass by default.
// Values are never printed (gitleaks --redact; the export scan prints counts only).
//
//   node tools/public-secret-scan.mjs --rev SHA [--base SHA]
// Used by tools/hooks/engine/pre-push (pushes to the public remote only) and .github/workflows/secret-scan.yml.
// GITLEAKS=/path/to/gitleaks overrides the binary (default: gitleaks on PATH).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const rev = opt('--rev');
const base = opt('--base');
if (!rev) { console.error('usage: public-secret-scan.mjs --rev SHA [--base SHA]'); process.exit(1); }
const TOP = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).stdout.trim();
const HERE = dirname(fileURLToPath(import.meta.url));
let failed = false;

// 1. export rules on the tree at rev, AS PUSHED: --keep-history, because the export's default re-baseline (#78 rev 3)
// would leave this repo's own migration files out of the scan, and in the public repo those are published files.
const ex = spawnSync(process.execPath, [join(HERE, 'public-export.mjs'), 'scan', TOP, '--ref', rev, '--keep-history'], { encoding: 'utf8' });
process.stdout.write(ex.stdout || ''); process.stderr.write(ex.stderr || '');
if (ex.status !== 0) { console.error(`public-secret-scan: export scan refused ${rev.slice(0, 12)} (exit ${ex.status})`); failed = true; }

// 2. gitleaks over the pushed commits
const GL = process.env.GITLEAKS || 'gitleaks';
const ver = spawnSync(GL, ['version'], { encoding: 'utf8' });
if (ver.status !== 0) {
  console.error(`public-secret-scan: gitleaks not found (${GL}); refusing. Install gitleaks 8.30.1 or set GITLEAKS.`);
  failed = true;
} else {
  const range = base && !/^0+$/.test(base) ? `${base}..${rev}` : rev;
  const dir = mkdtempSync(join(tmpdir(), 'pss-'));
  const report = join(dir, 'gitleaks.json');
  const gl = spawnSync(GL, ['git', TOP, '--no-banner', '--redact=100', '--config', join(TOP, '.gitleaks.toml'),
    '--log-opts', range, '--report-format', 'json', '--report-path', report, '--exit-code', '3'], { encoding: 'utf8' });
  let findings = [];
  try { findings = JSON.parse(readFileSync(report, 'utf8')); } catch {}
  rmSync(dir, { recursive: true, force: true });
  if (gl.status === 3 || findings.length) {
    console.error(`public-secret-scan: gitleaks found ${findings.length} in ${range}:`);
    for (const f of findings) console.error(`  ${f.RuleID}  ${f.File}:${f.StartLine}  (commit ${String(f.Commit).slice(0, 12)})`);
    failed = true;
  } else if (gl.status !== 0) {
    console.error(`public-secret-scan: gitleaks failed (exit ${gl.status}): ${(gl.stderr || '').trim().split('\n').pop()}`);
    failed = true;
  } else console.log(`public-secret-scan: gitleaks clean over ${range}`);
}
if (failed) { console.error('public-secret-scan: REFUSED. Fix the finding; never allowlist a real value.'); process.exit(2); }
console.log('public-secret-scan: ok');
