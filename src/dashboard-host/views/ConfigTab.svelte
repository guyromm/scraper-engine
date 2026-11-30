<script>
  // CONFIG screen kind (#431, doc:ext-ui-review): one place for configuration. Step 1 holds the two existing views as
  // sub-tabs: Export/Import (ConfigView, JSON) and Remotes (SyncView, the PostgREST push remotes, formerly the "Export"
  // top tab). The typed _meta editor comes in step 6. Sub-tab in the URL (`ctab`), so a refresh returns here.
  import ConfigView from './ConfigView.svelte';
  import SyncView from './SyncView.svelte';
  import { readViewKey, writeViewKey } from '../lib/view-state.js';

  const TABS = [
    { id: 'io',      label: 'Export / Import' },
    { id: 'remotes', label: 'Remotes' },
  ];
  let tab = $state(readViewKey('ctab', TABS.map((t) => t.id), 'io'));
  function pick(id) { tab = id; writeViewKey('ctab', id === 'io' ? null : id); }
</script>

<div class="ctab">
  <div class="sub-tabs">
    {#each TABS as t (t.id)}
      <button class:on={tab === t.id} onclick={() => pick(t.id)}>{t.label}</button>
    {/each}
  </div>
  {#if tab === 'remotes'}<SyncView />{:else}<ConfigView />{/if}
</div>

<style>
  .sub-tabs { display: flex; gap: 4px; padding: 10px 16px 0; }
  .sub-tabs button { background: #fff; border: 1px solid #ccc; border-radius: 4px; padding: 4px 12px; cursor: pointer; font-size: 13px; }
  .sub-tabs button.on { background: #e8f0fe; border-color: #1a73e8; color: #1a73e8; font-weight: 600; }
</style>
