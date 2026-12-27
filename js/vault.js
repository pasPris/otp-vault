// The vault session: creating, unlocking, saving, locking.
// While locked, no key and no decrypted data exist in memory.

import * as c from './crypto.js';
import * as store from './store.js';

const META = 'meta';
const DATA = 'data';
const PASSKEY_INFO = 'otp-vault passkey wrap v1';

let meta = null; // public: KDF params + wrapped copies of the data key
let dataKey = null; // CryptoKey, only while unlocked
let doc = null; // decrypted vault document, only while unlocked
let writeQueue = Promise.resolve();

export const DEFAULT_SETTINGS = Object.freeze({ autoLockMinutes: 5, clipboardSeconds: 30 });

function emptyDoc() {
  return { version: 1, accounts: [], entries: [], identities: [], contacts: [], settings: { ...DEFAULT_SETTINGS } };
}

function normalize(d) {
  return {
    version: 1,
    accounts: Array.isArray(d?.accounts) ? d.accounts : [],
    entries: Array.isArray(d?.entries) ? d.entries : [],
    identities: Array.isArray(d?.identities) ? d.identities : [], // own key pairs, see keys.js
    contacts: Array.isArray(d?.contacts) ? d.contacts : [], // other people's public keys
    settings: { ...DEFAULT_SETTINGS, ...(d?.settings || {}) },
  };
}

export async function load() {
  meta = (await store.getItem(META)) || null;
  return meta;
}

export const isSetUp = () => !!meta;
export const isUnlocked = () => !!dataKey;
export const hasPasskey = () => !!meta?.passkey;

export function data() {
  if (!doc) throw new Error('Vault is locked');
  return doc;
}

async function passwordKey(password, kdf) {
  return c.deriveKeyFromPassword(password, c.b64ToBytes(kdf.salt), kdf.iterations);
}

function newKdf() {
  return { name: 'PBKDF2-SHA256', iterations: c.KDF_ITERATIONS, salt: c.bytesToB64(c.randomBytes(16)) };
}

export async function create(password) {
  const kdf = newKdf();
  const key = await c.generateDataKey();
  const wrapped = await c.wrapDataKey(key, await passwordKey(password, kdf));
  const fresh = emptyDoc();
  const newMeta = { format: 'otp-vault', version: 1, createdAt: Date.now(), kdf, password: wrapped, passkey: null };
  await store.setItems({ [META]: newMeta, [DATA]: await c.encryptJson(key, fresh) });
  meta = newMeta;
  dataKey = key;
  doc = fresh;
}

async function openWith(key) {
  const box = await store.getItem(DATA);
  doc = normalize(await c.decryptJson(key, box));
  dataKey = key;
}

/** Resolves true when unlocked, false when the password is wrong. */
export async function unlockWithPassword(password) {
  let key;
  try {
    key = await c.unwrapDataKey(meta.password, await passwordKey(password, meta.kdf));
  } catch {
    return false;
  }
  await openWith(key);
  return true;
}

export function lock() {
  dataKey = null;
  doc = null;
}

/** Encrypts and persists the current document. Writes are serialized. */
export function save() {
  const key = dataKey;
  const current = doc;
  if (!key) return Promise.reject(new Error('Vault is locked'));
  writeQueue = writeQueue.catch(() => {}).then(async () => {
    await store.setItems({ [DATA]: await c.encryptJson(key, current) });
  });
  return writeQueue;
}

export async function verifyPassword(password) {
  try {
    await c.unwrapDataKey(meta.password, await passwordKey(password, meta.kdf));
    return true;
  } catch {
    return false;
  }
}

export async function changePassword(current, next) {
  if (!dataKey) throw new Error('Vault is locked');
  if (!(await verifyPassword(current))) return false;
  const kdf = newKdf();
  const newMeta = { ...meta, kdf, password: await c.wrapDataKey(dataKey, await passwordKey(next, kdf)) };
  await store.setItems({ [META]: newMeta });
  meta = newMeta;
  return true;
}

// ---------- Passkey / biometric unlock (WebAuthn PRF extension) ----------
// The authenticator (Windows Hello, Touch ID / Face ID, Android screen lock,
// a security key) returns a secret only after verifying the user. That secret
// derives a second wrapping key for the data key. Nothing biometric is stored.

export function passkeySupported() {
  return typeof window !== 'undefined' && window.isSecureContext && 'PublicKeyCredential' in window;
}

export class PasskeyError extends Error {
  constructor(code) { super(code); this.code = code; }
}

async function evaluatePrf(credentialId, prfSalt) {
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge: c.randomBytes(32),
      allowCredentials: [{ type: 'public-key', id: credentialId }],
      userVerification: 'required',
      timeout: 120000,
      extensions: { prf: { eval: { first: prfSalt } } },
    },
  });
  const out = assertion?.getClientExtensionResults?.().prf?.results?.first;
  if (!out) throw new PasskeyError('prf-unsupported');
  return new Uint8Array(out);
}

export async function enablePasskey() {
  if (!dataKey) throw new Error('Vault is locked');
  const prfSalt = c.randomBytes(32);
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge: c.randomBytes(32),
      rp: { name: 'OTP Vault' },
      user: { id: c.randomBytes(16), name: 'OTP Vault', displayName: 'OTP Vault unlock' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
      timeout: 120000,
      extensions: { prf: { eval: { first: prfSalt } } },
    },
  });
  if (!cred) throw new PasskeyError('cancelled');
  const ext = cred.getClientExtensionResults?.() || {};
  if (!ext.prf || ext.prf.enabled === false) throw new PasskeyError('prf-unsupported');
  const credentialId = new Uint8Array(cred.rawId);
  // Some authenticators return the PRF value at creation, others only on use.
  const secret = ext.prf.results?.first ? new Uint8Array(ext.prf.results.first) : await evaluatePrf(credentialId, prfSalt);
  const kek = await c.deriveKeyFromSecret(secret, prfSalt, PASSKEY_INFO);
  const newMeta = {
    ...meta,
    passkey: { credentialId: c.bytesToB64(credentialId), prfSalt: c.bytesToB64(prfSalt), wrap: await c.wrapDataKey(dataKey, kek), createdAt: Date.now() },
  };
  await store.setItems({ [META]: newMeta });
  meta = newMeta;
}

export async function disablePasskey() {
  const newMeta = { ...meta, passkey: null };
  await store.setItems({ [META]: newMeta });
  meta = newMeta;
}

export async function unlockWithPasskey() {
  const pk = meta?.passkey;
  if (!pk) throw new PasskeyError('not-enabled');
  const prfSalt = c.b64ToBytes(pk.prfSalt);
  const secret = await evaluatePrf(c.b64ToBytes(pk.credentialId), prfSalt);
  let key;
  try {
    key = await c.unwrapDataKey(pk.wrap, await c.deriveKeyFromSecret(secret, prfSalt, PASSKEY_INFO));
  } catch {
    throw new PasskeyError('mismatch');
  }
  await openWith(key);
}

/** Checks the passkey (user verification) without changing the vault's state. */
export async function verifyPasskey() {
  const pk = meta?.passkey;
  if (!pk) throw new PasskeyError('not-enabled');
  const prfSalt = c.b64ToBytes(pk.prfSalt);
  const secret = await evaluatePrf(c.b64ToBytes(pk.credentialId), prfSalt);
  try {
    await c.unwrapDataKey(pk.wrap, await c.deriveKeyFromSecret(secret, prfSalt, PASSKEY_INFO));
    return true;
  } catch {
    return false;
  }
}

// ---------- Encrypted backup files ----------

/** An encrypted file of the whole vault, or of the given part of it. */
export async function exportBackup(password, content = data()) {
  const kdf = newKdf();
  const key = await passwordKey(password, kdf);
  const box = await c.encryptJson(key, content, c.AAD.backup);
  return { format: 'otp-vault-backup', version: 1, createdAt: new Date().toISOString(), kdf, ...box };
}

export const isBackup = obj => obj && obj.format === 'otp-vault-backup' && obj.kdf && obj.iv && obj.ct;

/** Returns the decrypted document, or null when the password is wrong. */
export async function readBackup(obj, password) {
  const key = await passwordKey(password, obj.kdf);
  try {
    return normalize(await c.decryptJson(key, obj, c.AAD.backup));
  } catch {
    return null;
  }
}

export async function wipe() {
  await store.clearAll();
  meta = null;
  lock();
}
