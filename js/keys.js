// Public/private key pairs: encrypting and signing for contacts.
//
// Three key types, chosen by the user when creating a key:
//   classical     X25519                          + Ed25519 signatures (WebCrypto)
//   hybrid        X25519 and ML-KEM-768 (X-Wing)  + Ed25519 signatures
//   post-quantum  ML-KEM-768                      + ML-DSA-65 signatures
//
// Encrypted message: header | AES-256-GCM body
//   header: magic (4) | version (1) | iv (12) | u16 recipients, then for each:
//           key type (1) | KEM ciphertext | iv (12) | wrapped content key (48)
//           It does not say who the recipients are, only their key types.
//   body:   u16 signature length | signature |
//           u16 length | sender's public key | u16 length | meta JSON | content
//   The sender signs the header together with the content, so a recipient
//   cannot re-encrypt a signed message for someone else as if the sender did.

import { b64ToBytes, bytesToB64, randomBytes } from './crypto.js';

const te = new TextEncoder();
const td = new TextDecoder();
const VERSION = 1;
const MAGIC = te.encode('OVM1');
const HEAD_FIXED = 19;
const WRAPPED = 48; // 32-byte content key + GCM tag
const X25519_PKCS8 = Uint8Array.from([0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x6e, 4, 0x22, 4, 0x20]);
const ED25519_PKCS8 = Uint8Array.from([0x30, 0x2e, 2, 1, 0, 0x30, 5, 6, 3, 0x2b, 0x65, 0x70, 4, 0x22, 4, 0x20]);

export const TYPES = {
  classical: { code: 1, kem: 32, sign: 32, kemSeed: 32, ct: 32 },
  hybrid: { code: 2, kem: 1216, sign: 32, kemSeed: 32, ct: 1120 },
  pq: { code: 3, kem: 1184, sign: 1952, kemSeed: 64, ct: 1088 },
};
const TYPE_BY_CODE = Object.fromEntries(Object.entries(TYPES).map(([name, x]) => [x.code, name]));
const NAME_MAX_BYTES = 60;

export class KeyError extends Error {
  constructor(code) { super(code); this.code = code; }
}

let pqPromise = null;
const pq = () => (pqPromise ??= import('../vendor/noble-pq.js'));

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const u32 = n => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const u16 = n => Uint8Array.of(n >> 8, n & 255);
const readU32 = (b, o) => new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(o);
const readU16 = (b, o) => b[o] * 256 + b[o + 1];
const sha256 = async b => new Uint8Array(await crypto.subtle.digest('SHA-256', b));
const b64url = b => bytesToB64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function cleanName(name) {
  let s = String(name ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  while (te.encode(s).length > NAME_MAX_BYTES) s = [...s].slice(0, -1).join('');
  return s;
}

// ---------- algorithms ----------

async function webcryptoPair(name, usages) {
  let pair;
  try {
    pair = await crypto.subtle.generateKey({ name }, true, usages);
  } catch {
    throw new KeyError('unsupported');
  }
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey));
  return { seed: pkcs8.slice(-32), pub: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

async function importPrivate(name, prefix, seed, usages) {
  try {
    return await crypto.subtle.importKey('pkcs8', concat(prefix, seed), { name }, false, usages);
  } catch {
    throw new KeyError('unsupported');
  }
}

async function hkdf(secret, salt, info) {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode(info) }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** A fresh secret only the owner of this public key can recover from `ct`. */
async function encapsulate(type, pub) {
  if (type === 'classical') {
    const eph = await webcryptoPair('X25519', ['deriveBits']);
    const priv = await importPrivate('X25519', X25519_PKCS8, eph.seed, ['deriveBits']);
    const theirs = await crypto.subtle.importKey('raw', pub, { name: 'X25519' }, false, []);
    const ss = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: theirs }, priv, 256));
    return { ct: eph.pub, ss };
  }
  const lib = await pq();
  const { cipherText, sharedSecret } = (type === 'hybrid' ? lib.ml_kem768_x25519 : lib.ml_kem768).encapsulate(pub);
  return { ct: cipherText, ss: sharedSecret };
}

async function decapsulate(type, seed, ct) {
  if (type === 'classical') {
    const priv = await importPrivate('X25519', X25519_PKCS8, seed, ['deriveBits']);
    const eph = await crypto.subtle.importKey('raw', ct, { name: 'X25519' }, false, []);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: eph }, priv, 256));
  }
  const lib = await pq();
  if (type === 'hybrid') return lib.ml_kem768_x25519.decapsulate(ct, seed);
  return lib.ml_kem768.decapsulate(ct, lib.ml_kem768.keygen(seed).secretKey);
}

/** The key that wraps a content key; bound to this recipient and ciphertext. */
const wrapKey = async (type, ss, ct, pub) => hkdf(ss, await sha256(concat(ct, pub)), `otp-vault/msg/v1/wrap/${type}`);

async function signBytes(identity, data) {
  const seed = b64ToBytes(identity.secret.sign);
  if (identity.type === 'pq') {
    const { ml_dsa65 } = await pq();
    return ml_dsa65.sign(data, ml_dsa65.keygen(seed).secretKey);
  }
  const key = await importPrivate('Ed25519', ED25519_PKCS8, seed, ['sign']);
  return new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, key, data));
}

async function verifyBytes(type, signPub, sig, data) {
  if (type === 'pq') {
    const { ml_dsa65 } = await pq();
    try { return ml_dsa65.verify(sig, data, signPub); } catch { return false; }
  }
  let key;
  try {
    key = await crypto.subtle.importKey('raw', signPub, { name: 'Ed25519' }, false, ['verify']);
  } catch (e) {
    throw new KeyError(e?.name === 'NotSupportedError' ? 'unsupported' : 'bad-key');
  }
  return crypto.subtle.verify({ name: 'Ed25519' }, key, sig, data);
}

// ---------- identities and contacts ----------
// Both carry `type`, `name` and `pub` {kem, sign} (base64); an identity also
// has `secret` {kem, sign}, the seeds of its private keys.

export async function createIdentity(name, type = 'hybrid') {
  if (!TYPES[type]) throw new KeyError('bad-key');
  let kem;
  let sign;
  if (type === 'classical') {
    kem = await webcryptoPair('X25519', ['deriveBits']);
  } else {
    const lib = await pq();
    const seed = randomBytes(TYPES[type].kemSeed);
    kem = { seed, pub: (type === 'hybrid' ? lib.ml_kem768_x25519 : lib.ml_kem768).keygen(seed).publicKey };
  }
  if (type === 'pq') {
    const { ml_dsa65 } = await pq();
    const seed = randomBytes(32);
    sign = { seed, pub: ml_dsa65.keygen(seed).publicKey };
  } else {
    sign = await webcryptoPair('Ed25519', ['sign', 'verify']);
  }
  const pub = { kem: bytesToB64(kem.pub), sign: bytesToB64(sign.pub) };
  return {
    id: crypto.randomUUID(),
    name: cleanName(name) || 'Key',
    type,
    pub,
    secret: { kem: bytesToB64(kem.seed), sign: bytesToB64(sign.seed) },
    fingerprint: await fingerprint({ type, pub }),
    createdAt: Date.now(),
  };
}

/** 128 bits of SHA-256 over the whole public key, for people to compare. */
export async function fingerprint({ type, pub }) {
  const hash = await sha256(concat(Uint8Array.of(VERSION, TYPES[type].code), b64ToBytes(pub.sign), b64ToBytes(pub.kem)));
  return [...hash.subarray(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase().match(/.{4}/g).join(' ');
}

// Public key bytes: version | type | sign | kem | name (UTF-8) | checksum (4 bytes)
export async function encodePublic({ type, pub, name }) {
  const body = concat(Uint8Array.of(VERSION, TYPES[type].code), b64ToBytes(pub.sign), b64ToBytes(pub.kem), te.encode(cleanName(name)));
  return concat(body, (await sha256(body)).subarray(0, 4));
}

export async function decodePublic(bytes) {
  if (bytes.length < 6) throw new KeyError('bad-key');
  const body = bytes.subarray(0, -4);
  const sum = (await sha256(body)).subarray(0, 4);
  if (!sum.every((b, i) => b === bytes[body.length + i])) throw new KeyError('bad-key');
  if (body[0] !== VERSION) throw new KeyError('version');
  const type = TYPE_BY_CODE[body[1]];
  const spec = TYPES[type];
  if (!spec || body.length < 2 + spec.sign + spec.kem) throw new KeyError('bad-key');
  const pub = {
    sign: bytesToB64(body.subarray(2, 2 + spec.sign)),
    kem: bytesToB64(body.subarray(2 + spec.sign, 2 + spec.sign + spec.kem)),
  };
  return { type, name: cleanName(td.decode(body.subarray(2 + spec.sign + spec.kem))) || '?', pub, fingerprint: await fingerprint({ type, pub }) };
}

const KEY_PREFIX = 'otpvault-key:';
export async function publicKeyText(key) {
  return KEY_PREFIX + b64url(await encodePublic(key));
}

/** Finds a public key in pasted text or a file. Returns null when there is none. */
export async function parsePublicKeyText(text) {
  const m = /otpvault-key:([A-Za-z0-9_-]+(?:[ \t]*\r?\n[A-Za-z0-9_-]+)*)/.exec(String(text));
  if (!m) return null;
  // Mail programs may wrap the key, and other text may follow it: the checksum
  // tells how many lines belong to it.
  const parts = m[1].split(/\s+/);
  let error = new KeyError('bad-key');
  for (let n = 1; n <= parts.length; n++) {
    try {
      return await decodePublic(b64ToBytes(parts.slice(0, n).join('')));
    } catch (e) {
      if (e instanceof KeyError) error = e;
    }
  }
  throw error;
}

// ---------- QR codes ----------
// The larger keys do not fit in one easy-to-scan code: they are cut into parts
// shown one after the other. Base45 keeps the codes smaller than base64 would.
//   OVK:<key check>:<part>/<parts>:<base45>.

const B45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
const QR_PART_BYTES = 420;

export function base45(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 2) {
    let n = i + 1 < bytes.length ? bytes[i] * 256 + bytes[i + 1] : bytes[i];
    for (let k = i + 1 < bytes.length ? 3 : 2; k; k--) { s += B45[n % 45]; n = Math.floor(n / 45); }
  }
  return s;
}

export function fromBase45(s) {
  if (s.length % 3 === 1) throw new KeyError('bad-key');
  const out = [];
  for (let i = 0; i < s.length; i += 3) {
    const d = [...s.slice(i, i + 3)].map(c => B45.indexOf(c));
    if (d.includes(-1)) throw new KeyError('bad-key');
    const n = d[0] + d[1] * 45 + (d[2] ?? 0) * 2025;
    if (n > (d.length === 3 ? 0xffff : 0xff)) throw new KeyError('bad-key');
    if (d.length === 3) out.push(n >> 8);
    out.push(n & 255);
  }
  return Uint8Array.from(out);
}

export async function publicKeyQrParts(key) {
  const bytes = await encodePublic(key);
  const check = [...bytes.subarray(-4)].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  const total = Math.ceil(bytes.length / QR_PART_BYTES);
  return Array.from({ length: total }, (_, i) =>
    `OVK:${check}:${i + 1}/${total}:${base45(bytes.subarray(i * QR_PART_BYTES, (i + 1) * QR_PART_BYTES))}.`);
}

/** Collects scanned parts, in any order, until the key is complete. */
export class QrCollector {
  constructor() { this.check = null; this.total = 0; this.parts = new Map(); }

  /** Returns false when the text is not a part of a public key. */
  add(text) {
    const m = /^OVK:([0-9A-F]{8}):(\d{1,2})\/(\d{1,2}):(.*)\.$/s.exec(text);
    if (!m) return false;
    const [, check, i, total, data] = m;
    if (!Number(i) || Number(i) > Number(total)) return false;
    if (check !== this.check || Number(total) !== this.total) {
      this.check = check; // another key: start over
      this.total = Number(total);
      this.parts.clear();
    }
    this.parts.set(Number(i), fromBase45(data));
    return true;
  }

  get complete() { return this.total > 0 && this.parts.size === this.total; }

  result() {
    return decodePublic(concat(...Array.from({ length: this.total }, (_, i) => this.parts.get(i + 1))));
  }
}

// ---------- encrypt / decrypt ----------

/**
 * Encrypts `content` (bytes) for every key in `recipients`, signed by `sender`.
 * meta: {kind: 'text'|'file', name?, mime?}
 */
export async function encryptMessage({ sender, recipients, content, meta }) {
  if (!recipients.length) throw new KeyError('no-recipient');
  const contentKey = randomBytes(32);
  const iv = randomBytes(12);
  const head = [MAGIC, Uint8Array.of(VERSION), iv, u16(recipients.length)];
  for (const r of recipients) {
    const pub = b64ToBytes(r.pub.kem);
    const { ct, ss } = await encapsulate(r.type, pub);
    const wrapIv = randomBytes(12);
    const key = await wrapKey(r.type, ss, ct, pub);
    const wrapped = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: wrapIv }, key, contentKey);
    head.push(Uint8Array.of(TYPES[r.type].code), ct, wrapIv, new Uint8Array(wrapped));
  }
  const header = concat(...head);
  const from = await encodePublic(sender);
  const metaBytes = te.encode(JSON.stringify({ ...meta, at: Date.now() }));
  const signed = concat(u16(from.length), from, u16(metaBytes.length), metaBytes, content);
  const sig = await signBytes(sender, await signatureInput('encrypted', header, signed));
  const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt']);
  const body = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header }, key, concat(u16(sig.length), sig, signed));
  return concat(header, new Uint8Array(body));
}

async function signatureInput(purpose, a, b) {
  return concat(te.encode(`otp-vault/sign/v1/${purpose}\0`), await sha256(a), await sha256(b));
}

export const isEncrypted = bytes => bytes.length > HEAD_FIXED && MAGIC.every((b, i) => bytes[i] === b);

/**
 * Tries every identity. Throws 'not-for-me' when none can open the message and
 * 'corrupt' when it was altered or its signature is wrong.
 * Returns {content, meta, sender}; sender is a public key, proven by signature.
 */
export async function decryptMessage(bytes, identities) {
  if (!isEncrypted(bytes)) throw new KeyError('not-message');
  if (bytes[4] !== VERSION) throw new KeyError('version');
  const iv = bytes.subarray(5, 17);
  const count = readU16(bytes, 17);
  const to = [];
  let o = HEAD_FIXED;
  for (let i = 0; i < count; i++) {
    const type = TYPE_BY_CODE[bytes[o++]];
    const ctLength = TYPES[type]?.ct;
    if (!type || o + ctLength + 12 + WRAPPED > bytes.length) throw new KeyError('corrupt');
    to.push({ type, ct: bytes.subarray(o, o += ctLength), iv: bytes.subarray(o, o += 12), wrapped: bytes.subarray(o, o += WRAPPED) });
  }
  const head = bytes.subarray(0, o);

  let contentKey = null;
  search: for (const { type, ct, iv: wrapIv, wrapped } of to) {
    for (const id of identities) {
      if (id.type !== type) continue;
      try {
        const ss = await decapsulate(type, b64ToBytes(id.secret.kem), ct);
        const key = await wrapKey(type, ss, ct, b64ToBytes(id.pub.kem));
        contentKey = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: wrapIv }, key, wrapped);
        break search;
      } catch (e) {
        if (e instanceof KeyError) throw e; // wrong key otherwise: try the next one
      }
    }
  }
  if (!contentKey) throw new KeyError('not-for-me');

  let plain;
  let sender;
  let meta;
  let signed;
  let sig;
  let content;
  try {
    const key = await crypto.subtle.importKey('raw', contentKey, 'AES-GCM', false, ['decrypt']);
    plain = new Uint8Array(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: head }, key, bytes.subarray(head.length)));
    const sigLength = readU16(plain, 0);
    sig = plain.subarray(2, 2 + sigLength);
    signed = plain.subarray(2 + sigLength);
    const fromEnd = 2 + readU16(signed, 0);
    sender = await decodePublic(signed.subarray(2, fromEnd));
    const metaEnd = fromEnd + 2 + readU16(signed, fromEnd);
    meta = JSON.parse(td.decode(signed.subarray(fromEnd + 2, metaEnd)));
    content = signed.subarray(metaEnd);
  } catch {
    throw new KeyError('corrupt');
  }
  if (!(await verifyBytes(sender.type, b64ToBytes(sender.pub.sign), sig, await signatureInput('encrypted', head, signed)))) throw new KeyError('corrupt');
  return { content, meta: { kind: meta.kind === 'file' ? 'file' : 'text', name: String(meta.name || ''), mime: String(meta.mime || ''), at: Number(meta.at) || 0 }, sender };
}

// ---------- sign / verify (readable content) ----------

/** Mail and chat apps change line ends and trailing spaces: ignore them. */
const canonicalText = text => te.encode(text.normalize('NFC').replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim());

const BEGIN_SIGNED = '-----BEGIN OTP VAULT SIGNED MESSAGE-----';
const BEGIN_SIG = '-----BEGIN OTP VAULT SIGNATURE-----';
const END_SIG = '-----END OTP VAULT SIGNATURE-----';
const BEGIN_MSG = '-----BEGIN OTP VAULT MESSAGE-----';
const END_MSG = '-----END OTP VAULT MESSAGE-----';
const lines = s => s.match(/.{1,64}/g).join('\n');

async function makeSignature(identity, kind, content, name) {
  // The signer is named by fingerprint; the reader needs their public key.
  const meta = te.encode(JSON.stringify({ v: VERSION, kind, at: Date.now(), by: identity.fingerprint, ...(name ? { name } : {}) }));
  const sig = await signBytes(identity, await signatureInput('content', meta, content));
  return `${BEGIN_SIG}\n${lines(bytesToB64(concat(u32(meta.length), meta, sig)))}\n${END_SIG}`;
}

export async function signText(identity, text) {
  return `${BEGIN_SIGNED}\n${text.replace(/\r\n?/g, '\n').trim()}\n${await makeSignature(identity, 'text', canonicalText(text))}`;
}

export const signFile = (identity, bytes, name) => makeSignature(identity, 'file', bytes, name);

/** Splits pasted text or a .sig file. Returns null when there is no signature. */
export function parseSigned(text) {
  const start = text.lastIndexOf(BEGIN_SIG);
  const end = text.indexOf(END_SIG, start);
  if (start < 0 || end < 0) return null;
  let meta;
  let metaBytes;
  let sig;
  try {
    const raw = b64ToBytes(text.slice(start + BEGIN_SIG.length, end));
    const n = readU32(raw, 0);
    metaBytes = raw.subarray(4, 4 + n);
    sig = raw.subarray(4 + n);
    meta = JSON.parse(td.decode(metaBytes));
  } catch {
    throw new KeyError('corrupt');
  }
  if (meta.v !== VERSION) throw new KeyError('version');
  const open = text.indexOf(BEGIN_SIGNED);
  const body = open >= 0 && open < start ? text.slice(open + BEGIN_SIGNED.length, start).trim() : null;
  return { kind: meta.kind === 'file' ? 'file' : 'text', at: Number(meta.at) || 0, by: String(meta.by || ''), name: String(meta.name || ''), text: body, metaBytes, sig };
}

/** content: bytes of the original file; for text, the text found by parseSigned is used. */
export async function verifySigned(parsed, signer, content = null) {
  const bytes = parsed.kind === 'text' ? canonicalText(parsed.text ?? '') : content;
  return verifyBytes(signer.type, b64ToBytes(signer.pub.sign), parsed.sig, await signatureInput('content', parsed.metaBytes, bytes));
}

// ---------- text form of encrypted messages ----------

export const armor = bytes => `${BEGIN_MSG}\n${lines(bytesToB64(bytes))}\n${END_MSG}`;

export function dearmor(text) {
  const start = text.indexOf(BEGIN_MSG);
  if (start < 0) return null;
  const end = text.indexOf(END_MSG, start);
  if (end < 0) throw new KeyError('corrupt');
  try { return b64ToBytes(text.slice(start + BEGIN_MSG.length, end)); } catch { throw new KeyError('corrupt'); }
}
