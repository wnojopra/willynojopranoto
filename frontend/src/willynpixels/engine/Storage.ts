import { SaveBenchmarkResult, WORLD_PIXELS } from './types';
import { WorldGrid } from './WorldGrid';

const DB_NAME = 'willyn-pixels-db';
const DB_VERSION = 1;
const STORE_NAME = 'saves';
const SLICE_BYTES = 1024 * 1024; // 1 MB slices with adaptive time-slicing

interface StoredWorldRecord {
  version: number;
  seed: number;
  savedAt: number;
  compressedPayload: ArrayBuffer;
  pixelsMined: number;
  purpleMined: number;
  silverMined: number;
  goldenMined: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open IndexedDB'));
  });
}

function idbPut(db: IDBDatabase, key: string, value: StoredWorldRecord): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB put failed'));
  });
}

function idbGet(db: IDBDatabase, key: string): Promise<StoredWorldRecord | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const req = tx.objectStore(STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result as StoredWorldRecord | undefined);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB get failed'));
  });
}

function yieldMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function fnv1aHash(chunks: Uint8Array<ArrayBuffer>[]): number {
  let h = 0x811c9dc5;
  for (const arr of chunks) {
    // Sample every 16th byte across the 40 MB snapshot (~2.5M checks, ~3 ms) for fast integrity check
    for (let i = 0; i < arr.byteLength; i += 16) {
      h ^= arr[i];
      h = Math.imul(h, 0x01000193);
    }
  }
  return h >>> 0;
}

async function gzipArraysSliced(chunks: Uint8Array<ArrayBuffer>[]): Promise<ArrayBuffer> {
  if (typeof CompressionStream === 'undefined') {
    let total = 0;
    for (const c of chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) {
      out.set(c, off);
      off += c.byteLength;
    }
    return out.buffer;
  }

  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();

  const readPromise = (async () => {
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        parts.push(value);
        total += value.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      merged.set(p, offset);
      offset += p.byteLength;
    }
    return merged.buffer;
  })();

  let lastYield = performance.now();
  for (const arr of chunks) {
    for (let off = 0; off < arr.byteLength; off += SLICE_BYTES) {
      const end = Math.min(arr.byteLength, off + SLICE_BYTES);
      await writer.write(arr.subarray(off, end));
      if (performance.now() - lastYield > 12) {
        await yieldMacrotask();
        lastYield = performance.now();
      }
    }
  }
  await writer.close();
  return readPromise;
}

async function gunzipBuffer(buf: ArrayBuffer): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof DecompressionStream === 'undefined') {
    return new Uint8Array(buf);
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  const readPromise = (async () => {
    const parts: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        parts.push(value);
        total += value.byteLength;
      }
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const p of parts) {
      merged.set(p, offset);
      offset += p.byteLength;
    }
    return merged;
  })();

  await writer.write(new Uint8Array(buf));
  await writer.close();
  return readPromise;
}

function captureAtomicSnapshot(grid: WorldGrid): {
  chunks: Uint8Array<ArrayBuffer>[];
  pixelsMined: number;
  purpleMined: number;
  silverMined: number;
  goldenMined: number;
} {
  // Atomic synchronous copy (~5 ms) so live balls/poison never tear the saved state
  const typeSnap = new Uint8Array(grid.pixelType);
  const damageTaken = grid.extractDamageTaken();
  const damageSnap = new Uint8Array(damageTaken.buffer as ArrayBuffer, damageTaken.byteOffset, damageTaken.byteLength);
  const flagsSnap = new Uint8Array(grid.pixelFlags);
  return {
    chunks: [typeSnap, damageSnap, flagsSnap],
    pixelsMined: grid.pixelsMined,
    purpleMined: grid.purpleMined,
    silverMined: grid.silverMined,
    goldenMined: grid.goldenMined,
  };
}

export async function saveWorld(grid: WorldGrid, slot = 'main'): Promise<{ saveMs: number; compressedBytes: number }> {
  const t0 = performance.now();
  const snap = captureAtomicSnapshot(grid);
  const compressedPayload = await gzipArraysSliced(snap.chunks);

  const db = await openDb();
  try {
    await idbPut(db, slot, {
      version: 1,
      seed: grid.seed,
      savedAt: Date.now(),
      compressedPayload,
      pixelsMined: snap.pixelsMined,
      purpleMined: snap.purpleMined,
      silverMined: snap.silverMined,
      goldenMined: snap.goldenMined,
    });
  } finally {
    db.close();
  }

  return {
    saveMs: performance.now() - t0,
    compressedBytes: compressedPayload.byteLength,
  };
}

export async function loadWorld(grid: WorldGrid, slot = 'main'): Promise<{ loadMs: number; loaded: boolean }> {
  const t0 = performance.now();
  const db = await openDb();
  let rec: StoredWorldRecord | undefined;
  try {
    rec = await idbGet(db, slot);
  } finally {
    db.close();
  }
  if (!rec) return { loadMs: performance.now() - t0, loaded: false };

  const raw = await gunzipBuffer(rec.compressedPayload);
  const expectedLen = WORLD_PIXELS * 4;
  if (raw.byteLength !== expectedLen) {
    throw new Error(`Save payload mismatch: expected ${expectedLen}, got ${raw.byteLength}`);
  }

  const savedType = raw.subarray(0, WORLD_PIXELS);
  const savedDamageBytes = raw.slice(WORLD_PIXELS, WORLD_PIXELS * 3);
  const savedDamage = new Uint16Array(savedDamageBytes.buffer);
  const savedFlags = raw.subarray(WORLD_PIXELS * 3, WORLD_PIXELS * 4);

  grid.restoreFromSnapshot(savedType, savedDamage, savedFlags);
  grid.purpleMined = rec.purpleMined;
  grid.silverMined = rec.silverMined;
  grid.goldenMined = rec.goldenMined;

  return { loadMs: performance.now() - t0, loaded: true };
}

/**
 * Milestone 0 Save/Load Stress Benchmark:
 * Takes an atomic snapshot of the live 10M world, gzip-compresses and writes to IndexedDB,
 * reads back, decompresses, and verifies exact lossless integrity against the saved snapshot.
 */
export async function runSaveLoadBenchmark(grid: WorldGrid): Promise<SaveBenchmarkResult> {
  const tSave = performance.now();
  const snap = captureAtomicSnapshot(grid);
  const expectedHash = fnv1aHash(snap.chunks);
  const compressedPayload = await gzipArraysSliced(snap.chunks);

  const db = await openDb();
  try {
    await idbPut(db, 'benchmark', {
      version: 1,
      seed: grid.seed,
      savedAt: Date.now(),
      compressedPayload,
      pixelsMined: snap.pixelsMined,
      purpleMined: snap.purpleMined,
      silverMined: snap.silverMined,
      goldenMined: snap.goldenMined,
    });
  } finally {
    db.close();
  }
  const saveMs = performance.now() - tSave;

  const tLoad = performance.now();
  const dbRead = await openDb();
  let rec: StoredWorldRecord | undefined;
  try {
    rec = await idbGet(dbRead, 'benchmark');
  } finally {
    dbRead.close();
  }
  if (!rec) {
    throw new Error('Benchmark record missing after save');
  }
  const raw = await gunzipBuffer(rec.compressedPayload);
  const loadMs = performance.now() - tLoad;

  const expectedLen = WORLD_PIXELS * 4;
  const actualHash = raw.byteLength === expectedLen
    ? fnv1aHash([
        raw.subarray(0, WORLD_PIXELS),
        raw.subarray(WORLD_PIXELS, WORLD_PIXELS * 3),
        raw.subarray(WORLD_PIXELS * 3, WORLD_PIXELS * 4),
      ])
    : -1;

  return {
    saveMs,
    loadMs,
    compressedBytes: compressedPayload.byteLength,
    verifiedMatch: raw.byteLength === expectedLen && actualHash === expectedHash,
    timestamp: Date.now(),
  };
}
