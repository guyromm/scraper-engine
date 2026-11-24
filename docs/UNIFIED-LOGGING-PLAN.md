# Unified Engine + App Logging — Implementation Plan

Status: **PLAN ONLY — nothing below is built yet.**

Goal (as specified): one logging facility used by BOTH the engine and every app, writing to tables
in *precisely the same fashion as incremental snapshotting* but appending rather than snapshotting;
each log table shareable as a peer seed (engine's log by the engine, each app's log by that app);
protected by a mutual shared password; extension zips pre-seeded with a **master** log password that
also covers apps installed *after* the zip was built. End goal: source operational logs from peers we
have no direct access to, and analyse errors/commonality across installs.

---

## 1. What exists today (surveyed, not assumed)

| Piece | Today | Implication |
|---|---|---|
| Engine log | `log(source, msg, level)` in `src/worker/sqlite-worker.js` → table `log(id, ts, source, level, msg)` | Single flat table, engine-only, never shared. |
| App logs | **None.** Apps improvise: IG/FB write `*_collector_diag` (`id, wi, phase, href, at`) | Every app invents its own shape; nothing is comparable across apps. |
| Slow-op log | `slow_op_log(ts, kind, label, sql_head, duration_ms, rows)` | A *specialised* log that already proves the value of structured operational data. |
| Snapshot ingest | `snapshotMap` in each app manifest → `resolveSnapshotMap()` → view → table, watermarked by `observedAt`, versioned via `_meta snaptbl_ver:<table>` | **The mechanism to mirror.** |
| Seed sharing | `seeds: [{table, flavors:[ids,data]}]` per manifest; per-app P2P data rooms `data-<slug>-v1`, discovery room `disc-v1` | Sharing already keys off manifest declarations + per-app rooms. |
| Secrets | **None anywhere.** No password, crypto, or key handling in the P2P layer | The password layer is entirely net-new. |

Two facts that shape the design:

- **Logs are not snapshots.** A snapshot ingests *a view over `r`* on a watermark. A log line is
  produced imperatively at the moment something happens and has no upstream view to re-derive it
  from. So logs reuse snapshotting's **table/versioning/seed-sharing** machinery, but **not** its
  view-ingest path. Pretending otherwise would mean inventing a fake view per app.
- **Sharing logs off-device is a genuine privacy escalation.** Snapshot seeds carry collected public
  data; logs carry *operational* data — URLs, handles, error strings, timings — from someone else's
  machine. That is why the password is mandatory and why redaction is in scope, not optional polish.

---

## 2. Schema — LONG, not wide

Per the repo's long-not-wide rule, and so a new field never means an `ALTER` that leaves history NULL:

```sql
CREATE TABLE IF NOT EXISTS app_log (  /* doc INSIDE the CREATE so pg_schema_dump keeps it */
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  ts       TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,  -- UTC, SQLite 'YYYY-MM-DD HH:MM:SS'
  scope    TEXT NOT NULL,        -- 'engine' | app slug ('instagram', 'facebook', …)
  source   TEXT NOT NULL,        -- subsystem: 'collector' | 'snapshot' | 'p2p' | 'capture' | …
  level    TEXT NOT NULL DEFAULT 'info',   -- debug|info|warn|error
  event    TEXT NOT NULL,        -- STABLE machine key, e.g. 'rotation.stuck', 'rest.http403'
  msg      TEXT,                 -- human text (may be null when event+fields say it all)
  fields   TEXT,                 -- JSON object of structured detail
  run_id   TEXT,                 -- groups lines from one session/boot
  seen_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP   -- observedAt for seed/watermark parity
);
CREATE INDEX IF NOT EXISTS app_log_scope_id_idx ON app_log (scope, id);
CREATE INDEX IF NOT EXISTS app_log_ts_idx       ON app_log (ts);
CREATE INDEX IF NOT EXISTS app_log_event_idx    ON app_log (event, id);
```

**`event` is the load-bearing column.** Cross-install analysis needs to group by a stable key, and
free-text `msg` cannot be grouped (it embeds ids, counts, timings). `event` is a dotted, enumerable
key; everything variable goes in `fields`.

**Placement.** One `app_log` table **per scope**, using the existing prefix convention:
`app_log` (engine) and `ig_app_log`, `fb_app_log`, `wa_app_log` (apps). This is what makes
"the engine's logs are shared by the engine, each app's log table by that app" fall out for free —
each is already inside the right app package and the right P2P data room. A single global table
would have to be *split* at share time and would leak app A's lines to a peer that only has app B.

---

## 3. Write path

```js
// src/shared/logger.js  (engine + injected into app contexts)
logEvent({ scope, source, level, event, msg, fields, runId })
```

Requirements:

- **Buffered, never inline.** A log write must never sit on the single SQLite connection in a hot
  path. Buffer in memory, flush on a timer (~5s) and on `beforeunload`/SW suspend, in one multi-row
  INSERT. This is the same discipline as the ingest-lock lesson: never hold the mutex for
  bookkeeping.
- **Bounded.** Cap the buffer (drop-oldest with a `logging.dropped` counter event) so a log storm
  can never OOM or wedge the DB.
- **Content-script path.** Collectors run in `USER_SCRIPT` world and already reach the DB via the
  existing bridge; `logEvent` goes over that same channel — no new privilege.
- **Migration, not a parallel system.** `log()` and the `*_collector_diag` tables get shimmed onto
  `logEvent` so existing call sites keep working while they are ported. The rule "logging is
  standardised on this facility" is only true once the old writers are gone — tracked explicitly,
  because a half-migration leaves two sources of truth.

**Retention.** Logs are the one table class where deletion is legitimate (unlike `r`, which is the
source of truth and must never be trimmed). Ring-buffer by age *and* row count, per scope, with the
cap in `_meta` so it is tunable without a rebuild.

---

## 4. Sharing as peer seeds

Declared exactly like today's seeds, so no new distribution mechanism is invented:

```jsonc
"seeds": [
  { "table": "app_log", "flavors": ["ids", "data"], "encrypted": "log" }
]
```

- Engine declares its own `app_log`; each app declares its prefixed one. Existing per-app data rooms
  (`data-<slug>-v1`) already ensure a peer without app X never receives X's logs.
- `"encrypted": "log"` marks the seed as requiring the log key. A peer without the key must not even
  see the payload — so the **ciphertext is what crosses the wire**, and an unauthorised peer simply
  cannot decrypt it. Gating on a flag alone would be security theatre.

---

## 5. The password / key model

This is the part with real cryptographic content, so it is specified concretely.

**Master secret.** One `LOG_MASTER_SECRET` (32 random bytes, base64) per *distribution*. Stored in
`_meta` under `log_master_secret`. Not a user-typed password — a generated key. (A human-typed
password would be low-entropy and reused; this is a machine-to-machine credential.)

**Per-scope keys are DERIVED, not stored separately:**

```
scope_key = HKDF-SHA256(ikm = master_secret, salt = "yad2-log-v1", info = scope)
```

This single derivation satisfies the "master password covers apps installed later" requirement
exactly: a scope key for an app that did not exist at zip time is derivable the moment that app is
installed, with no re-provisioning and no key distribution step.

**Encryption.** AES-256-GCM via WebCrypto (already available in the extension; no new dependency).
Per-record or per-batch random 96-bit IV, GCM tag retained. The seed payload becomes
`{v:1, scope, iv, ct, tag}`.

**Provisioning into zips.** The zip builder (`scraper:package-consumer-zip` /
`window.__buildConsumerZip`) writes the master secret into the packaged config so a fresh install
comes up already able to encrypt and decrypt. Consequences that must be stated plainly:

- **Anyone holding the zip holds the log key.** That is inherent to "pre-seeded so it works
  unattended", and it means the zip must be treated as a credential — not posted publicly.
- **Rotation** is therefore required, not optional: `log_master_secret_v` alongside the secret, with
  the version stamped on every encrypted payload so old logs stay readable after a rotation.
- A build flag must allow producing a zip with **no** log secret (sharing off) for any distribution
  that should not phone logs home.

**Redaction before encryption.** Encryption protects logs in transit; it does nothing about what we
put in them. A deny-list (cookies, csrf tokens, `Authorization`, signed CDN URLs with `oe=`/`_nc_`
params) is applied at `logEvent` time, plus a length cap per field. Encrypted PII is still PII.

---

## 6. Consuming peer logs

- The receiving side decrypts with the derived scope key and ingests into its own `app_log` with an
  `origin` marker (the existing `originField` convention) so **local and peer lines are never
  conflated** — critical, because "is this error happening on other installs?" is exactly the
  question the system exists to answer.
- A dashboard **Logs** page (engine-level, with app filters): filter by scope/level/event/peer,
  group by `event` to rank the most common failures across installs, and a time histogram. This is
  where "analyse commonality and errors" actually gets delivered — without it the data is inert.

---

## 7. Build order

1. Schema + `logEvent` + buffered flush + retention (engine only). Verify on a fresh sqlite that the
   DDL round-trips through `sqlite_master` with docs intact.
2. Shim `log()` and one app's `*_collector_diag` onto it; confirm no regression in diag marks.
3. Port remaining writers; delete the old paths (half-migration = two sources of truth).
4. Logs dashboard page (local only). **Useful on its own even if sharing is never enabled** — this
   is the natural stopping point if the crypto work is deferred.
5. Crypto: HKDF derivation + AES-GCM + redaction, with unit tests over known vectors.
6. Seed declaration + `encrypted` flavour + peer ingest with `origin`.
7. Zip provisioning + rotation + the no-secret build flag.

Steps 1–4 are independently valuable and carry no security surface. Steps 5–7 are where the risk is,
and should not be started until 1–4 are actually in use.

---

## 8. Open questions for the user

1. **Retention default** — how long / how many rows per scope before trimming?
2. **Levels shared** — ship everything, or `warn`+`error` only by default (much smaller, much less
   sensitive) with `info`/`debug` local-only?
3. **Rotation trigger** — manual only, or automatic on a schedule?
4. **Opt-in** — should a consumer install share logs by default, or require an explicit toggle?
   (My recommendation: default OFF with a visible toggle. Silently shipping operational logs off a
   user's machine is the kind of thing that must be a deliberate choice, and the no-hiding-issues
   rule cuts against burying it.)
