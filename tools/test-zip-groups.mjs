#!/usr/bin/env node
// Unit test for src/shared/zip-groups.js (#37 pyramid): gate split, catalog scoping, the per-role policy and the
// provenance rule for rows from a zip child. Pure functions, no browser. Run: node tools/test-zip-groups.mjs
import {
  normalizeTrustEntry, splitGates, catalogForGate, engineCatalogForGate, zipDataInGrant, zipDataOutGrant,
  zipCodeInGrant, zipCodeOutAllowed, zipRowProvenance, isZipLabel,
} from '../src/shared/zip-groups.js';

let fail = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) fail++; };
const S = 'x'.repeat(64);

const real = normalizeTrustEntry({ label: 'fleet', secret: S, extra: 1 });
ok(JSON.stringify(Object.keys(real)) === '["label","secret"]', 'real group keeps only label + secret');
const parent = normalizeTrustEntry({ kind: 'zip', zipId: 'a1', role: 'parent', secret: S, apps: ['facebook'], tables: { facebook: ['fb_group_posts_snapshot'] } });
const child = normalizeTrustEntry({ kind: 'zip', zipId: 'b2', role: 'child', secret: S, apps: ['facebook'], parentName: 'peer-a' });
ok(parent.label === 'zip:a1' && isZipLabel(parent.label), 'zip label is zip:<id>, whatever label was given');
ok(normalizeTrustEntry({ kind: 'zip', zipId: 'c', role: 'boss', secret: S }) === null, 'bad role rejected');
ok(normalizeTrustEntry({ label: 'x', secret: 'short' }) === null, 'short secret rejected');

{ const { primary, side } = splitGates([parent, child, real]);
  ok(primary === real && side.length === 2, 'a real group stays the primary gate; zips become side gates'); }
{ const { primary, side } = splitGates([parent, child]);
  ok(primary === child && side.length === 1 && side[0] === parent, 'no real group: the child zip is primary, the parent zip a side gate'); }
{ const { primary, side } = splitGates([real]);
  ok(primary === real && side.length === 0, 'real groups only: unchanged (one primary, no side rooms)'); }

const cat = { displayName: 'peer-a', seeds: [{ table: 'fb_group_posts_snapshot' }, { table: 'fb_reactions_snapshot' }],
  rangeSeeds: [{ table: 'fb_reactions_snapshot' }], tables: [{ name: 'fb_group_posts_snapshot' }, { name: 'fb_reactions_snapshot' }] };
ok(catalogForGate(real, 'facebook', cat) === cat, 'real group: catalog unchanged');
{ const c = catalogForGate(parent, 'facebook', cat);
  ok(c.seeds.length === 1 && c.rangeSeeds.length === 0 && c.tables.length === 1, 'parent: only the zip tables advertised'); }
ok(catalogForGate(parent, 'instagram', cat) === null, 'parent: an app outside the zip is not advertised');
ok(catalogForGate(child, 'facebook', cat) === cat, 'child: all its data for the zip apps');
{ const e = engineCatalogForGate(parent, { scrapers: [{ slug: 'facebook' }, { slug: 'instagram' }, { slug: 'engine' }] });
  ok(e.scrapers.map((s) => s.slug).join() === 'facebook,engine', 'engine catalog in a zip room: zip apps + engine'); }

ok(zipDataInGrant([parent], 'any-child', 'facebook') === 'a1', 'parent accepts data from any member (choice b)');
ok(zipDataInGrant([parent], 'any-child', 'instagram') === null, 'parent: not for apps outside the zip');
ok(zipDataInGrant([child], 'peer-a', 'facebook') === 'b2', 'child accepts data from its parent');
ok(zipDataInGrant([child], 'sibling', 'facebook') === null, 'child: never from a sibling');
ok(zipDataOutGrant([parent], 'kid', 'facebook', 'fb_group_posts_snapshot') === 'a1', 'parent serves a zip table to a member');
ok(zipDataOutGrant([parent], 'kid', 'facebook', 'fb_reactions_snapshot') === null, 'parent: not a table outside the zip');
ok(zipDataOutGrant([child], 'peer-a', 'facebook', 'fb_reactions_snapshot') === 'b2', 'child serves all its zip-app data to the parent');
ok(zipDataOutGrant([child], 'sibling', 'facebook', 'fb_reactions_snapshot') === null, 'child: nothing to a sibling');
ok(zipCodeInGrant([child], 'peer-a', 'facebook') === 'b2' && zipCodeInGrant([child], 'peer-a', 'engine') === 'b2', 'child takes code from the parent (zip apps + engine)');
ok(zipCodeInGrant([child], 'peer-a', 'instagram') === null, 'child: no code for apps outside the zip');
ok(zipCodeInGrant([parent], 'kid', 'facebook') === null, 'parent NEVER takes code from a child');
ok(zipCodeOutAllowed(parent, 'facebook') && zipCodeOutAllowed(parent, 'engine') && !zipCodeOutAllowed(parent, 'instagram'), 'parent serves code: zip apps + engine only');
ok(!zipCodeOutAllowed(child, 'facebook'), 'a child serves no code in the zip room');

const ids = new Set(['kid1', 'grandkid1']);
ok(zipRowProvenance({ import_source: 'peer', import_peer_name: 'peer-a', import_peer_id: 'old' }, ids, 'peer-a') === 'drop', 'a row claiming to originate here is dropped (echo or forgery)');
ok(zipRowProvenance({ import_source: 'peer', import_peer_name: 'gk', import_peer_id: 'grandkid1' }, ids, 'peer-a') === 'keep', 'origin inside the zip subtree is kept');
ok(zipRowProvenance({ import_source: 'peer', import_peer_name: 'far-owl', import_peer_id: 'zz' }, ids, 'peer-a') === 'stamp', 'an origin outside the subtree is attributed to the sender');
ok(zipRowProvenance({ import_source: 'local' }, ids, 'peer-a') === 'stamp', "the child's own row is attributed to the child");

console.log(fail ? `${fail} FAILED` : 'all passed');
process.exit(fail ? 1 : 0);
