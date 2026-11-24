-- p2p_seed_frames (SQLite)
CREATE TABLE IF NOT EXISTS p2p_seed_frames (  /* Frame index of a seed (board #36): each independently compressed zstd
  frame of the seed file, the rowid span of the snapshot rows inside it, where it sits in the file and its SHA-1.
  Serving piece N = regenerate the 1-2 frames overlapping it from those rows and check the hash. */
  seed_id      INTEGER NOT NULL,      -- p2p_seeds.id / p2p_seed_recipe.seed_id
  frame_no     INTEGER NOT NULL,
  rowid_lo     INTEGER NOT NULL,      -- first snapshot rowid in the frame (inclusive)
  rowid_hi     INTEGER NOT NULL,      -- last snapshot rowid in the frame (inclusive)
  byte_offset  INTEGER NOT NULL,      -- offset of the frame in the seed file
  byte_len     INTEGER NOT NULL,
  sha1         TEXT NOT NULL,
  PRIMARY KEY (seed_id, frame_no)
);
