<script>
  // Engine-level LLM assistant. Chats with the local llama.cpp (Qwen) and can call READ-ONLY SQL
  // tools that enabled apps declare in their manifest (`tools[]`). The tool-loop runs in the service
  // worker; here we render the transcript: streamed prose, "🔧 calling <tool>" chips, and inline
  // result TABLES (baked-in tabular display). Toggle "use tools" off for a plain chat.
  import { onMount, tick } from 'svelte';
  import * as llm from '../lib/llm-io.js';

  let inputEl;   // textarea ref, for autofocus on load

  let up = $state(null);
  let useTools = $state(true);
  let input = $state('How many WhatsApp messages mention "hello"? Show me a few.');
  let busy = $state(false);
  let err = $state('');
  let handle = null;

  // Transcript = ordered list of items: {role:'user',text} | {role:'assistant',text} |
  // {role:'tool',name,args} | {role:'table',tool,columns,rows,truncated} | {role:'toolError',...}
  let items = $state([]);

  async function checkHealth() { try { const r = await llm.health(); up = !!r.up; } catch { up = false; } }
  onMount(async () => { checkHealth(); await tick(); inputEl?.focus(); });

  function push(item) { items = [...items, item]; }
  // Append text to the last assistant bubble, creating one if the previous item isn't assistant prose.
  function appendAssistant(text) {
    const last = items[items.length - 1];
    if (last && last.role === 'assistant' && last.streaming) {
      last.text += text; items = [...items];
    } else {
      push({ role: 'assistant', text, streaming: true });
    }
  }

  async function send() {
    const q = input.trim(); if (!q || busy) return;
    input = ''; err = ''; busy = true;
    push({ role: 'user', text: q });
    // Build the message history from the transcript's user/assistant turns only.
    const messages = items
      .filter(i => i.role === 'user' || (i.role === 'assistant' && i.text))
      .map(i => ({ role: i.role, content: i.text }));

    handle = llm.chatStream(
      messages,
      { useTools, max_tokens: 512, temperature: 0.2 },
      (delta) => appendAssistant(delta),
      {
        onTool: ({ tool, args }) => push({ role: 'tool', name: tool, args }),
        onTable: (t) => push({ role: 'table', ...t }),
        onToolError: (e) => push({ role: 'toolError', ...e }),
      },
    );
    try {
      await handle.promise;
      const last = items[items.length - 1];
      if (last && last.role === 'assistant') { last.streaming = false; items = [...items]; }
    } catch (e) {
      err = String(e.message || e);
    }
    busy = false; handle = null;
  }

  function stop() { handle?.abort(); }
  function clear() { items = []; err = ''; }
  // Ctrl+Enter (or Cmd+Enter) submits; plain Enter inserts a newline so multi-line prompts are easy.
  function onKey(e) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); } }

  const shortTool = (n) => (n || '').replace('__', ' · ');
  const fmt = (v) => v === null || v === undefined ? '' : String(v);
</script>

<div class="asst">
  <div class="head">
    <h2>Assistant</h2>
    <span class="health {up === null ? 'unk' : up ? 'ok' : 'down'}">{up === null ? 'checking…' : up ? '● llm up' : '● llm down'}</span>
    <label class="tgl"><input type="checkbox" bind:checked={useTools} /> use app tools</label>
    <button class="mini" onclick={clear}>clear</button>
  </div>
  <p class="hint">Asks the local model (Qwen). With <b>app tools</b> on, it can call read-only SQL tools
    that apps declare (e.g. WhatsApp <code>search_messages</code>) and results render as tables below.</p>

  <div class="transcript">
    {#each items as it (it)}
      {#if it.role === 'user'}
        <div class="bubble user">{it.text}</div>
      {:else if it.role === 'assistant'}
        <div class="bubble asst">{it.text}{#if it.streaming}<span class="caret">▋</span>{/if}</div>
      {:else if it.role === 'tool'}
        <div class="toolchip">🔧 <b>{shortTool(it.name)}</b>{#if it.args && Object.keys(it.args).length}<span class="args">({Object.entries(it.args).map(([k,v]) => `${k}: ${v}`).join(', ')})</span>{/if}</div>
      {:else if it.role === 'toolError'}
        <div class="toolchip err">⚠ {shortTool(it.tool)}: {it.error}</div>
      {:else if it.role === 'table'}
        <div class="tablewrap">
          <div class="tcap">{shortTool(it.tool)} — {it.rows.length} row{it.rows.length===1?'':'s'}{#if it.truncated} (truncated){/if}</div>
          {#if it.rows.length}
            <div class="scroll">
              <table>
                <thead><tr>{#each it.columns as c}<th>{c}</th>{/each}</tr></thead>
                <tbody>
                  {#each it.rows as r}<tr>{#each it.columns as c}<td>{fmt(r[c])}</td>{/each}</tr>{/each}
                </tbody>
              </table>
            </div>
          {:else}<div class="norows">no rows</div>{/if}
        </div>
      {/if}
    {/each}
  </div>

  {#if err}<div class="banner bad">{err}</div>{/if}

  <div class="composer">
    <textarea bind:this={inputEl} bind:value={input} rows="2" placeholder="Ask something… (Ctrl+Enter to send)" onkeydown={onKey}></textarea>
    {#if busy}<button class="stop" onclick={stop}>Stop</button>
    {:else}<button class="primary" onclick={send} disabled={up === false}>Send</button>{/if}
  </div>
</div>

<style>
  .asst { padding: 16px; font: 13px system-ui, sans-serif; max-width: 900px; display: flex; flex-direction: column; height: calc(100vh - 60px); box-sizing: border-box; }
  .head { display: flex; align-items: center; gap: 12px; }
  h2 { font-size: 16px; margin: 0; }
  .health { font-size: 12px; padding: 2px 8px; border-radius: 10px; }
  .health.ok { color: #065f46; background: #ecfdf5; } .health.down { color: #991b1b; background: #fef2f2; } .health.unk { color: #64748b; background: #f1f5f9; }
  .tgl { font-size: 12px; color: #475569; display: flex; align-items: center; gap: 5px; margin-left: auto; }
  .mini { font: 11px system-ui; padding: 2px 8px; border: 1px solid #ccc; border-radius: 5px; background: #fff; cursor: pointer; }
  .hint { color: #667; font-size: 12px; margin: 6px 0 10px; }
  .hint code { background: #f1f5f9; padding: 1px 4px; border-radius: 3px; }
  .transcript { flex: 1; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; padding: 4px 2px; }
  .bubble { padding: 8px 12px; border-radius: 10px; max-width: 90%; white-space: pre-wrap; word-break: break-word; line-height: 1.45; }
  .bubble.user { align-self: flex-end; background: #2563eb; color: #fff; }
  .bubble.asst { align-self: flex-start; background: #f1f5f9; color: #1e293b; }
  .caret { color: #94a3b8; animation: blink 1s step-end infinite; }
  @keyframes blink { 50% { opacity: 0; } }
  .toolchip { align-self: flex-start; font-size: 11px; color: #7c3aed; background: #f5f3ff; border: 1px solid #ddd6fe; padding: 3px 9px; border-radius: 12px; }
  .toolchip .args { color: #9488b8; margin-left: 4px; }
  .toolchip.err { color: #991b1b; background: #fef2f2; border-color: #fecaca; }
  .tablewrap { align-self: flex-start; width: 100%; border: 1px solid #e2e8f0; border-radius: 8px; overflow: hidden; }
  .tcap { font-size: 11px; color: #64748b; padding: 5px 10px; background: #f8fafc; border-bottom: 1px solid #eef0f3; }
  .scroll { overflow-x: auto; }
  table { border-collapse: collapse; font-size: 12px; width: max-content; min-width: 100%; }
  th, td { border: 1px solid #eef0f3; padding: 4px 8px; text-align: left; white-space: nowrap; max-width: 420px; overflow: hidden; text-overflow: ellipsis; }
  thead th { background: #f8f9fb; font-weight: 600; color: #475569; }
  .norows { padding: 8px 10px; color: #94a3b8; font-size: 12px; }
  .banner.bad { padding: 8px 12px; border-radius: 6px; background: #fef2f2; color: #991b1b; border: 1px solid #fecaca; font-size: 12px; margin: 8px 0; }
  .composer { display: flex; gap: 8px; align-items: flex-end; margin-top: 10px; }
  textarea { flex: 1; box-sizing: border-box; font: 13px system-ui; padding: 8px; border: 1px solid #cbd5e1; border-radius: 8px; resize: vertical; }
  button.primary { font: 13px system-ui; padding: 8px 18px; border-radius: 8px; background: #2563eb; color: #fff; border: 1px solid #2563eb; cursor: pointer; }
  button.primary:disabled { opacity: .5; }
  button.stop { font: 13px system-ui; padding: 8px 16px; border-radius: 8px; background: #fff; color: #991b1b; border: 1px solid #fca5a5; cursor: pointer; }
</style>
