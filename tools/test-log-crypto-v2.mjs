// test-log-crypto-v2.mjs: v2 public-key log envelopes (#308/6). Run: node tools/test-log-crypto-v2.mjs
import { generateReaderKeyPair, generateSigningKeyPair, encryptJsonForReaders, decryptJsonAsReader, keyFingerprint } from '../src/shared/log-crypto.js';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('FAIL', m); } };
const rejects = async (p, m) => { try { await p; fail++; console.log('FAIL (no throw)', m); } catch { pass++; } };

const rA = await generateReaderKeyPair(), rB = await generateReaderKeyPair(), rX = await generateReaderKeyPair();
const c1 = await generateSigningKeyPair(), c2 = await generateSigningKeyPair();
const readers = [{ id: 'reader-a', publicJwk: rA.publicJwk }, { id: 'reader-b', publicJwk: rB.publicJwk }];
const payload = { scope: '*', rows: [{ id: 1, msg: 'hello' }, { id: 2, msg: 'שלום' }] };
const env = await encryptJsonForReaders(readers, '*', payload, c1);

ok(!JSON.stringify(env).includes('hello'), 'ciphertext hides plaintext');
ok(!JSON.stringify(env).includes(c1.privateJwk.d), 'signer private key not in envelope');
const a = await decryptJsonAsReader('reader-a', rA.privateJwk, env);
ok(JSON.stringify(a.value) === JSON.stringify(payload), 'reader A round trip');
ok(a.signerFp === await keyFingerprint(c1.publicJwk), 'signer fingerprint = consumer key');
const b = await decryptJsonAsReader('reader-b', rB.privateJwk, env);
ok(JSON.stringify(b.value) === JSON.stringify(payload), 'reader B round trip');
ok((await keyFingerprint(c1.publicJwk)) !== (await keyFingerprint(c2.publicJwk)), 'distinct consumers, distinct fingerprints');

await rejects(decryptJsonAsReader('outsider', rX.privateJwk, env), 'non-reader has no recipient entry');
await rejects(decryptJsonAsReader('reader-a', rX.privateJwk, env), 'wrong private key for a listed reader id');
await rejects(decryptJsonAsReader('reader-a', rB.privateJwk, env), 'reader B key under reader A id');
const t1 = { ...env, ct: env.ct.slice(0, -4) + (env.ct.endsWith('AAAA') ? 'BBBB' : 'AAAA') };
await rejects(decryptJsonAsReader('reader-a', rA.privateJwk, t1), 'tampered ciphertext');
const t2 = { ...env, signer: c2.publicJwk };
await rejects(decryptJsonAsReader('reader-a', rA.privateJwk, t2), 'signer swapped (signature no longer verifies)');
const forged = await encryptJsonForReaders(readers, '*', payload, c2);
const t3 = { ...forged, signer: c1.publicJwk };
await rejects(decryptJsonAsReader('reader-a', rA.privateJwk, t3), 'c2 cannot pass as c1');
const t4 = { ...env, recipients: env.recipients.filter((r) => r.rid !== 'reader-b') };
await rejects(decryptJsonAsReader('reader-a', rA.privateJwk, t4), 'recipient list edited after signing');
await rejects(encryptJsonForReaders([], '*', payload, c1), 'no readers');
const env2 = await encryptJsonForReaders(readers, '*', payload, c1);
ok(env2.iv !== env.iv && env2.epk.x !== env.epk.x, 'fresh iv + ephemeral key per bundle');

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
