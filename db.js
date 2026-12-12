const DB_NAME = 'secureauth-db';
const DB_VERSION = 1;
const STORE_NAME = 'entries';

let db;
let cryptoKey;

async function openDB(pinKey) {
  cryptoKey = await importKey(pinKey);

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onerror = () => reject('Failed to open DB');
    request.onsuccess = () => {
      db = request.result;
      resolve(db);
    };

    request.onupgradeneeded = e => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true });
      }
    };
  });
}

async function importKey(pin) {
  const enc = new TextEncoder();
  return crypto.subtle.importKey(
    'raw',
    enc.encode(pin),
    'PBKDF2',
    false,
    ['deriveKey']
  ).then(baseKey =>
    crypto.subtle.deriveKey(
      {
        name: 'PBKDF2',
        salt: new Uint8Array(16),
        iterations: 100000,
        hash: 'SHA-256'
      },
      baseKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt']
    )
  );
}

async function encryptData(data) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    cryptoKey,
    encoded
  );
  // Store iv + cipher in one buffer
  const buffer = new Uint8Array(iv.length + cipher.byteLength);
  buffer.set(iv, 0);
  buffer.set(new Uint8Array(cipher), iv.length);
  return buffer;
}

async function decryptData(buffer) {
  const iv = buffer.slice(0, 12);
  const data = buffer.slice(12);
  const decrypted = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv },
    cryptoKey,
    data
  );
  const decoded = new TextDecoder().decode(decrypted);
  return JSON.parse(decoded);
}

export async function addEntry(entry) {
  if (!db) throw new Error('DB not initialized');
  const encrypted = await encryptData(entry);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.add(encrypted);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function getEntries() {
  if (!db) throw new Error('DB not initialized');
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const req = store.getAll();
    req.onsuccess = async () => {
      const results = [];
      for (const encrypted of req.result) {
        try {
          const decrypted = await decryptData(encrypted);
          results.push(decrypted);
        } catch {
          // ignore decryption errors (bad key)
        }
      }
      resolve(results);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function wipeAllData() {
  if (!db) throw new Error('DB not initialized');
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const req = store.clear();
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

export { openDB };
