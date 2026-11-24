#!/usr/bin/env node
// cdp-has-cookie.mjs <domain-suffix> <cookie-name> — prints "yes" if the running Chrome (CDP on $CfT_PORT, default
// 9223) holds a cookie with that name for that domain, "no" if it does not, nothing (exit 1) if CDP is unreachable.
// PRESENCE ONLY: the cookie's value is never printed or returned (session cookies are credentials).
// Used by worker-tab-monitor to tell a logged-out Instagram (no `sessionid`) from a missing worker tab (#212).
const [domain, name] = process.argv.slice(2);
if (!domain || !name) { console.error('usage: cdp-has-cookie.mjs <domain-suffix> <cookie-name>'); process.exit(2); }
const port = process.env.CfT_PORT || process.env.CDP_PORT || '9223';
const fail = () => process.exit(1);
setTimeout(fail, 10000);
try {
  const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(v.webSocketDebuggerUrl);
  ws.onerror = fail;
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Storage.getCookies' }));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id !== 1) return;
    if (!m.result) fail();
    const has = m.result.cookies.some((c) => c.name === name && (c.domain === domain || c.domain.endsWith('.' + domain) || c.domain === '.' + domain));
    console.log(has ? 'yes' : 'no');
    process.exit(0);
  };
} catch { fail(); }
