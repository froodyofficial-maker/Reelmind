'use strict';
/**
 * Tiny JSON-file persistence layer. Zero dependencies, atomic writes,
 * debounced saves. Good enough for a personal, single-machine app.
 */
const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.REELMIND_DATA || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const allStores = new Set();

class JsonStore {
  constructor(name, defaults) {
    this.file = path.join(DATA_DIR, name);
    this.data = defaults;
    this.timer = null;
    try {
      if (fs.existsSync(this.file)) {
        this.data = Object.assign(defaults, JSON.parse(fs.readFileSync(this.file, 'utf8')));
      }
    } catch (err) {
      const backup = this.file + '.corrupt-' + Date.now();
      console.warn(`[store] Could not parse ${this.file} (${err.message}); moved to ${backup}`);
      try { fs.renameSync(this.file, backup); } catch { /* ignore */ }
    }
    allStores.add(this);
  }

  save() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 400);
  }

  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data));
    fs.renameSync(tmp, this.file);
  }
}

/** Key/value cache with per-read TTL, persisted to disk. */
class Cache extends JsonStore {
  constructor(name, maxAgeMs = 45 * 86400e3) {
    super(name, { entries: {} });
    const cutoff = Date.now() - maxAgeMs;
    for (const [k, v] of Object.entries(this.data.entries)) {
      if (!v || v.at < cutoff) delete this.data.entries[k];
    }
  }
  get(key, ttlMs) {
    const e = this.data.entries[key];
    if (!e) return undefined;
    if (ttlMs && Date.now() - e.at > ttlMs) return undefined;
    return e.v;
  }
  peek(key) {
    const e = this.data.entries[key];
    return e ? e.v : undefined;
  }
  set(key, value) {
    this.data.entries[key] = { v: value, at: Date.now() };
    this.save();
    return value;
  }
}

function flushAll() {
  for (const s of allStores) {
    try { s.flush(); } catch (e) { console.error('[store] flush failed', s.file, e.message); }
  }
}

module.exports = { JsonStore, Cache, flushAll, DATA_DIR };
