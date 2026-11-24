#!/usr/bin/env node
// tab-census.mjs — count open page tabs by URL (grouped), to see duplicate worker-tab piles.
const PORT = process.env.CDP_PORT || '9223';
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const pages = list.filter(x => x.type === 'page');
const byUrl = {};
for (const x of pages) {
  const url = x.url || '';
  const hash = url.split('#')[1] || '';
  const key = url.split('#')[0] + (/(_w|_fbw|_igw|_wi)=/.test(url) ? '#' + hash : '');
  byUrl[key] = (byUrl[key] || 0) + 1;
}
console.log('TOTAL page tabs:', pages.length);
for (const [u, n] of Object.entries(byUrl).sort((a, b) => b[1] - a[1])) {
  console.log(`  x${n}\t${u.slice(0, 78)}`);
}
