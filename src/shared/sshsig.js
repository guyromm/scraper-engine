// SSH COMMIT SIGNATURES (#185 plan 13.3 / 13.6, 2026-11-13). Verifies git's SSH signatures (gpg.format=ssh, ed25519
// only, the maintainer's decision b1) with WebCrypto Ed25519 — no new dependency. A signature says WHO made a commit, never whether
// the code is safe: the consent card shows it as a badge, and (decision e2) a signature by a key in the shipped
// allowed-signers list lets the update apply by itself.
// Format references: git signs the commit object with its 'gpgsig' header removed; the signature is OpenSSH's SSHSIG
// (PROTOCOL.sshsig): "SSHSIG" | u32 version | string publickey | string namespace | string reserved | string hashalg |
// string signature, and the signed blob is "SSHSIG" | string namespace | string reserved | string hashalg | string H(msg).

const enc = new TextEncoder(), dec = new TextDecoder();

function b64(s) { const bin = atob(s.replace(/\s+/g, '')); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
function u32(n) { return new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]); }
function cat(...a) { const n = a.reduce((x, y) => x + y.length, 0); const o = new Uint8Array(n); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; }
function sshString(b) { return cat(u32(b.length), b); }
function reader(buf) {
  let p = 0;
  const need = (n) => { if (p + n > buf.length) throw new Error('truncated'); };
  return {
    bytes(n) { need(n); const r = buf.subarray(p, p + n); p += n; return r; },
    u32() { need(4); const v = ((buf[p] << 24) >>> 0) + (buf[p + 1] << 16) + (buf[p + 2] << 8) + buf[p + 3]; p += 4; return v; },
    string() { const n = this.u32(); return this.bytes(n); },
  };
}

/** Split a raw commit (text) into the payload git signed and the armored signature (null when unsigned). */
export function splitSignedCommit(text) {
  const head = text.indexOf('\n\n');
  const headers = head >= 0 ? text.slice(0, head) : text;
  const lines = headers.split('\n');
  const out = []; let sig = null;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('gpgsig ')) {
      const parts = [lines[i].slice(7)];
      while (i + 1 < lines.length && lines[i + 1].startsWith(' ')) parts.push(lines[++i].slice(1));
      sig = parts.join('\n');
      continue;
    }
    out.push(lines[i]);
  }
  return { payload: out.join('\n') + (head >= 0 ? text.slice(head) : ''), signature: sig };
}

/** Parse an allowed-signers file: [{ principal, keyType, keyB64 }] (ed25519 only; comments and other types skipped). */
export function parseAllowedSigners(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(\S+)\s+(?:\S+=(?:"[^"]*"|\S+)\s+)*(ssh-ed25519)\s+([A-Za-z0-9+/=]+)/);
    if (m) out.push({ principal: m[1], keyType: m[2], keyB64: m[3] });
  }
  return out;
}

async function sha256b64(bytes) { const h = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)); let s = ''; for (const b of h) s += String.fromCharCode(b); return btoa(s).replace(/=+$/, ''); }

/**
 * Verify a commit's SSH signature. Returns { status, signer, fingerprint }:
 *  'unsigned'   — no gpgsig header (or a non-SSH signature: GPG is not accepted, decision b1)
 *  'bad'        — malformed, wrong namespace/algorithm, or the signature does not verify
 *  'unknown-key'— valid signature by a key not in allowedSigners
 *  'trusted'    — valid signature by a key in allowedSigners (signer = its principal)
 */
export async function verifyCommitSignature(commitText, allowedSigners = []) {
  const { payload, signature } = splitSignedCommit(commitText);
  if (!signature) return { status: 'unsigned' };
  if (!signature.includes('BEGIN SSH SIGNATURE')) return { status: 'unsigned', note: 'non-SSH signature (not accepted)' };
  try {
    const body = signature.replace(/-----(BEGIN|END) SSH SIGNATURE-----/g, '');
    const r = reader(b64(body));
    if (dec.decode(r.bytes(6)) !== 'SSHSIG') return { status: 'bad', note: 'magic' };
    if (r.u32() !== 1) return { status: 'bad', note: 'version' };
    const pubBlob = r.string();
    const namespace = r.string(), reserved = r.string(), hashAlg = r.string(), sigBlob = r.string();
    if (dec.decode(namespace) !== 'git') return { status: 'bad', note: 'namespace' };
    const ha = dec.decode(hashAlg);
    if (ha !== 'sha512' && ha !== 'sha256') return { status: 'bad', note: 'hash' };
    const pr = reader(pubBlob);
    if (dec.decode(pr.string()) !== 'ssh-ed25519') return { status: 'bad', note: 'key type (ed25519 only)' };
    const pk = pr.string();
    const sr = reader(sigBlob);
    if (dec.decode(sr.string()) !== 'ssh-ed25519') return { status: 'bad', note: 'sig type' };
    const sig = sr.string();
    const digest = new Uint8Array(await crypto.subtle.digest(ha === 'sha512' ? 'SHA-512' : 'SHA-256', enc.encode(payload)));
    const signed = cat(enc.encode('SSHSIG'), sshString(namespace), sshString(reserved), sshString(hashAlg), sshString(digest));
    const key = await crypto.subtle.importKey('raw', pk, { name: 'Ed25519' }, false, ['verify']);
    const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, sig, signed);
    const fingerprint = 'SHA256:' + await sha256b64(pubBlob);
    if (!ok) return { status: 'bad', note: 'signature does not verify', fingerprint };
    let pubB64 = ''; for (const b of pubBlob) pubB64 += String.fromCharCode(b); pubB64 = btoa(pubB64);
    const hit = allowedSigners.find((a) => a.keyB64 === pubB64);
    return hit ? { status: 'trusted', signer: hit.principal, fingerprint } : { status: 'unknown-key', fingerprint };
  } catch (e) {
    return { status: 'bad', note: e.message };
  }
}
