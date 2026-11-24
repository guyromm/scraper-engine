-- log_share_consumer (SQLite)
CREATE TABLE IF NOT EXISTS log_share_consumer ( /* READER-side register of log-sharing consumers (#308/6, doc:service-credentials). One row per consumer signing key, keyed by its public-key fingerprint (sha256 of the canonical JWK). A v2 log bundle is accepted only from a fingerprint that is not revoked; the first verified bundle from an unknown key registers it here (first_seen). Revoke one consumer alone by setting revoked_at. No secret is stored: public key only. */
  fingerprint  TEXT PRIMARY KEY,         -- sha256 hex of the consumer's canonical ECDSA public JWK
  public_jwk   TEXT NOT NULL,            -- the consumer's public signing key (JSON), not a secret
  label        TEXT,                     -- peer display name when first seen (audit; names rotate)
  peer_id      TEXT,                     -- P2P peer id when first seen (audit)
  task         TEXT,                     -- purpose, e.g. '#308/6'
  first_seen   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used    TEXT,                     -- last accepted bundle
  bundles      INTEGER NOT NULL DEFAULT 0,
  revoked_at   TEXT,                     -- set to revoke this consumer alone; its bundles are then rejected
  revoke_note  TEXT
);
