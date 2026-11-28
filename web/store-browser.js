'use strict';
/**
 * Browser replacement for lib/store.js (GitHub Pages build).
 * Same API — JsonStore / Cache / flushAll — but persisted in IndexedDB
 * (falls back to memory-only if IndexedDB is unavailable, e.g. some private windows).
 */
const DB_NAME = 'reelmind';
const OS = 'kv';
let dbPromise = null;

function idb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'));
      const r = indexedDB.open(DB_NAME, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(OS);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }
  return dbPromise;
}
const tx = (mode, fn) => idb().then((db) => new Promise((resolve, reject) => {
  const t = db.transaction(OS, mode);
  const req = fn(t.objectStore(OS));
  t.oncomplete = () => resolve(req && req.result);
  t.onerror = () => reject(t.error);
}));
const idbGet = (k) => tx('readonly', (s) => s.get(k));
const idbPut = (k, v) => tx('readwrite', (s) => s.put(v, k));

const allStores = new Set();
const loads = [];
let persistent = true;

class JsonStore {
  constructor(name, defaults) {
    this.name = name;
    this.data = defaults;
    this.timer = null;
    allStores.add(this);
    loads.push(idbGet(name).then((v) => { if (v) Object.assign(this.data, v); if (this.afterLoad) this.afterLoad(); })
      .catch((err) => { persistent = false; console.warn('[reelmind] storage unavailable, data will not persist:', err.message); }));
  }
  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, 500);
  }
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!persistent) return Promise.resolve();
    return idbPut(this.name, this.data).catch((err) => console.warn('[reelmind] save failed', this.name, err.message));
  }
}

class Cache extends JsonStore {
  constructor(name, maxAgeMs = 45 * 86400e3) {
    super(name, { entries: {} });
    this.maxAgeMs = maxAgeMs;
  }
  afterLoad() {
    const cutoff = Date.now() - this.maxAgeMs;
    for (const [k, v] of Object.entries(this.data.entries)) if (!v || v.at < cutoff) delete this.data.entries[k];
  }
  get(key, ttlMs) {
    const e = this.data.entries[key];
    if (!e) return undefined;
    if (ttlMs && Date.now() - e.at > ttlMs) return undefined;
    return e.v;
  }
  peek(key) { const e = this.data.entries[key]; return e ? e.v : undefined; }
  set(key, value) { this.data.entries[key] = { v: value, at: Date.now() }; this.save(); return value; }
}

const flushAll = () => Promise.all([...allStores].map((s) => s.flush()));
const ready = () => Promise.all(loads);
const isPersistent = () => persistent;

if (typeof window !== 'undefined') {
  // Save pending writes when the tab is hidden or closed.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushAll(); });
  window.addEventListener('pagehide', () => flushAll());
}

module.exports = { JsonStore, Cache, flushAll, ready, isPersistent, DATA_DIR: 'this browser' };
