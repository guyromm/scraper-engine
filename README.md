# scraper-engine

A browser extension that records what websites send to your browser and keeps it in a local SQLite database, plus
a small runtime for **apps**: separately versioned packages that know how to drive one site and how to turn its
captured traffic into tables.

The extension never scrapes the page's HTML. Collectors drive the page (scroll, click, navigate) so the site makes
its own requests; the engine captures those responses through the Chrome debugger API; an app's SQL views turn the
raw captures into structured rows; snapshots keep those rows incrementally.

## How it fits together

- **Service worker** (`src/background/`): captures HTTP responses (CDP `Network.*`) and relays database messages.
- **Offscreen document** (`src/offscreen/`): hosts the SQLite worker, the P2P node and a compute sandbox (MV3 does
  not allow DOM or WASM in the service worker).
- **SQLite worker** (`src/worker/`): `@sqlite.org/sqlite-wasm` on OPFS. It owns the single connection, runs
  scheduled jobs (snapshots, backups) and the schema migrations.
- **Apps** (`apps/<slug>/`, each its own git repo): a manifest, schema (`*.TABLE.sql`, `*.VIEW.sql`, migrations),
  an in-page collector, a dashboard and a snapshot map. Apps are installed into the database's own git store and can
  be updated from peers. They are not part of this repository.
- **Dashboard** (`src/dashboard-host/`): a Svelte shell; app dashboards run in a sandboxed iframe.
- **P2P** (WebRTC via trystero, WebTorrent for bulk data): peers exchange app code and, inside a trust group only,
  data. Data rooms need a shared trust-group secret, so an install without one shares no data with anyone.

The raw capture table `r` is the source of truth; everything else is derived from it and can be rebuilt.

## Build and install

Requirements: Node.js 20+ and a Chromium-based browser (Chrome for Testing works well for development).

```sh
npm ci
npm run build          # writes the unpacked extension to dist/
```

Load `dist/` once at `chrome://extensions` (Developer mode → Load unpacked). After that, every build writes
`dist/build-stamp.txt` and the extension reloads itself.

When the extension is running with a live database, build with `./build.sh` instead of `npm run build`: it stops
the browser first so SQLite releases its OPFS handles, then starts it again. A bare rebuild under a running browser
can leave the database worker unable to reopen its files.

## Running a development instance

The dev tooling (`tmux.sh`, `tools/`) runs the browser, monitors and helpers as tmux workers:

```sh
cp instance.example.env .env                         # per-host settings; every key is optional
cp dev-instance.example.json .dev-instance.json      # trust and credentials; never commit it
source ./tmux.sh && start chrome
```

`.env` and `.dev-instance.json` are gitignored and must stay that way. `tools/db.mjs` runs SQL against the live
database over CDP, for observation and debugging.

## Installing an app from its repository

Apps normally arrive over P2P and wait, disabled, for you to enable them on the Apps page. To install one from its
git repository instead (to develop it, or before any peer has it):

```sh
git clone <app repository> apps/<slug>
./app <slug> push        # stores the repo in the extension's database and registers the app, disabled
```

Then enable it on the Apps page: that creates its tables and starts its collector. `./app <slug> push` again after
each commit installs the new revision; `./app <slug> status` shows what is installed. The extension must be running,
because `./app` talks to its database over CDP like `tools/db.mjs`.

Further reading: `docs/APP-COLLECTOR-RULES.md` (writing a collector), `docs/APP-SCHEMA-MIGRATIONS.md` (schema
changes ship an up + down migration), `docs/P2P-SEED-SERVING.md` and `docs/P2P-RANGE-SEEDS.md` (how data moves
between peers).

## Responsible use

This software records traffic from sites you are logged in to. You are responsible for complying with those sites'
terms and with the privacy law that applies to the data you collect. Keep data inside your own trust group.

## License

Apache License 2.0, see [LICENSE](LICENSE).
