// ClipIt protocol: pairing links, key derivation and message encryption.
// Pure functions, no DOM, so they can be unit-tested in Node.
//
// Pairing (one QR code):
//   receiver shows  <app url>#clipit=1.<uuid>.<32-byte secret, base64url>
//   Everything below is derived from (uuid, secret); only a device that saw the
//   QR code knows them. The relay (MQTT broker) only ever sees random topic
//   names and AES-GCM ciphertext.
//
// Handshake (through the relay, encrypted and authenticated with the QR secret):
//   sender   -> offer : WebRTC offer SDP + ephemeral ECDH P-256 public key
//   receiver -> answer: WebRTC answer SDP + ephemeral ECDH P-256 public key
//   Because the SDPs (which carry the DTLS certificate fingerprints) are
//   authenticated with the QR secret, the relay cannot insert itself into the
//   WebRTC connection.
//
// Data channel (peer to peer, DTLS) carries a second layer of encryption:
//   session keys = HKDF(ECDH shared secret, salt = QR secret, info = transcript)
//   one AES-256-GCM key per direction, nonce = message counter (no reuse,
//   replays and reordering are rejected). ECDH keys are thrown away after the
//   session: forward secrecy.

const te = new TextEncoder();
const td = new TextDecoder();

export const VERSION = 1;
export const SECRET_BYTES = 32;
export const CHUNK_SIZE = 16 * 1024;

export class ClipError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

// ---------- encoding ----------

export function b64url(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromB64url(str) {
  let s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

// ---------- pairing links ----------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function newPairing() {
  return { id: crypto.randomUUID(), secret: crypto.getRandomValues(new Uint8Array(SECRET_BYTES)) };
}

export function buildLink(baseUrl, { id, secret }) {
  const base = String(baseUrl).split('#')[0];
  return `${base}#clipit=${VERSION}.${id}.${b64url(secret)}`;
}

/** Accepts a full link, a bare "#clipit=…" fragment or "clipit=…". Returns null if not a ClipIt link. */
export function parseLink(text) {
  const m = /(?:^|#)clipit=(\d+)\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})\s*$/i.exec(String(text || '').trim());
  if (!m) return null;
  if (Number(m[1]) !== VERSION) throw new ClipError('version');
  if (!UUID_RE.test(m[2])) return null;
  const secret = fromB64url(m[3]);
  if (secret.length !== SECRET_BYTES) return null;
  return { id: m[2].toLowerCase(), secret };
}

// ---------- key derivation ----------

async function hkdfBits(ikm, salt, info, bits) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode(info) }, key, bits));
}

const aesKey = (raw, usages = ['encrypt', 'decrypt']) => crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, usages);

/** Topics and keys for the relay handshake, derived from the QR code. */
/**
 * The one-time code for the next connection attempt, derived from the previous
 * one. Both devices compute it on their own after a failed attempt, so a new
 * code is used every time without scanning again. Each code is accepted once.
 */
export async function nextPairing({ id, secret }) {
  const bits = await hkdfBits(secret, te.encode(`clipit/v${VERSION}/${id}`), 'clipit retry', 8 * (16 + SECRET_BYTES));
  const u = bits.slice(0, 16);
  u[6] = (u[6] & 0x0f) | 0x40; // UUID version 4 layout
  u[8] = (u[8] & 0x3f) | 0x80;
  const hex = [...u].map(b => b.toString(16).padStart(2, '0')).join('');
  return {
    id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    secret: bits.slice(16),
  };
}

export async function deriveRendezvous({ id, secret }) {
  const salt = te.encode(`clipit/v${VERSION}/${id}`);
  const material = await hkdfBits(secret, salt, 'clipit rendezvous', 8 * 96);
  return {
    offerTopic: `clipit/v${VERSION}/${b64url(material.subarray(0, 16))}`,
    answerTopic: `clipit/v${VERSION}/${b64url(material.subarray(16, 32))}`,
    offerKey: await aesKey(material.subarray(32, 64)),
    answerKey: await aesKey(material.subarray(64, 96)),
    aad: salt,
  };
}

/** Encrypts a JSON message for the relay. */
export async function seal(key, value, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, te.encode(JSON.stringify(value))));
  return te.encode(JSON.stringify({ v: VERSION, iv: b64url(iv), ct: b64url(ct) }));
}

/** Decrypts a relay message; returns null for anything forged, corrupted or foreign. */
export async function unseal(key, bytes, aad) {
  try {
    const box = JSON.parse(td.decode(bytes));
    if (box.v !== VERSION) return null;
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(box.iv), additionalData: aad }, key, fromB64url(box.ct));
    return JSON.parse(td.decode(pt));
  } catch {
    return null;
  }
}

export async function generateEcdh() {
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, pub };
}

/**
 * Session keys for the data channel. Both sides call this with the same
 * offer/answer public keys and get matching keys; `role` picks the direction.
 */
export async function deriveSession({ privateKey, offerPub, answerPub, secret, id, role }) {
  const peerPub = role === 'sender' ? answerPub : offerPub;
  const peerKey = await crypto.subtle.importKey('raw', peerPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: peerKey }, privateKey, 256));
  const transcript = new Uint8Array(await crypto.subtle.digest('SHA-256', concat(te.encode(`clipit/v${VERSION}/${id}`), offerPub, answerPub)));
  const material = await hkdfBits(shared, secret, `clipit session ${b64url(transcript)}`, 8 * 68);
  const toReceiver = material.subarray(0, 32);
  const toSender = material.subarray(32, 64);
  const sasNum = new DataView(material.buffer, material.byteOffset + 64, 4).getUint32(0) % 1_000_000;
  return {
    sendKey: await aesKey(role === 'sender' ? toReceiver : toSender, ['encrypt']),
    recvKey: await aesKey(role === 'sender' ? toSender : toReceiver, ['decrypt']),
    safetyCode: String(sasNum).padStart(6, '0').replace(/(\d{3})(\d{3})/, '$1 $2'),
  };
}

// ---------- data channel frames ----------

/**
 * AES-GCM with a 96-bit counter nonce per direction. The data channel is
 * ordered and reliable, so the receiver expects exactly the next counter:
 * anything replayed, dropped or reordered is rejected.
 */
export class SecureCodec {
  constructor(sendKey, recvKey) {
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendCounter = 0;
    this.recvCounter = 0;
  }

  static nonce(counter) {
    const iv = new Uint8Array(12);
    const view = new DataView(iv.buffer);
    view.setUint32(4, Math.floor(counter / 2 ** 32));
    view.setUint32(8, counter >>> 0);
    return iv;
  }

  async encrypt(plain) {
    const n = this.sendCounter++;
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: SecureCodec.nonce(n) }, this.sendKey, plain));
    const out = new Uint8Array(8 + ct.length);
    new DataView(out.buffer).setFloat64(0, n);
    out.set(ct, 8);
    return out;
  }

  async decrypt(frame) {
    const buf = frame instanceof Uint8Array ? frame : new Uint8Array(frame);
    if (buf.length < 8 + 16) throw new ClipError('bad-frame');
    const n = new DataView(buf.buffer, buf.byteOffset, 8).getFloat64(0);
    if (n !== this.recvCounter) throw new ClipError('replay', `expected ${this.recvCounter}, got ${n}`);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: SecureCodec.nonce(n) }, this.recvKey, buf.subarray(8));
    this.recvCounter++;
    return new Uint8Array(pt);
  }
}

const KIND_JSON = 0;
const KIND_CHUNK = 1;

export function encodeJson(obj) {
  return concat(new Uint8Array([KIND_JSON]), te.encode(JSON.stringify(obj)));
}

export function encodeChunk(fileId, data) {
  const head = new Uint8Array(5);
  head[0] = KIND_CHUNK;
  new DataView(head.buffer).setUint32(1, fileId);
  return concat(head, data instanceof Uint8Array ? data : new Uint8Array(data));
}

export function decodeFrame(plain) {
  if (plain[0] === KIND_JSON) return { kind: 'json', value: JSON.parse(td.decode(plain.subarray(1))) };
  if (plain[0] === KIND_CHUNK && plain.length >= 5) {
    return { kind: 'chunk', fileId: new DataView(plain.buffer, plain.byteOffset + 1, 4).getUint32(0), data: plain.subarray(5) };
  }
  throw new ClipError('bad-frame');
}
