// Cryptographic primitives, all done with the browser's WebCrypto API.
//
// Key hierarchy:
//   master password --PBKDF2-SHA256 (random salt)--> KEK  --AES-GCM wrap-->  DEK
//   passkey PRF output --HKDF-SHA256-->               KEK' --AES-GCM wrap--> DEK (same key)
//   DEK --AES-256-GCM--> the whole vault document (accounts, passwords, settings)
//
// The DEK is random and never derived from anything a person types, so the
// password can be changed and a passkey added without re-encrypting the data.

const te = new TextEncoder();
const td = new TextDecoder();

export const KDF_ITERATIONS = 600_000; // OWASP 2023 recommendation for PBKDF2-SHA256

export const AAD = {
  key: te.encode('otp-vault/key/v1'),
  data: te.encode('otp-vault/data/v1'),
  backup: te.encode('otp-vault/backup/v1'),
};

export function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

export function bytesToB64(bytes) {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Accepts standard or URL-safe base64, with or without padding and whitespace. */
export function b64ToBytes(str) {
  let s = String(str).replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function deriveKeyFromPassword(password, salt, iterations = KDF_ITERATIONS) {
  const base = await crypto.subtle.importKey('raw', te.encode(String(password).normalize('NFC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey', 'encrypt', 'decrypt'],
  );
}

export async function deriveKeyFromSecret(secret, salt, info) {
  const base = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: te.encode(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey'],
  );
}

export function generateDataKey() {
  // Extractable only so it can be wrapped by a new password or a passkey.
  return crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export async function wrapDataKey(dataKey, wrappingKey) {
  const iv = randomBytes(12);
  const wrapped = await crypto.subtle.wrapKey('raw', dataKey, wrappingKey, { name: 'AES-GCM', iv, additionalData: AAD.key });
  return { iv: bytesToB64(iv), data: bytesToB64(new Uint8Array(wrapped)) };
}

/** Throws (OperationError) when the wrapping key is wrong: AES-GCM authenticates. */
export function unwrapDataKey(wrapped, wrappingKey) {
  return crypto.subtle.unwrapKey(
    'raw',
    b64ToBytes(wrapped.data),
    wrappingKey,
    { name: 'AES-GCM', iv: b64ToBytes(wrapped.iv), additionalData: AAD.key },
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt'],
  );
}

export async function encryptJson(key, value, aad = AAD.data) {
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, te.encode(JSON.stringify(value)));
  return { iv: bytesToB64(iv), ct: bytesToB64(new Uint8Array(ct)) };
}

export async function decryptJson(key, box, aad = AAD.data) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64ToBytes(box.iv), additionalData: aad }, key, b64ToBytes(box.ct));
  return JSON.parse(td.decode(pt));
}
