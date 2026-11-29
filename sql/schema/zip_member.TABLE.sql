-- zip_member (SQLite)
CREATE TABLE IF NOT EXISTS zip_member (  /* CONSUMER ZIP MEMBERS (#37 pyramid, the maintainer #5391): every P2P peer id met in a
     consumer zip's room, so a row that came up from a zip can always be traced back ("who poisoned us"). One row per
     (zip, peer session id); a peer gets a new id on every page load and a new name after a DB wipe, so ALL ids seen
     are kept. depth 0 = met directly in this install's zip room (role parent: our child; role child: our parent);
     depth >= 1 = a descendant our child reported up (it is a member of one of the child's own zips), via_peer_id =
     the child that reported it. A row from zip Z is one whose import_peer_id is a member of Z:
       SELECT t.* FROM <app>_snapshot t JOIN zip_member z ON z.peer_id = t.import_peer_id WHERE z.zip_id = ?;
     Revoking a zip (removing its secret) keeps these rows, so its data stays attributable; purging that data is an
     explicit DELETE using the same join (docs/CONSUMER-EXTENSIONS.md). */
  zip_id      TEXT NOT NULL,                         -- the zip's id (trust entry label 'zip:<zip_id>')
  peer_id     TEXT NOT NULL,                         -- Trystero session id of the member (= snapshot import_peer_id)
  peer_name   TEXT,                                  -- its display name when last seen
  role        TEXT,                                  -- our role in this zip: 'parent' (peer = a child) | 'child' (peer = our parent)
  depth       INTEGER NOT NULL DEFAULT 0,            -- 0 = met directly; n = reported up through n children
  via_peer_id TEXT,                                  -- for depth >= 1: the direct child that reported it
  first_seen  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen   TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (zip_id, peer_id)
);
