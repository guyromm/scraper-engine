// PG → SQLite dialect translation for the raw .sql schema files.
//
// The sql/schema/*.sql files are written in Postgres dialect (shared with the
// parent server). For the SQLite-WASM build we translate the mechanical type /
// function differences at load time, so the .sql files stay the single source of
// truth and we don't fork them per-engine.
//
// This handles ONLY the mechanical, context-free substitutions (types, a few
// functions, casts). View *logic* (json_each, DISTINCT ON → ROW_NUMBER, path
// collapsing) is already hand-ported in the .VIEW.sql files themselves.

// Order matters: longer/more-specific patterns first.
const TYPE_RULES = [
  // timestamps → ISO8601 TEXT
  [/\btimestamp\s+with\s+time\s+zone\b/gi, 'TEXT'],
  [/\btimestamp\s+without\s+time\s+zone\b/gi, 'TEXT'],
  [/\btimestamptz\b/gi, 'TEXT'],
  // json → TEXT
  [/\bjsonb\b/gi, 'TEXT'],
  [/\bjson\b(?!_)/gi, 'TEXT'],   // bare json, not json_each/json_object/etc.
  // floats → REAL
  [/\bdouble\s+precision\b/gi, 'REAL'],
  [/\bnumeric\b/gi, 'REAL'],
  [/\breal\b/gi, 'REAL'],
  // ints → INTEGER (bigint, integer, int)
  [/\bbigint\b/gi, 'INTEGER'],
  [/\binteger\b/gi, 'INTEGER'],
  [/\bint\b/gi, 'INTEGER'],
  // boolean → INTEGER (0/1)
  [/\bboolean\b/gi, 'INTEGER'],
];

// Casts: ::type → strip or wrap. Most ::text/::integer in the views are already
// hand-ported to CAST(); this catches DDL DEFAULT casts like 'local'::text.
const CAST_RULES = [
  [/::\s*text\b/gi, ''],                 // 'local'::text → 'local'
  [/::\s*regclass\b/gi, ''],
  [/::\s*integer\b/gi, ''],
  [/::\s*bigint\b/gi, ''],
  [/::\s*int\b/gi, ''],
  [/::\s*double\s+precision\b/gi, ''],
  [/::\s*numeric\b/gi, ''],
  [/::\s*boolean\b/gi, ''],
  [/::\s*timestamptz\b/gi, ''],
  [/::\s*timestamp\s+with\s+time\s+zone\b/gi, ''],
];

// Sequence / serial / nextval handling. SQLite has no sequences; an INTEGER
// PRIMARY KEY column is an alias for the auto-assigned rowid (monotonic, gap-free
// enough for our id needs). We fold the PK into the column and drop the separate
// CREATE SEQUENCE / ALTER ... SET DEFAULT / ADD CONSTRAINT PRIMARY KEY files.
const SEQ_RULES = [
  // `id integer DEFAULT nextval('r_id_seq'::regclass) NOT NULL` → `id INTEGER PRIMARY KEY NOT NULL`
  // (regclass cast already stripped by CAST_RULES, leaving nextval('r_id_seq'))
  [/\bDEFAULT\s+nextval\([^)]*\)/gi, 'PRIMARY KEY'],
  // `serial PRIMARY KEY` → `INTEGER PRIMARY KEY AUTOINCREMENT`
  [/\bserial\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT'],
  [/\bbigserial\s+PRIMARY\s+KEY\b/gi, 'INTEGER PRIMARY KEY AUTOINCREMENT'],
  [/\bserial\b/gi, 'INTEGER'],
  [/\bbigserial\b/gi, 'INTEGER'],
];

// Index / constraint syntax SQLite doesn't share with Postgres.
const INDEX_RULES = [
  // Idempotency: the collapsed migration runs the full schema build on EVERY boot
  // (it's the self-heal/verify path), so every CREATE must be a no-op if the object
  // already exists. The server's .sql files use bare `CREATE TABLE x` / `CREATE
  // INDEX x` — without IF NOT EXISTS the second boot throws "table r already exists"
  // and the whole migration transaction ROLLs BACK (leaving a half/empty schema).
  // Add IF NOT EXISTS where absent. (Views are handled separately via DROP+CREATE.)
  [/CREATE\s+TABLE\s+(?!IF\s+NOT\s+EXISTS)/gi, 'CREATE TABLE IF NOT EXISTS '],
  [/CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/gi, 'CREATE $1INDEX IF NOT EXISTS '],
  // `CREATE INDEX x ON t USING btree (cols)` → `CREATE INDEX x ON t (cols)`
  // (also gin/gist/hash — SQLite has only one index type)
  [/\s+USING\s+(btree|gin|gist|hash|spgist|brin)\b/gi, ''],
  // `ALTER TABLE t ADD CONSTRAINT name PRIMARY KEY (cols)` →
  // `CREATE UNIQUE INDEX IF NOT EXISTS name ON t (cols)`. SQLite can't ALTER-ADD a
  // PRIMARY KEY, but a UNIQUE INDEX is an equivalent target for ON CONFLICT(cols).
  [/ALTER\s+TABLE\s+(\w+)\s+ADD\s+CONSTRAINT\s+(\w+)\s+PRIMARY\s+KEY\s*\(([^)]*)\)/gi,
    'CREATE UNIQUE INDEX IF NOT EXISTS $2 ON $1 ($3)'],
  // `ALTER TABLE t ADD CONSTRAINT name UNIQUE (cols)` → unique index
  [/ALTER\s+TABLE\s+(\w+)\s+ADD\s+CONSTRAINT\s+(\w+)\s+UNIQUE\s*\(([^)]*)\)/gi,
    'CREATE UNIQUE INDEX IF NOT EXISTS $2 ON $1 ($3)'],
];

const FN_RULES = [
  // now() → CURRENT_TIMESTAMP (SQLite: ISO8601 'YYYY-MM-DD HH:MM:SS' in UTC).
  // We standardize stored timestamps on ISO TEXT; CURRENT_TIMESTAMP is lexically
  // ordered and good enough for DEFAULTs. Application-supplied timestamps use
  // full ISO8601 with 'T'/'Z' (set by the worker), also lexically ordered.
  [/\bnow\(\)/gi, "CURRENT_TIMESTAMP"],
  // jsonb_build_object / json_build_object → json_object
  [/\bjsonb_build_object\b/gi, 'json_object'],
  [/\bjson_build_object\b/gi, 'json_object'],
  // jsonb_array_length → json_array_length
  [/\bjsonb_array_length\b/gi, 'json_array_length'],
];

// Boolean literals in DEFAULTs / VALUES: standalone true/false → 1/0.
// Careful: only replace word-boundary true/false NOT inside identifiers.
const BOOL_RULES = [
  [/\bDEFAULT\s+true\b/gi, 'DEFAULT 1'],
  [/\bDEFAULT\s+false\b/gi, 'DEFAULT 0'],
];

// Rules that may span a single-quoted literal (their pattern includes a quoted arg,
// e.g. nextval('r_id_seq'), or matches structural DDL with a (col) list). These run
// on the WHOLE SQL — they target syntax that never legitimately appears as data
// inside our string literals.
const SPANNING_RULES = [...CAST_RULES, ...SEQ_RULES, ...INDEX_RULES];
// Rules that could corrupt the CONTENTS of a string literal (a bare word like
// `json`, `int`, `now()`, `true`). These run ONLY on code OUTSIDE '...' literals.
const SEGMENT_RULES = [...FN_RULES, ...BOOL_RULES, ...TYPE_RULES];

// Critical: the literal '%next/data%cars.json%' must survive intact — without the
// string-aware guard the TYPE rule `json`→`TEXT` corrupts it to 'cars.TEXT'. So we
// first apply the spanning rules to the whole string, then apply the segment rules
// only to the code between '...' literals (handling '' escapes), and rejoin.
export function pgToSqlite(sql) {
  let s = sql;
  for (const [re, rep] of SPANNING_RULES) s = s.replace(re, rep);

  let out = '';
  let i = 0;
  const n = s.length;
  while (i < n) {
    const q = s.indexOf("'", i);
    if (q === -1) { out += transformSegment(s.slice(i)); break; }
    out += transformSegment(s.slice(i, q));
    let j = q + 1;
    while (j < n) {
      if (s[j] === "'") {
        if (s[j + 1] === "'") { j += 2; continue; }  // escaped ''
        break;
      }
      j++;
    }
    out += s.slice(q, j + 1);  // literal verbatim, incl. both quotes
    i = j + 1;
  }
  return out;
}

function transformSegment(seg) {
  let out = seg;
  for (const [re, rep] of SEGMENT_RULES) out = out.replace(re, rep);
  return out;
}
