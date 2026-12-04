// Entries live in IndexedDB on this device. Audio is stored as a Blob alongside the text.
const DB_NAME = 'morning-meditations';
const STORE = 'entries';

let dbPromise;
function open() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

const wrap = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function store(mode) {
  return (await open()).transaction(STORE, mode).objectStore(STORE);
}

/** All entries, newest first. */
export async function allEntries() {
  const list = await wrap((await store('readonly')).getAll());
  return list.sort((a, b) => b.createdAt - a.createdAt);
}

export async function getEntry(id) {
  return wrap((await store('readonly')).get(id));
}

export async function putEntry(entry) {
  await wrap((await store('readwrite')).put(entry));
  return entry;
}

export async function updateEntry(id, patch) {
  const entry = await getEntry(id);
  if (!entry) return null;
  return putEntry({ ...entry, ...(typeof patch === 'function' ? patch(entry) : patch) });
}

export async function deleteEntry(id) {
  return wrap((await store('readwrite')).delete(id));
}
