// Encryption for SHARED LOG SEEDS.
//
// WHAT THIS PROTECTS AND WHAT IT DOES NOT
// Log seeds carry OPERATIONAL data from someone else's machine — urls, handles, error strings,
// timings. That is a genuine privacy escalation over ordinary snapshot seeds (which carry collected
// public data), so log payloads cross the wire ENCRYPTED and a peer without the key gets ciphertext
// it cannot read. It does NOT protect against a peer who legitimately holds the key, and it does
// NOT excuse logging secrets in the first place — redaction happens before this, in shared/logger.js,
// because encrypted PII is still PII.
//
// THE KEY MODEL (the part the user's requirement actually turns on)
// ONE master secret per distribution, stored in _meta.log_master_secret. Per-scope keys are DERIVED,
// never stored separately:
//
//     scope_key = HKDF-SHA256(ikm = master_secret, salt = "yad2-log-v1", info = scope)
//
// This is what makes "a master password pre-seeded in the zip also covers apps installed LATER"
// true rather than aspirational: the key for an app that did not exist at zip time is derivable the
// moment that app is installed, with no re-provisioning, no key exchange, and no second secret.
//
// It is a GENERATED 32-byte key, not a human-typed password. A typed password would be low-entropy
// and reused across services; this is a machine-to-machine credential and is treated as one.
//
// ROTATION IS MANDATORY, NOT OPTIONAL. Anyone holding a distribution zip holds its log key — that is
// inherent to pre-seeding it so a fresh install works unattended. So every payload carries the key
// VERSION, and old logs stay readable after the secret is rotated.

const SALT = 'yad2-log-v1';
const ENC = new TextEncoder();
const DEC = new TextDecoder();

function b64encode(bytes) {
  let s = '';
  const b = new Uint8Array(bytes);
  // Chunked: String.fromCharCode.apply blows the call stack on large payloads.
  for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode.apply(null, b.subarray(i, i + 32768));
  return btoa(s);
}

function b64decode(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Generate a fresh master secret (32 random bytes, base64). */
export function generateMasterSecret() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return b64encode(bytes);
}

/**
 * Derive the AES-GCM key for one scope from the master secret.
 * HKDF binds the key to BOTH the salt (this scheme) and the info (this scope), so a key leaked for
 * one app cannot decrypt another app's logs, and the engine's own key is likewise separate.
 */
export async function deriveScopeKey(masterSecretB64, scope) {
  if (!masterSecretB64) throw new Error('no log master secret');
  const ikm = b64decode(masterSecretB64);
  const base = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: ENC.encode(SALT), info: ENC.encode(String(scope)) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt bytes for a scope. Returns a self-describing envelope so a receiver can decrypt without
 * out-of-band knowledge of the parameters — and so a FUTURE scheme change is detectable rather than
 * silently mis-decrypted.
 * @returns {{v:number, alg:string, scope:string, kv:number, iv:string, ct:string}}
 */
export async function encryptForScope(masterSecretB64, scope, bytes, keyVersion = 1) {
  const key = await deriveScopeKey(masterSecretB64, scope);
  const iv = new Uint8Array(12);                 // 96-bit IV is the GCM standard
  crypto.getRandomValues(iv);                    // RANDOM PER PAYLOAD — reusing an IV under the same
                                                 // key breaks GCM catastrophically, so never derive
                                                 // it from anything counter-like or reuse it.
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
  return { v: 1, alg: 'A256GCM', scope: String(scope), kv: keyVersion, iv: b64encode(iv), ct: b64encode(ct) };
}

/**
 * Decrypt an envelope. Throws on a wrong key, a tampered payload, or an unknown scheme version —
 * GCM authenticates, so a failure here means "do not trust this", never "use it anyway".
 * @returns {Uint8Array}
 */
export async function decryptEnvelope(masterSecretB64, env) {
  if (!env || env.v !== 1 || env.alg !== 'A256GCM') {
    throw new Error(`unsupported log envelope (v=${env?.v} alg=${env?.alg})`);
  }
  const key = await deriveScopeKey(masterSecretB64, env.scope);
  const iv = b64decode(env.iv);
  const ct = b64decode(env.ct);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new Uint8Array(plain);
}

/** Convenience: encrypt a JS value as JSON. */
export async function encryptJson(masterSecretB64, scope, value, keyVersion = 1) {
  return encryptForScope(masterSecretB64, scope, ENC.encode(JSON.stringify(value)), keyVersion);
}

/** Convenience: decrypt an envelope back to a JS value. */
export async function decryptJson(masterSecretB64, env) {
  return JSON.parse(DEC.decode(await decryptEnvelope(masterSecretB64, env)));
}

// ======================================================================================================
// V2: PUBLIC-KEY LOG SHARING, NO SHARED SECRET IN ANY ZIP (#308/6, doc:service-credentials, the maintainer 2026-11-20)
//
// v1 above bakes ONE master secret into every consumer zip, so anyone holding any zip can read every
// consumer's logs and no consumer can be told apart or revoked alone. v2 replaces it:
// - READERS (the dev instances that look at consumers' logs) each hold an ECDH P-256 keypair. The private
//   key never leaves the reader. A zip carries only the readers' PUBLIC keys, which are not secrets.
// - A CONSUMER generates its own ECDSA P-256 signing keypair on first use and keeps it in its own DB.
//   Readers attribute and revoke consumers by its public-key FINGERPRINT (sha256 of the canonical JWK).
//   Nothing secret ever moves.
// - Per bundle: a fresh random AES-256-GCM content key encrypts the payload. It is wrapped once per reader
//   under KEK = HKDF(ECDH(ephemeral, reader), info = "yad2-log-v2|" + readerId). The consumer signs the
//   whole envelope (everything but the signature) with its ECDSA key. A reader verifies the signature
//   BEFORE it decrypts, and rejects on any failure.
// ======================================================================================================

const V2_SALT = 'yad2-log-v2';
const EC = { name: 'ECDH', namedCurve: 'P-256' };
const SIG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIG_ALG = { name: 'ECDSA', hash: 'SHA-256' };

const pubOnly = (jwk) => ({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });   // canonical, member order fixed

/** sha256 hex of a public JWK's canonical form: the consumer/reader identity used in registers. */
export async function keyFingerprint(jwk) {
  const d = await crypto.subtle.digest('SHA-256', ENC.encode(JSON.stringify(pubOnly(jwk))));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A reader's ECDH keypair: { publicJwk, privateJwk }. */
export async function generateReaderKeyPair() {
  const kp = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  return { publicJwk: pubOnly(await crypto.subtle.exportKey('jwk', kp.publicKey)), privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
}

/** A consumer's ECDSA signing keypair: { publicJwk, privateJwk }. */
export async function generateSigningKeyPair() {
  const kp = await crypto.subtle.generateKey(SIG, true, ['sign', 'verify']);
  return { publicJwk: pubOnly(await crypto.subtle.exportKey('jwk', kp.publicKey)), privateJwk: await crypto.subtle.exportKey('jwk', kp.privateKey) };
}

async function kek(sharedBits, readerId) {
  const base = await crypto.subtle.importKey('raw', sharedBits, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: ENC.encode(V2_SALT), info: ENC.encode('yad2-log-v2|' + readerId) },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// The bytes the signature covers: every field except `sig`, in a fixed order.
function signedBytes(env) {
  return ENC.encode(JSON.stringify([env.v, env.alg, env.scope, env.epk, env.recipients, env.iv, env.ct, env.signer]));
}

/**
 * Encrypt bytes for a set of readers and sign them as this consumer.
 * @param {{id:string, publicJwk:object}[]} readers
 * @param {{publicJwk:object, privateJwk:object}} signer   the consumer's own signing keypair
 */
export async function encryptForReaders(readers, scope, bytes, signer) {
  if (!Array.isArray(readers) || !readers.length) throw new Error('no log readers configured');
  if (!signer?.privateJwk || !signer?.publicJwk) throw new Error('no consumer signing key');
  const cekRaw = crypto.getRandomValues(new Uint8Array(32));
  const cek = await crypto.subtle.importKey('raw', cekRaw, 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cek, data);
  const eph = await crypto.subtle.generateKey(EC, true, ['deriveBits']);
  const recipients = [];
  for (const r of readers) {
    const rpub = await crypto.subtle.importKey('jwk', pubOnly(r.publicJwk), EC, false, []);
    const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: rpub }, eph.privateKey, 256);
    const wiv = crypto.getRandomValues(new Uint8Array(12));
    const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: wiv }, await kek(shared, String(r.id)), cekRaw);
    recipients.push({ rid: String(r.id), iv: b64encode(wiv), wk: b64encode(wrapped) });
  }
  const env = {
    v: 2, alg: 'ECDH-ES+A256GCM/A256GCM/ES256', scope: String(scope),
    epk: pubOnly(await crypto.subtle.exportKey('jwk', eph.publicKey)),
    recipients, iv: b64encode(iv), ct: b64encode(ct), signer: pubOnly(signer.publicJwk),
  };
  const skey = await crypto.subtle.importKey('jwk', signer.privateJwk, SIG, false, ['sign']);
  env.sig = b64encode(await crypto.subtle.sign(SIG_ALG, skey, signedBytes(env)));
  return env;
}

/**
 * Verify, then decrypt, a v2 envelope as one reader. Throws on a bad signature, a missing recipient entry,
 * or a wrong key: never returns unverified data.
 * @returns {{bytes:Uint8Array, signerFp:string, signer:object}}
 */
export async function decryptAsReader(readerId, readerPrivateJwk, env) {
  if (!env || env.v !== 2 || env.alg !== 'ECDH-ES+A256GCM/A256GCM/ES256') throw new Error(`unsupported log envelope (v=${env?.v} alg=${env?.alg})`);
  const vkey = await crypto.subtle.importKey('jwk', pubOnly(env.signer), SIG, false, ['verify']);
  if (!(await crypto.subtle.verify(SIG_ALG, vkey, b64decode(env.sig), signedBytes(env)))) throw new Error('log envelope signature invalid');
  const rec = (env.recipients || []).find((x) => x.rid === String(readerId));
  if (!rec) throw new Error(`log envelope not addressed to reader ${readerId}`);
  const priv = await crypto.subtle.importKey('jwk', readerPrivateJwk, EC, false, ['deriveBits']);
  const epk = await crypto.subtle.importKey('jwk', pubOnly(env.epk), EC, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: epk }, priv, 256);
  const cekRaw = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(rec.iv) }, await kek(shared, String(readerId)), b64decode(rec.wk));
  const cek = await crypto.subtle.importKey('raw', cekRaw, 'AES-GCM', false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(env.iv) }, cek, b64decode(env.ct));
  return { bytes: new Uint8Array(plain), signerFp: await keyFingerprint(env.signer), signer: pubOnly(env.signer) };
}

export async function encryptJsonForReaders(readers, scope, value, signer) {
  return encryptForReaders(readers, scope, ENC.encode(JSON.stringify(value)), signer);
}
export async function decryptJsonAsReader(readerId, readerPrivateJwk, env) {
  const r = await decryptAsReader(readerId, readerPrivateJwk, env);
  return { value: JSON.parse(DEC.decode(r.bytes)), signerFp: r.signerFp, signer: r.signer };
}
