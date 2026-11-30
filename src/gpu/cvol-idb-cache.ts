/**
 * Fail-safe IndexedDB cache for raw `.cvol` binary payloads so large hero nebula volumes download
 * once and load near-instantly on subsequent visits.
 */

const DB_NAME = 'cairn-asset-cache-v1';
const STORE_NAME = 'cvol';
const DB_VERSION = 1;

export interface CachedCvolRecord {
  readonly uri: string;
  readonly size: number;
  readonly lastModified: string;
  readonly data: ArrayBuffer;
  readonly cachedAt: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'uri' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });

  return dbPromise;
}

export async function readCachedCvol(
  uri: string,
): Promise<{ readonly data: ArrayBuffer; readonly size: number; readonly lastModified: string } | null> {
  if (!uri) return null;
  const db = await openCacheDb();
  if (!db) return null;

  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.get(uri);
      req.onsuccess = () => {
        const rec = req.result as CachedCvolRecord | undefined;
        if (rec && rec.data instanceof ArrayBuffer && rec.data.byteLength > 0) {
          resolve({
            data: rec.data,
            size: rec.size ?? rec.data.byteLength,
            lastModified: rec.lastModified ?? '',
          });
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function writeCachedCvol(
  uri: string,
  data: ArrayBuffer,
  size: number,
  lastModified: string,
): Promise<void> {
  if (!uri || data.byteLength === 0) return;
  const db = await openCacheDb();
  if (!db) return;

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const record: CachedCvolRecord = {
        uri,
        size,
        lastModified,
        data,
        cachedAt: Date.now(),
      };
      store.put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
