-- _compute_asset (SQLite)
CREATE TABLE IF NOT EXISTS _compute_asset (  /* Engine-generic cache of large binary compute assets
     (ONNX models, the ORT wasm runtime + its glue .mjs) fetched-on-first-run from manifest-declared
     URLs and cached here so inference is offline thereafter. Keyed by a stable logical name (the
     app slug + the manifest asset key, e.g. 'whatsapp/yunet'). data is the raw bytes stored as a
     base64 TEXT blob (SQLite BLOB round-trips awkwardly through the JSON worker bridge; base64 TEXT
     is the same convention wa_media_raw uses). sha256 is the manifest-pinned hex digest we verified
     the bytes against on fetch — a mismatch is rejected (tamper-evident), so a cached row is always
     trusted. content_type feeds the Blob/import MIME. NOT app data, NOT seeded to peers, NOT dumped
     to git (engine runtime cache only). Cleared safely by deleting a row; the framework re-fetches. */
  name          TEXT PRIMARY KEY,                    -- logical id: '<slug>/<assetKey>' (or 'engine/ort-*')
  url           TEXT NOT NULL,                        -- source URL it was fetched from (manifest-declared)
  sha256        TEXT NOT NULL,                        -- manifest-pinned hex digest; verified on fetch
  content_type  TEXT NOT NULL DEFAULT 'application/octet-stream',
  size          INTEGER NOT NULL DEFAULT 0,           -- byte length (of the decoded bytes)
  data_b64      TEXT NOT NULL,                        -- the bytes, base64-encoded
  fetched_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
