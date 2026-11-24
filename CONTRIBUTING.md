# Contributing

Thanks for helping. A few rules keep the engine reliable for everyone who runs it:

- **The captured traffic is the source of truth.** Values that get stored, counted or displayed come from captured
  responses (the `r` table, the app views and snapshots), never from reading the page's DOM. The DOM is only for
  driving the page.
- **Features run inside the extension.** Anything a user sees or relies on must work in the built extension alone,
  with no shell, tmux, CDP or dev scripts. The dev tooling observes; it never carries a feature.
- **Every schema change ships an up + down migration** (`node tools/new-app-migration.mjs <dir> <name>`, then
  `node tools/check-app-migrations.mjs <dir>`). Never edit a published migration; add a new one.
- **Queries on `r` must use an index** (its primary key or `(op, id)`) and a recent bound. The extension has a
  single SQLite connection; a scan of `r` stalls capture.
- **Fix causes, not symptoms.** No timeouts raised to hide a slow path, no retries that swallow errors, no switch
  that turns a core function (capture, snapshots, P2P sync) off.
- **No secrets, hostnames, IPs, personal data or account names** in code, comments, tests or fixtures. Instance
  values belong in `.env` / `.dev-instance.json`.

Before opening a pull request: `npm run build` succeeds, the tests you touched pass (`node tools/test-*.mjs`), and
the migration check is clean. Keep commits small, with a message that says what changed and why.

By contributing you agree that your contribution is licensed under the Apache License 2.0.
