import { MSG, ensureOffscreen } from '../shared/messaging.js';

const enabledEl = document.getElementById('enabled');
const captures1hEl = document.getElementById('captures1h');
const captures24hEl = document.getElementById('captures24h');
const dbSizeEl = document.getElementById('dbSize');
const openBtn = document.getElementById('openDashboard');

// ---- Toggle ----
chrome.storage.sync.get('enabled', (d) => {
  enabledEl.checked = d.enabled !== false;
});

enabledEl.addEventListener('change', () => {
  chrome.storage.sync.set({ enabled: enabledEl.checked });
});

// ---- Open dashboard ----
openBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('src/dashboard-host/host.html') });
  window.close();
});

// ---- Stats ----
async function loadStats() {
  try {
    await ensureOffscreen();

    const now = new Date().toISOString();
    const h1 = new Date(Date.now() - 3600_000).toISOString();
    const h24 = new Date(Date.now() - 86400_000).toISOString();

    const [r1h, r24h, status] = await Promise.all([
      chrome.runtime.sendMessage({
        type: MSG.DB_QUERY,
        sql: 'SELECT COUNT(*) as c FROM r WHERE ts >= ?',
        params: [h1],
      }),
      chrome.runtime.sendMessage({
        type: MSG.DB_QUERY,
        sql: 'SELECT COUNT(*) as c FROM r WHERE ts >= ?',
        params: [h24],
      }),
      chrome.runtime.sendMessage({ type: MSG.GET_STATUS }),
    ]);

    captures1hEl.textContent = r1h?.rows?.[0]?.c ?? '-';
    captures24hEl.textContent = r24h?.rows?.[0]?.c ?? '-';

    if (status?.opfsUsage) {
      const mb = (status.opfsUsage / (1024 * 1024)).toFixed(1);
      dbSizeEl.textContent = `${mb} MB`;
    }
  } catch (e) {
    console.error('[popup] stats error:', e);
  }
}

loadStats();
