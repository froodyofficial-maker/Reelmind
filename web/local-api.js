'use strict';
/**
 * Entry point of the GitHub Pages build: runs Reelmind's API inside the browser.
 * The front-end (public/js/app.js) sends its /api/* calls here instead of to a server.
 */
const store = require('./store');
const auth = require('./auth');
const { createApi } = require('./api');

const api = createApi({ env: {}, auth });
const USER_KEY = 'reelmind.currentUser';
let memUser = null;
const session = {
  get() { try { return localStorage.getItem(USER_KEY) || memUser; } catch { return memUser; } },
  set(id) { memUser = id || null; try { if (id) localStorage.setItem(USER_KEY, id); else localStorage.removeItem(USER_KEY); } catch { /* memory only */ } },
};
// Return plain copies, exactly like JSON over HTTP, so the UI never holds live engine objects.
const clone = (x) => (x === undefined ? undefined : JSON.parse(JSON.stringify(x)));

window.ReelmindLocal = {
  async request(method, url, body) {
    await store.ready();
    const u = new URL(url, location.origin);
    try {
      const data = await api.handle(method, u.pathname, u.searchParams, clone(body) || {}, { session });
      return { status: 200, data: clone(data) };
    } catch (err) {
      if (!err.status) console.error('[reelmind]', method, u.pathname, err);
      return { status: err.status || 500, data: { error: err.message || 'Something went wrong', code: err.code } };
    }
  },
  /** Backup / restore of profiles, ratings and keys (caches are rebuilt automatically). */
  async exportData() {
    await store.ready();
    return JSON.stringify({ app: 'reelmind', version: 1, exportedAt: new Date().toISOString(), db: api.db.data }, null, 1);
  },
  async importData(text) {
    await store.ready();
    const parsed = JSON.parse(text);
    if (!parsed || parsed.app !== 'reelmind' || !parsed.db || typeof parsed.db.users !== 'object') throw new Error('That file is not a Reelmind backup');
    for (const k of Object.keys(api.db.data)) delete api.db.data[k];
    Object.assign(api.db.data, { config: {}, users: {}, sessions: {} }, parsed.db);
    for (const u of Object.values(api.db.data.users)) if (u.recs) u.recs.dirty = true;
    await api.db.flush();
    session.set(null);
  },
  persistent: () => store.isPersistent(),
};
