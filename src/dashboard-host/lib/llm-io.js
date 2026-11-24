// Dashboard-host client for the local LLM (llama.cpp / OpenAI-compatible) endpoint.
// Thin wrapper over the service worker's llm:* handlers (the SW fetches the endpoint directly —
// it has the <all_urls> host permission, so no CORS / mixed-content problem). See the llm:* handler
// in src/background/index.js. This is the plumbing layer for the local Qwen used for "describes".

async function send(msg) {
  const r = await chrome.runtime.sendMessage(msg);
  if (r?.error && r.ok === false) throw new Error(r.error);
  return r;
}

// Is the local llama-server reachable? → { ok, up }
export function health() { return send({ type: 'llm:health' }); }

// One-shot chat completion. messages = [{role,content}, ...]. Returns { ok, content, raw } or throws.
export async function chat(messages, opts = {}) {
  const r = await send({ type: 'llm:chat', messages, ...opts });
  if (!r.ok) throw new Error(r.error || 'llm chat failed');
  return r;
}

// Streaming chat / assistant over a long-lived Port. Handlers:
//   onDelta(text)              — a token chunk of the assistant's prose
//   handlers.onTool({tool,args}) — the model is CALLING a tool (show a "calling…" chip)
//   handlers.onTable({tool,columns,rows,truncated}) — a tool returned rows (render a table)
//   handlers.onToolError({tool,error})              — a tool failed
// Pass opts.useTools=true to enable the app-declared-tool loop (engine assistant). Resolves with
// { content, timings } when done; rejects on error. Returns a handle with .abort().
export function chatStream(messages, opts = {}, onDelta = () => {}, handlers = {}) {
  const port = chrome.runtime.connect({ name: 'llm-stream' });
  let content = '';
  const promise = new Promise((resolve, reject) => {
    port.onMessage.addListener((m) => {
      if (m.error) { reject(new Error(m.error)); try { port.disconnect(); } catch {} ; return; }
      if (m.aborted) { resolve({ content, timings: null, aborted: true }); return; }
      if (m.tool) { handlers.onTool?.(m); return; }
      if (m.table) { handlers.onTable?.(m.table); return; }
      if (m.toolError) { handlers.onToolError?.(m.toolError); return; }
      if (m.delta) { content += m.delta; onDelta(m.delta); return; }
      if (m.done) { resolve({ content, timings: m.timings || null }); try { port.disconnect(); } catch {} }
    });
    port.onDisconnect.addListener(() => { /* settled in normal flow */ });
    port.postMessage({ type: 'llm:chat-stream', messages, ...opts });
  });
  return { promise, abort: () => { try { port.disconnect(); } catch {} } };
}
