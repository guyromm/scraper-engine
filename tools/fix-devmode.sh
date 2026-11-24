#!/bin/bash
# Ensures the Chrome profile has Developer Mode enabled and clears the
# "unsupported developer extension" disable reason on unpacked extensions, so
# Chrome 137+/149 doesn't disable our --load-extension'd unpacked extension.
#
# Chrome stores the flag at extensions.ui.developer_mode. Two stores matter:
#
#  1. Default/Preferences — plain JSON; editing developer_mode=True here STICKS.
#  2. Default/Secure Preferences — HMAC-PROTECTED (protection.macs + super_mac). Chrome 149 reads
#     developer_mode from HERE and VALIDATES it against the MAC. Writing developer_mode=True WITHOUT
#     recomputing the MAC → Chrome detects tampering, DISCARDS it, resets dev-mode OFF on every
#     launch → the unpacked extension is disabled (disable_reasons=[16777216]) → ~40-76s recovery
#     restart per build. The old script wrote the value into Secure Preferences unsigned, so it never
#     held. FIX: don't try to forge the MAC — instead STRIP the protection block (super_mac +
#     protection.macs) from Secure Preferences. With no MAC to validate against, Chrome REGENERATES
#     Secure Preferences from Preferences (where dev-mode is True) and re-signs it correctly on next
#     launch. This is safe: Secure Preferences is regenerable session state, not user data.
#
# DO NOT delete/de-duplicate unpacked extensions here. Two ids pointing at the same dist/ path have
# SEPARATE OPFS stores (keyed by extension id) — deleting the "duplicate" can ORPHAN the one that owns
# the live database. We ENABLE ALL dist extensions and clear their disable_reasons; which one Chrome
# actually runs is Chrome's business, and the data-owning one keeps its OPFS regardless.
# Must run while Chrome is NOT running (Chrome rewrites prefs on exit).
PROFILE="${1:?Usage: fix-devmode.sh <profile-dir>}"

python3 - "$PROFILE" <<'PY'
import json, os, sys
profile = sys.argv[1]

def load(p):
    try:
        with open(p) as f: return json.load(f)
    except Exception:
        return None

# ---- Preferences: set dev-mode, enable every unpacked dist extension (NEVER delete any) ----
pref_path = os.path.join(profile, 'Default', 'Preferences')
d = load(pref_path)
if d is not None:
    ext = d.setdefault('extensions', {})
    ext.setdefault('ui', {})['developer_mode'] = True
    ext['developer_mode'] = True                         # legacy key (harmless)
    settings = ext.get('settings', {})
    dist_ids = [k for k, v in settings.items()
                if isinstance(v, dict) and str(v.get('path', '')).rstrip('/').endswith('/dist')]
    for k, cfg in settings.items():
        if isinstance(cfg, dict) and cfg.get('location') in (4, 8):
            cfg['disable_reasons'] = []
            if cfg.get('state') != 1: cfg['state'] = 1    # 1=ENABLED (handles 0 and missing/None)
    with open(pref_path, 'w') as f: json.dump(d, f)
    print(f'[fix-devmode] patched Preferences (dev_mode on, enabled {len(dist_ids)} dist ext(s), deleted none)')

# ---- Secure Preferences ----
# NOTE: stripping the protection block (super_mac + macs) does NOT persist dev-mode: Chrome
# REGENERATES Secure Preferences with its OWN defaults (developer_mode unset/off) and re-signs,
# so the value does not carry over from Preferences. Verified empirically 2026-07-23. So we do NOT
# edit Secure Preferences here — the reliable recovery is the ext-health watcher's stop/start-chrome
# loop (Chrome, once it has been through one enable cycle with the profile, comes up enabled on the
# NEXT launch). #110 remains an open dev-env annoyance; this file no longer pretends to fix it and no
# longer does anything dangerous (it never deletes an extension — see the note above).
PY
