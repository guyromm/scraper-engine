-- r (SQLite)
CREATE TABLE IF NOT EXISTS r (id INTEGER PRIMARY KEY NOT NULL, ts TEXT, req_h TEXT, resp_h TEXT, s INTEGER, v TEXT, url text, method text, page_url text, tab_id INTEGER, browser_ip text, user_agent text, req_body TEXT, op TEXT, app TEXT, origin TEXT NOT NULL DEFAULT 'local', src_id INTEGER, nbytes INTEGER);
