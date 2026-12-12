// HOTP (RFC 4226) / TOTP (RFC 6238) and the formats used to move 2FA accounts
// around: otpauth:// links and Google Authenticator's otpauth-migration:// export.

import { b64ToBytes } from './crypto.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const HASH = { SHA1: 'SHA-1', SHA256: 'SHA-256', SHA512: 'SHA-512' };
export const ALGORITHMS = Object.keys(HASH);

export class OtpError extends Error {
  constructor(code, detail) { super(detail ? `${code}: ${detail}` : code); this.code = code; }
}

export function base32Decode(input) {
  const s = String(input ?? '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  if (!s) throw new OtpError('bad-secret');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new OtpError('bad-secret');
    value = ((value << 5) | i) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (!out.length) throw new OtpError('bad-secret');
  return new Uint8Array(out);
}

export function base32Encode(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const b of bytes) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function normalizeSecret(secret) {
  const s = String(secret ?? '').toUpperCase().replace(/[\s-]/g, '').replace(/=+$/, '');
  base32Decode(s); // validates
  return s;
}

const keyCache = new Map();
function hmacKey(secret, algorithm) {
  const id = `${algorithm}:${secret}`;
  let key = keyCache.get(id);
  if (!key) {
    key = crypto.subtle.importKey('raw', base32Decode(secret), { name: 'HMAC', hash: HASH[algorithm] }, false, ['sign']);
    keyCache.set(id, key);
  }
  return key;
}
/** Drops imported HMAC keys (called when the vault locks). */
export function clearKeyCache() { keyCache.clear(); }

export async function hotp(secret, counter, { digits = 6, algorithm = 'SHA1' } = {}) {
  if (!HASH[algorithm]) throw new OtpError('bad-algorithm');
  const msg = new Uint8Array(8);
  const view = new DataView(msg.buffer);
  view.setUint32(0, Math.floor(counter / 2 ** 32));
  view.setUint32(4, counter >>> 0);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret, algorithm), msg));
  const off = mac[mac.length - 1] & 0x0f;
  const bin = ((mac[off] & 0x7f) * 2 ** 24) + (mac[off + 1] << 16) + (mac[off + 2] << 8) + mac[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

export function totpCounter(account, nowMs = Date.now()) {
  return Math.floor(nowMs / 1000 / account.period);
}

export function totpRemaining(account, nowMs = Date.now()) {
  return account.period - (Math.floor(nowMs / 1000) % account.period);
}

export function totp(account, nowMs = Date.now()) {
  return hotp(account.secret, totpCounter(account, nowMs), account);
}

function int(v, fallback) {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isInteger(n) ? n : NaN;
}

/** Validates and normalizes an account; throws OtpError on bad input. */
export function makeAccount({ type = 'totp', issuer = '', name = '', secret, algorithm, digits, period, counter } = {}) {
  const t = String(type || 'totp').toLowerCase();
  if (t !== 'totp' && t !== 'hotp') throw new OtpError('bad-type', t);
  const algo = String(algorithm || 'SHA1').toUpperCase().replace(/[-_]/g, '');
  if (!HASH[algo]) throw new OtpError('bad-algorithm', algo);
  const d = int(digits, 6);
  if (!(d >= 4 && d <= 10)) throw new OtpError('bad-digits');
  const p = int(period, 30);
  if (!(p >= 1 && p <= 3600)) throw new OtpError('bad-period');
  const ctr = int(counter, 0);
  if (!(ctr >= 0)) throw new OtpError('bad-counter');
  let iss = String(issuer || '').trim();
  let nm = String(name || '').trim();
  if (!iss && !nm) nm = 'Account';
  return {
    id: crypto.randomUUID(),
    type: t,
    issuer: iss,
    name: nm,
    secret: normalizeSecret(secret),
    algorithm: algo,
    digits: d,
    period: p,
    counter: ctr,
    createdAt: Date.now(),
  };
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

export function parseOtpauthUri(uri) {
  const m = /^otpauth:\/\/(totp|hotp)\/([^?#]*)(?:\?([^#]*))?/i.exec(String(uri).trim());
  if (!m) throw new OtpError('not-otpauth');
  const label = safeDecode(m[2]);
  const params = new URLSearchParams(m[3] || '');
  let issuer = params.get('issuer') || '';
  let name = label;
  const idx = label.indexOf(':');
  if (idx >= 0) {
    const prefix = label.slice(0, idx).trim();
    name = label.slice(idx + 1).trim();
    if (!issuer) issuer = prefix;
  }
  return makeAccount({
    type: m[1],
    issuer,
    name,
    secret: params.get('secret'),
    algorithm: params.get('algorithm'),
    digits: params.get('digits'),
    period: params.get('period'),
    counter: params.get('counter'),
  });
}

export function buildOtpauthUri(a) {
  const enc = encodeURIComponent;
  const label = a.issuer ? `${enc(a.issuer)}:${enc(a.name)}` : enc(a.name);
  const q = [`secret=${a.secret}`];
  if (a.issuer) q.push(`issuer=${enc(a.issuer)}`);
  q.push(`algorithm=${a.algorithm}`, `digits=${a.digits}`);
  q.push(a.type === 'hotp' ? `counter=${a.counter}` : `period=${a.period}`);
  return `otpauth://${a.type}/${label}?${q.join('&')}`;
}

// ---------- Google Authenticator "Transfer accounts" QR codes ----------

function* readProtobuf(buf) {
  let pos = 0;
  const varint = () => {
    let result = 0;
    let mul = 1;
    let b;
    do {
      if (pos >= buf.length) throw new OtpError('bad-migration');
      b = buf[pos++];
      result += (b & 0x7f) * mul;
      mul *= 128;
    } while (b & 0x80);
    return result;
  };
  while (pos < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) yield [field, varint()];
    else if (wire === 2) {
      const len = varint();
      if (pos + len > buf.length) throw new OtpError('bad-migration');
      yield [field, buf.subarray(pos, pos + len)];
      pos += len;
    } else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else throw new OtpError('bad-migration');
  }
}

const td = new TextDecoder();
const MIG_ALGO = { 0: 'SHA1', 1: 'SHA1', 2: 'SHA256', 3: 'SHA512' };
const MIG_DIGITS = { 0: 6, 1: 6, 2: 8 };
const MIG_TYPE = { 0: 'totp', 1: 'hotp', 2: 'totp' };

function parseMigrationEntry(buf) {
  const f = { secret: null, name: '', issuer: '', algorithm: 0, digits: 0, type: 0, counter: 0 };
  for (const [field, value] of readProtobuf(buf)) {
    if (field === 1) f.secret = value;
    else if (field === 2) f.name = td.decode(value);
    else if (field === 3) f.issuer = td.decode(value);
    else if (field === 4) f.algorithm = value;
    else if (field === 5) f.digits = value;
    else if (field === 6) f.type = value;
    else if (field === 7) f.counter = value;
  }
  if (!f.secret || !f.secret.length) throw new OtpError('bad-migration');
  if (!(f.algorithm in MIG_ALGO)) throw new OtpError('bad-algorithm', 'MD5');
  let name = f.name;
  if (f.issuer && name.startsWith(`${f.issuer}:`)) name = name.slice(f.issuer.length + 1).trim();
  return makeAccount({
    type: MIG_TYPE[f.type] || 'totp',
    issuer: f.issuer,
    name,
    secret: base32Encode(f.secret),
    algorithm: MIG_ALGO[f.algorithm],
    digits: MIG_DIGITS[f.digits] || 6,
    counter: f.counter,
  });
}

export function parseMigrationUri(uri) {
  const m = /^otpauth-migration:\/\/offline\/?\?(.*)$/i.exec(String(uri).trim());
  if (!m) throw new OtpError('bad-migration');
  const raw = new URLSearchParams(m[1]).get('data');
  if (!raw) throw new OtpError('bad-migration');
  // URLSearchParams turns a literal '+' into a space; base64 needs it back.
  const bytes = b64ToBytes(raw.replace(/ /g, '+'));
  const accounts = [];
  for (const [field, value] of readProtobuf(bytes)) {
    if (field === 1) accounts.push(parseMigrationEntry(value));
  }
  return accounts;
}
