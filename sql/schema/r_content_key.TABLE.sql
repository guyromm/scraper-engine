-- r_content_key (SQLite)
CREATE TABLE IF NOT EXISTS r_content_key (  /* CAPTURE CONTENT KEYS (2026-11-13, board #269/1). One row per capture whose app declared capture.contentKeys for its op: vk is a hash of the items the app's views extract (for Instagram grid pages, the sorted shortcode + carousel-size list), written by the capture path in the same transaction as the r row (id = that r.id). A view that keeps only the FIRST sighting of each item skips a capture when an earlier capture has the same (op, vk), without parsing its body. A separate small table, not a column on r: an index on r would have to scan the whole multi-GB table to build, and reading a column stored after r.v walks every overflow page of v. Rows are tiny and stay after their r row retires, so a later repeat is still recognised. */
  id INTEGER PRIMARY KEY,   -- = r.id of the capture
  op TEXT NOT NULL,         -- = r.op
  vk TEXT NOT NULL          -- '<item count>:<64-bit hex hash>' from src/shared/content-key.js
);
