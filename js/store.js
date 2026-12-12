// Tiny key/value wrapper around IndexedDB. Only ciphertext and public
// key-wrapping metadata are ever written here.

const DB_NAME = 'otp-vault';
const STORE = 'kv';
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
  }
  return dbPromise;
}

async function run(mode, fn) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, mode);
    const req = fn(tx.objectStore(STORE));
    tx.oncomplete = () => resolve(req ? req.result : undefined);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
  });
}

export const getItem = key => run('readonly', s => s.get(key));

/** Writes all pairs in one transaction: either all land or none do. */
export const setItems = pairs => run('readwrite', s => {
  for (const [k, v] of Object.entries(pairs)) s.put(v, k);
});

export const clearAll = () => run('readwrite', s => s.clear());
