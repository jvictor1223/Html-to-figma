// easyHTML — armazenamento em IndexedDB (origem da extensão).
// Usado pelo service worker e pelo popup. Guarda a última captura e as telas
// do fluxo em gravação (podem passar de dezenas de MB — por isso não usamos
// chrome.storage).

const DB_NAME = 'easyhtml';
const DB_VERSION = 1;
let dbPromise = null;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('flow')) db.createObjectStore('flow', { keyPath: 'seq', autoIncrement: true });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
  }
  return dbPromise;
}

function reqP(req) {
  return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
}

export async function kvGet(key) {
  const db = await open();
  return reqP(db.transaction('kv').objectStore('kv').get(key));
}

export async function kvSet(key, value) {
  const db = await open();
  const t = db.transaction('kv', 'readwrite');
  t.objectStore('kv').put(value, key);
  return new Promise((resolve, reject) => { t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); });
}

export async function kvDelete(key) {
  const db = await open();
  const t = db.transaction('kv', 'readwrite');
  t.objectStore('kv').delete(key);
  return new Promise((resolve, reject) => { t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); });
}

export async function flowAdd(entry) {
  const db = await open();
  const t = db.transaction('flow', 'readwrite');
  t.objectStore('flow').add(entry);
  return new Promise((resolve, reject) => { t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); });
}

export async function flowAll() {
  const db = await open();
  return reqP(db.transaction('flow').objectStore('flow').getAll());
}

export async function flowCount() {
  const db = await open();
  return reqP(db.transaction('flow').objectStore('flow').count());
}

export async function flowLast() {
  const db = await open();
  return new Promise((resolve, reject) => {
    const req = db.transaction('flow').objectStore('flow').openCursor(null, 'prev');
    req.onsuccess = () => resolve(req.result ? req.result.value : null);
    req.onerror = () => reject(req.error);
  });
}

export async function flowClear() {
  const db = await open();
  const t = db.transaction('flow', 'readwrite');
  t.objectStore('flow').clear();
  return new Promise((resolve, reject) => { t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); });
}

// Última captura: { json, meta: { kind, pages, title, size, createdAt } }
export function getLast() { return kvGet('last'); }
export function setLast(value) { return kvSet('last', value); }
