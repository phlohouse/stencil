import { embedded } from './embed';

const DB_NAME = 'stencil-editor';
const STORE_NAME = 'files';
const FILE_KEY = 'current-workbook';

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export async function saveFile(buffer: ArrayBuffer): Promise<void> {
  if (embedded) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(buffer, FILE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadFile(): Promise<ArrayBuffer | null> {
  if (embedded) return null;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const request = tx.objectStore(STORE_NAME).get(FILE_KEY);
    request.onsuccess = () => resolve(request.result ?? null);
    request.onerror = () => reject(request.error);
  });
}

function versionFileKey(discriminatorValue: string): string {
  return `version-file:${discriminatorValue}`;
}

function versionFileIdKey(versionId: string): string {
  return `version-file-id:${versionId}`;
}

export async function saveVersionFile(
  versionId: string,
  discriminatorValue: string,
  buffer: ArrayBuffer,
): Promise<void> {
  if (embedded) return;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(buffer, versionFileIdKey(versionId));
    tx.objectStore(STORE_NAME).put(buffer, versionFileKey(discriminatorValue));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function loadVersionFile(versionId: string, discriminatorValue: string): Promise<ArrayBuffer | null> {
  if (embedded) return null;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const idRequest = store.get(versionFileIdKey(versionId));
    idRequest.onsuccess = () => {
      if (idRequest.result) {
        resolve(idRequest.result);
        return;
      }
      const legacyRequest = store.get(versionFileKey(discriminatorValue));
      legacyRequest.onsuccess = () => resolve(legacyRequest.result ?? null);
      legacyRequest.onerror = () => reject(legacyRequest.error);
    };
    idRequest.onerror = () => reject(idRequest.error);
  });
}
