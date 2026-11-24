#!/usr/bin/env node
// Face-clustering evaluation against HUMAN LABELS.
//
// The user labeled many face clusters with people's names in the WhatsApp dashboard; because they
// re-used the same name across the several clusters one person was split into, those labels are a
// ground-truth partition (faces sharing a name = same person). `tools/face-eval/labels-embeddings.json`
// is the frozen snapshot (name -> [{face_id, media_rowid, e:embedding}]); `label-face-associations.json`
// is the same minus embeddings (the stable label↔photo map).
//
// This harness sweeps linkage × threshold and scores each partition by PAIRWISE precision/recall/F1
// against the labels, so the clustering threshold in apps/whatsapp/compute/index.js is chosen from data,
// not by eye. RE-RUN after any change to the embedder, alignment, or clustering:  node tools/face-eval/eval.mjs
//
// FINDING (2026-07-22, 200 labeled faces / 37 people, mostly kids 4-8): average-linkage @0.36 is optimal
// (F1 0.951, P 0.966, R 0.938). That is the value shipped in CLUSTER_THRESHOLD. Complete/single linkage
// and min-pair guards all scored worse. See memory face-clustering-method.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const gt = JSON.parse(readFileSync(join(HERE, 'labels-embeddings.json')));

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

const faces = [];
for (const name in gt) for (const f of gt[name]) faces.push({ e: f.e, lab: name });
const N = faces.length;
const S = Array.from({ length: N }, () => new Float64Array(N));
for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) { const s = dot(faces[i].e, faces[j].e); S[i][j] = s; S[j][i] = s; }

// same/different cosine distribution (the separability of THIS dataset)
const same = [], diff = [];
for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) (faces[i].lab === faces[j].lab ? same : diff).push(S[i][j]);
same.sort((a, b) => a - b); diff.sort((a, b) => a - b);
const pct = (a, p) => a[Math.floor(p * a.length)];

// HAC with selectable linkage: 'average' (UPGMA), 'complete' (min), 'single' (max).
function hac(mode, th) {
  const L = Array.from({ length: N }, (_, i) => Float64Array.from(S[i]));
  const cl = Array.from({ length: N }, (_, i) => [i]);
  const sz = new Array(N).fill(1), alive = new Array(N).fill(true);
  let live = N;
  while (live > 1) {
    let bi = -1, bj = -1, best = th;
    for (let i = 0; i < N; i++) { if (!alive[i]) continue; for (let j = i + 1; j < N; j++) { if (!alive[j]) continue; if (L[i][j] >= best) { best = L[i][j]; bi = i; bj = j; } } }
    if (bi < 0) break;
    cl[bi] = cl[bi].concat(cl[bj]); alive[bj] = false; live--;
    const ni = sz[bi], nj = sz[bj];
    for (let k = 0; k < N; k++) {
      if (!alive[k] || k === bi) continue;
      const v = mode === 'complete' ? Math.min(L[bi][k], L[bj][k])
              : mode === 'single' ? Math.max(L[bi][k], L[bj][k])
              : (ni * L[bi][k] + nj * L[bj][k]) / (ni + nj);
      L[bi][k] = L[k][bi] = v;
    }
    sz[bi] = ni + nj;
  }
  const lab = new Array(N); let g = 0;
  for (let i = 0; i < N; i++) if (alive[i]) { for (const m of cl[i]) lab[m] = g; g++; }
  return lab;
}
function score(pred) {
  let tp = 0, fp = 0, fn = 0;
  for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) {
    const t = faces[i].lab === faces[j].lab, p = pred[i] === pred[j];
    if (p && t) tp++; else if (p && !t) fp++; else if (!p && t) fn++;
  }
  const P = tp / (tp + fp || 1), R = tp / (tp + fn || 1);
  return { P, R, F: 2 * P * R / (P + R || 1), nc: new Set(pred).size };
}

console.log(`labeled: ${Object.keys(gt).length} people, ${N} faces  (true clusters = ${Object.keys(gt).length})`);
console.log(`SAME-person cosine: p10 ${pct(same, .1).toFixed(3)}  p25 ${pct(same, .25).toFixed(3)}  median ${pct(same, .5).toFixed(3)}`);
console.log(`DIFF-person cosine: median ${pct(diff, .5).toFixed(3)}  p95 ${pct(diff, .95).toFixed(3)}  p99 ${pct(diff, .99).toFixed(3)}  max ${diff[diff.length - 1].toFixed(3)}`);
console.log('\n mode      th    clusters   Prec   Recall   F1');
let bestF = 0, bestCfg = '';
for (const mode of ['average', 'complete', 'single']) {
  for (const th of [0.30, 0.34, 0.36, 0.38, 0.40, 0.44, 0.48, 0.52, 0.56, 0.60]) {
    const s = score(hac(mode, th));
    if (s.F > bestF) { bestF = s.F; bestCfg = `${mode} @${th.toFixed(2)}`; }
    console.log(`  ${mode.padEnd(9)} ${th.toFixed(2)}   ${String(s.nc).padStart(3)}      ${s.P.toFixed(3)}  ${s.R.toFixed(3)}  ${s.F.toFixed(3)}`);
  }
  console.log('');
}
console.log(`BEST: ${bestCfg}  F1=${bestF.toFixed(3)}   (shipped: average @0.36 in apps/whatsapp/compute/index.js)`);
