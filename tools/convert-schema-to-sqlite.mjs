// One-time conversion: rewrite the PG-dialect sql/schema/*.TABLE|INDEX|CONSTRAINT
// files as SQLite-native DDL (via the existing pgToSqlite translator), so the build
// reads them as-is with NO runtime translation layer. The .VIEW.sql files are
// already SQLite-native (hand-ported) and are left untouched. The SEQUENCE/DEFAULT
// files are PG-only (folded into the table's INTEGER PRIMARY KEY) and are removed.
//
// Usage: node tools/convert-schema-to-sqlite.mjs           # write in place
//        node tools/convert-schema-to-sqlite.mjs --dry     # print, don't write
import { readFileSync, writeFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pgToSqlite } from '../src/db/sqlite-dialect.js';

const DIR = new URL('../sql/schema/', import.meta.url).pathname;
const dry = process.argv.includes('--dry');

const files = readdirSync(DIR);
// Comment-strip (incl. indented, like migrations.cleanSql) but DON'T touch views.
const clean = (raw) => raw.replace(/^[ \t]*--.*$/gm, '').replace(/public\./g, '').trim();

let converted = 0, removed = 0;
for (const f of files) {
  const path = join(DIR, f);
  // Drop PG-only sequence + default-alias files (folded into the table PK).
  if (f.endsWith('.SEQUENCE.sql') || f.endsWith('.DEFAULT.sql')) {
    console.log(`REMOVE (PG-only): ${f}`);
    if (!dry) unlinkSync(path);
    removed++;
    continue;
  }
  // Views are already SQLite-native — leave as-is.
  if (f.endsWith('.VIEW.sql')) continue;
  // Convert TABLE / INDEX / CONSTRAINT to SQLite DDL.
  if (f.endsWith('.TABLE.sql') || f.endsWith('.INDEX.sql') || f.endsWith('.CONSTRAINT.sql')) {
    const raw = readFileSync(path, 'utf8');
    const sqlite = pgToSqlite(clean(raw));
    // Re-add a header comment + trailing newline + semicolon for readability.
    const header = `-- ${f.replace(/\.(TABLE|INDEX|CONSTRAINT)\.sql$/, '').toLowerCase()} (SQLite)\n`;
    const out = header + sqlite.replace(/;?\s*$/, ';') + '\n';
    if (dry) { console.log(`--- ${f} ---\n${out}`); }
    else writeFileSync(path, out);
    converted++;
  }
}
console.log(`\n${dry ? '[dry] ' : ''}converted ${converted} files, removed ${removed} PG-only files.`);
