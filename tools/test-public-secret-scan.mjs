#!/usr/bin/env node
// test-public-secret-scan.mjs — the public-repo gate (tools/public-secret-scan.mjs, #185 req. 10) refuses an identity
// term in a MIGRATION file and passes the same tree without it. Builds a throwaway git repo with a copy of the gate and
// the export tool, a synthetic term ("foo-box", not a real one) and a gitleaks stub (this test covers the export-scan
// stage; gitleaks itself runs pinned in CI). Also checks the term's value never appears in the gate's output.
// Usage: node tools/test-public-secret-scan.mjs
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, chmodSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL:', m); } };
const tmp = mkdtempSync(join(tmpdir(), 'pss-test-'));
const repo = join(tmp, 'repo');
mkdirSync(join(repo, 'tools'), { recursive: true });
for (const f of ['public-secret-scan.mjs', 'public-export.mjs', 'public-export.config.json']) copyFileSync(join(HERE, f), join(repo, 'tools', f));
writeFileSync(join(repo, '.gitleaks.toml'), '');
writeFileSync(join(repo, 'manifest.json'), '{"scraperId":"t","tablePrefix":"t_"}\n');
mkdirSync(join(repo, 'migrations'));
writeFileSync(join(repo, 'migrations', 'schema-history.json'), JSON.stringify({ format: 1, epoch: 1, entries: [{ id: 0, name: 'baseline', spec: { tables: {} } }] }) + '\n');
const terms = join(tmp, 'terms.json');
writeFileSync(terms, JSON.stringify({ identity: ['foo-box'] }));
const stub = join(tmp, 'gitleaks');
writeFileSync(stub, '#!/bin/sh\n[ "$1" = version ] && { echo 8.30.1; exit 0; }\nwhile [ $# -gt 0 ]; do [ "$1" = --report-path ] && echo "[]" > "$2"; shift; done\nexit 0\n');
chmodSync(stub, 0o755);
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
const gate = (rev) => spawnSync(process.execPath, [join(repo, 'tools', 'public-secret-scan.mjs'), '--rev', rev], { cwd: repo, encoding: 'utf8', env: { ...process.env, GITLEAKS: stub, PUBLIC_EXPORT_TERMS: terms } });
git('init', '-q');

writeFileSync(join(repo, 'migrations', '0001_add_x.up.sql'), '-- @destructive: no\n-- first seen on foo-box\nALTER TABLE t_a ADD COLUMN x TEXT;\n');
writeFileSync(join(repo, 'migrations', '0001_add_x.down.sql'), 'ALTER TABLE t_a DROP COLUMN x;\n');
git('add', '-A'); git('commit', '-qm', 'with term');
let r = gate(git('rev-parse', 'HEAD'));
ok(r.status === 2, `an identity term in a migration file is refused (exit ${r.status})`);
ok(/identity/.test(r.stdout) && /migrations\/0001_add_x\.up\.sql/.test(r.stdout), 'the finding names the category and the migration file');
ok(!(r.stdout + r.stderr).includes('foo-box'), 'the term value is not printed');

writeFileSync(join(repo, 'migrations', '0001_add_x.up.sql'), '-- @destructive: no\nALTER TABLE t_a ADD COLUMN x TEXT;\n');
git('commit', '-qam', 'without term');
r = gate(git('rev-parse', 'HEAD'));
ok(r.status === 0, `the same tree without the term passes (exit ${r.status}): ${r.stderr.trim().split('\n').pop()}`);

rmSync(tmp, { recursive: true, force: true });
console.log(`${fail ? 'FAIL' : 'ok'}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
