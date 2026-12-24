// تخزين محلي على الموبايل (IndexedDB): الملفات + الإعدادات + المحادثة
const DB_NAME = 'askmyfile';
const VERSION = 1;
let dbPromise;

function open() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('docs')) d.createObjectStore('docs', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function run(store, mode, fn) {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r ? r.result : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('تعذر الحفظ (ممكن المساحة خلصت)'));
  });
}

export const db = {
  allDocs: () => run('docs', 'readonly', (s) => s.getAll()),
  putDoc: (doc) => run('docs', 'readwrite', (s) => s.put(doc)),
  delDoc: (id) => run('docs', 'readwrite', (s) => s.delete(id)),
  get: (k) => run('kv', 'readonly', (s) => s.get(k)),
  set: (k, v) => run('kv', 'readwrite', (s) => s.put(v, k)),
  // كل شات في مفتاح لوحده
  allChats: () => run('kv', 'readonly', (s) => s.getAll(IDBKeyRange.bound('chat:', 'chat:\uffff'))),
  putChat: (c) => run('kv', 'readwrite', (s) => s.put(c, 'chat:' + c.id)),
  delChat: (id) => run('kv', 'readwrite', (s) => s.delete('chat:' + id)),
  clearAll: async () => {
    await run('docs', 'readwrite', (s) => s.clear());
    await run('kv', 'readwrite', (s) => s.clear());
  },
};
