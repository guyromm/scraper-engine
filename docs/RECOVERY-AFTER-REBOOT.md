# Recovery checklist — after the 2026-09-02 outage

## ROOT CAUSE (found + fixed): AppArmor blocked Chrome-for-Testing's sandbox
Ubuntu's `kernel.apparmor_restrict_unprivileged_userns=1` blocks unprivileged user namespaces unless
a binary has an AppArmor profile granting `userns`. CfT (`~/.cache/chrome-for-testing-152/...`)
matched no profile → its zygote was DENIED `sys_admin` → it could not fork renderer/utility/
network-service children → no service worker, no offscreen SQLite worker, DevTools dead. It LOOKED
like a broken SW subsystem but was the sandbox.

**THE FIX (already applied + persistent — auto-loads on boot from `/etc/apparmor.d/`):**
`/etc/apparmor.d/chrome-for-testing` now globs `chrome-for-testing*` (covers the `-152` install):
```
profile chrome-for-testing /home/*/.cache/chrome-for-testing*/chrome-linux64/chrome flags=(unconfined) {
  userns,
  include if exists <local/chrome-for-testing>
}
```
If Chrome still can't spawn renderers after a reboot, re-load it:
`sudo apparmor_parser -r -W /etc/apparmor.d/chrome-for-testing`, then confirm no denials:
`sudo journalctl -k --since "-2 min" | grep -i "apparmor.*DENIED.*chrome"` (should be empty), and
check renderers exist: `ps -eo args | grep chrome-linux64 | grep -c type=renderer` (>0 = sandbox OK).

## Secondary fix already applied: xdg-desktop-portal
The systemd user portal service was failing (`cannot open display`), adding a 120s stall per launch.
Fixed with `systemctl --user import-environment DISPLAY XAUTHORITY` + restart of
`xdg-desktop-portal-gtk.service` and `xdg-desktop-portal.service`. A reboot restores these cleanly.

## Fourth fix found: version-mismatched setuid sandbox helper
tmux set `CHROME_DEVEL_SANDBOX=/opt/google/chrome/chrome-sandbox` — but the SYSTEM Chrome is v148
while CfT is v149, and the setuid sandbox helper is version-locked to the browser. A mismatched
helper breaks the child-process sandbox handshake. FIX APPLIED: made CfT's OWN
`~/.cache/chrome-for-testing/chrome-linux64/chrome_sandbox` setuid root (`sudo chown root:root` +
`sudo chmod 4755`) so it matches CfT's version; point `CHROME_DEVEL_SANDBOX` at THAT (or unset it so
CfT uses its AppArmor-permitted namespace sandbox). NOTE: this alone did NOT stop the offscreen churn
either — but it's a real latent bug and the correct pairing. Consider updating tmux.sh's
`CHROME_DEVEL_SANDBOX` to the CfT path.

## Third fix found: stale SingletonLock caused immediate exit
A stale `.cft-profile/Singleton{Lock,Cookie,Socket}` pointing at a dead PID made a fresh Chrome hand
off and exit(0) instantly. The tmux launcher already `rm -f`s these; ad-hoc launches must too.
Clearing them stopped the instant-exit (Chrome then stayed up with renderers). It did NOT stop the
offscreen churn below.

## IMPORTANT CORRECTION on the residual (found late, changes the diagnosis)
The offscreen churn (renderer recreated ~every 10s, "15s no connection", DB never opens) reproduces
**under SYSTEM `/opt/google/chrome` (v148) too**, not just CfT (v149) — same fresh-profile churn.
System Chrome's IPC is provably healthy (it serves the user's 20h/19-tab session), so this is NOT a
Chrome-IPC-state issue a reboot is guaranteed to fix — it is very likely **the extension's OFFSCREEN
document crashing during load** (it does `new Worker(sqlite-worker)` → WASM compile + OPFS SAH-pool).
It churns on a FRESH profile too, so it is NOT the 5.2GB DB size — it's the WASM/worker init itself.

**CDP is actually ALIVE** — a raw socket to :9223 returns `HTTP/1.1 500 "Host header ... not an IP
or localhost"` for a bad Host, but HANGS on a VALID Host (`127.0.0.1:9223`/`localhost`). So the
DevTools HTTP handler works but **hangs enumerating targets** because a target (the crashing
offscreen) is wedged. That is why every `curl .../json/*` "timed out" — CDP wasn't dead, it was
stuck on the broken offscreen. To read the offscreen's real crash you must reach it BEFORE/without
full target enumeration, or fix the crash first.

Dist is a valid complete build (current on-disk offscreen refs `sqlite-worker-ijbbcdrX.js` which
exists; it differs from HEAD's build but is internally consistent — the app ran on it earlier today).

**Best next diagnostic (needs a session where the offscreen does NOT immediately crash):** get the
offscreen's console — the crash is almost certainly a WASM/OPFS init error. If a reboot doesn't clear
it, suspect a WASM-execution/JIT or OPFS-SAHPool environment problem, or try `chrome://inspect`-style
direct attach to the offscreen target's own ws (bypassing /json/list enumeration).

## RESIDUAL at handoff (why collection still wasn't confirmed live)
After the sandbox fix the extension runs stably (offscreen + service_worker + network-service), but
the offscreen SQLite worker had not opened the 5.2GB OPFS DB (file not held-open by any chrome pid)
and CDP stayed unreachable. A reboot (correct profile from boot + fresh Mojo/worker state) is the
cleanest way to clear this residual — then follow Step 3 below.

## The data is SAFE (3 independent, verified copies — do NOT delete any until collection is confirmed back)
1. `.cft-profile.wedged-20260902-0005/Default/File System/000/t/00/00000001` — the 5.2 GB restored DB
   (offline `PRAGMA quick_check = ok`). This is the live DB as of the outage.
2. Offline SQLite byte-copy: `<scratchpad>/db-payload.sqlite` (5.49 GB) — header-stripped, openable by
   plain sqlite3.
3. `~/.claude/jobs/2da824c7/tmp/DRILL-backup` (5.6 GB) — snapshot tables + `config-backup.json`
   (215 IG targets, 8 FB targets, meta config). Plus 7 daily `.backups/`.

## Step 1 — REBOOT the machine
A broken Chrome service-worker/storage subsystem usually clears on reboot. Do this first.

## Step 2 — verify SWs work again (30-second test, before touching the real extension)
Load ANY normal MV3 extension (or the minimal test at `<scratchpad>/minext`) on a throwaway profile:
```
DISPLAY=:0 $HOME/.cache/chrome-for-testing/chrome-linux64/chrome \
  --user-data-dir=/tmp/swtest --no-first-run --disable-gpu --load-extension=<scratchpad>/minext &
sleep 20
find /tmp/swtest/Default/Service\ Worker -type f | head   # non-empty = SWs work again
```
If the Service Worker dir is populated, the subsystem is healthy. If still empty, the reboot did not
fix it — do NOT proceed; investigate the SW-storage subsystem further (readonly FS for Chrome's
storage area, a stuck shared Chrome component, or reinstall CfT).

## Step 3 — bring collection back (once SWs work)
The preserved wedged profile still holds the full 5.2 GB restored DB, so the fastest path is to just
relaunch on it:
```
cd <engine checkout>
# put the preserved profile back as the live one (only if a fresh .cft-profile is empty/unwanted):
#   mv .cft-profile .cft-profile.empty-$(date +%s) ; mv .cft-profile.wedged-20260902-0005 .cft-profile
DISPLAY=:0 bash -c 'source ./tmux.sh && start chrome'
# wait ~60s, then:
node tools/db.mjs --json "SELECT COUNT(*) FROM ig_post_likers_snapshot"   # should be ~719k
```
Then verify capture is live (r growing) and, IF the watermarks were re-poisoned by any re-restore,
run `node tools/reset-watermarks.mjs`. Re-enable autocollect if needed:
`node tools/db.mjs "UPDATE _meta SET value='1' WHERE key IN ('ig_autocollect','fb_autocollect')"`.

If the preserved profile itself won't cold-load (SW issue localized to it somehow), do a clean
restore into a fresh profile per `../memory/second-db-reset-and-recovery.md`:
app.mjs push → seed scraper row → `scraper:enable` (message field is **slug**, NOT id) →
`tools/restore-config.mjs DRILL-backup` → `tools/snap-restore.mjs <file> <table>` per table →
`tools/reset-watermarks.mjs` → re-enable autocollect → `tools/dedup-worker-tabs.mjs`.

## Still-open bugs (fix once collection is stable, NOT during an outage)
- `rbackup:start` / `rExportRun` wedges the single DB connection (hangs at `pending`, lock held) —
  the r-backup UI is broken and the daily-r-backup still does not exist. Do NOT fire it against the
  live DB again until fixed offline.
- The OPFS-bucket-reset-on-restart (twice on 2026-09-01) and the 32x worker-tab dup on cold boot.
