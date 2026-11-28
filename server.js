'use strict';
/**
 * Reelmind — your private, locally hosted movie recommender.
 * Zero dependencies: run with `node server.js` (Node 18.17+).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { JsonStore, flushAll, DATA_DIR } = require('./lib/store');
const { ApiError } = require('./lib/util');
const auth = require('./lib/auth');
const tmdb = require('./lib/tmdb');
const omdb = require('./lib/omdb');
const rec = require('./lib/recommender');
const prefsLib = require('./lib/prefs');

const PORT = Number(process.env.PORT) || 4747;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');
const COLORS = ['#8b7bff', '#ff6b8b', '#3ccf91', '#ffb547', '#4cc3ff', '#f472b6', '#a3e635', '#fb7185'];

const db = new JsonStore('db.json', { config: {}, users: {}, sessions: {} });

// Environment variables override stored keys (handy for scripting).
const tmdbKey = () => process.env.TMDB_API_KEY || db.data.config.tmdbKey || null;
const omdbKey = () => process.env.OMDB_API_KEY || db.data.config.omdbKey || null;
tmdb.setKeyProvider(tmdbKey);
omdb.setKeyProvider(omdbKey);

// ───────────────────────────── helpers ─────────────────────────────

function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': typeof body === 'object' && !Buffer.isBuffer(body) ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(data);
}

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 1e6) throw new ApiError('Body too large', 413); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ApiError('Invalid JSON body', 400); }
}

function currentUser(req) {
  const sid = auth.parseCookies(req.headers.cookie).rm_sid;
  const s = sid && db.data.sessions[sid];
  return s ? db.data.users[s.userId] || null : null;
}

function startSession(res, user) {
  const token = auth.newToken();
  db.data.sessions[token] = { userId: user.id, at: Date.now() };
  db.save();
  res.setHeader('set-cookie', `rm_sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`);
}

function publicUser(u) { return { id: u.id, name: u.name, color: u.color, hasPassword: !!u.passHash, onboarded: !!u.onboarded }; }

function compactInteractions(u) {
  const out = {};
  for (const [id, it] of Object.entries(u.interactions || {})) {
    out[id] = { r: it.rating ?? null, w: !!it.watched, wl: !!it.watchlist, ni: !!it.notInterested, seed: !!it.seed };
  }
  return out;
}

function meView(u) {
  return { ...publicUser(u), settings: { ...u.settings, prefs: prefsLib.get(u) }, createdAt: u.createdAt, interactions: compactInteractions(u) };
}

const mask = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : null);
const validId = (x) => { const n = Number(x); if (!Number.isInteger(n) || n <= 0) throw new ApiError('Invalid movie id', 400); return n; };

// ─────────────────────── recommendations lifecycle ───────────────────────

const building = new Map();
const progress = new Map();
const rebuildTimers = new Map();
const profileCache = new Map();

function touch(user) {
  user.version = (user.version || 0) + 1;
  if (user.recs) user.recs.dirty = true;
  profileCache.delete(user.id);
  db.save();
  // Debounced background rebuild so the next batch is ready when you browse back.
  clearTimeout(rebuildTimers.get(user.id));
  rebuildTimers.set(user.id, setTimeout(() => ensureRecs(user).catch((e) => console.warn('[recs]', e.message)), 1500));
}

async function ensureRecs(user, { force = false } = {}) {
  if (building.has(user.id)) return building.get(user.id);
  const r = user.recs;
  if (!force && r && !r.dirty && r.v === rec.RECS_VERSION && Date.now() - r.builtAt < 12 * 3600e3) return r;
  const v0 = user.version || 0;
  const p = rec.buildRecommendations(user, (msg) => progress.set(user.id, msg))
    .then((out) => {
      if ((user.version || 0) !== v0) out.dirty = true; // changed mid-build
      if (db.data.users[user.id]) { user.recs = out; db.save(); }
      console.log(`[recs] ${user.name}: ${out.candidates} candidates scored in ${out.ms}ms`);
      return out;
    })
    .finally(() => { building.delete(user.id); progress.delete(user.id); });
  building.set(user.id, p);
  return p;
}

async function getProfile(user) {
  const c = profileCache.get(user.id);
  if (c && c.version === (user.version || 0)) return c.P;
  const P = await rec.profileFor(user);
  profileCache.set(user.id, { version: user.version || 0, P });
  return P;
}

function snapshot(m) { return { title: m.title, year: m.year, poster_path: m.poster_path, genres: (m.genres || []).map((g) => g.name).slice(0, 3), imdb_id: m.imdb_id }; }

async function upsertInteraction(user, id, patch) {
  const m = await tmdb.details(id); // ensures features are cached for the profile
  user.interactions ||= {};
  const it = { ...(user.interactions[id] || {}), ...patch, updatedAt: Date.now(), snap: snapshot(m) };
  if (patch.notInterested) { it.watchlist = false; }
  if (typeof patch.rating === 'number') { it.watched = true; it.notInterested = false; it.watchlist = false; }
  if (patch.watchlist) { it.notInterested = false; }
  if ((it.watched || it.rating != null) && !it.watchedAt) it.watchedAt = Date.now();
  if (!it.watched && it.rating == null) delete it.watchedAt;
  const empty = it.rating == null && !it.watched && !it.watchlist && !it.notInterested && !it.seed;
  if (empty) delete user.interactions[id]; else user.interactions[id] = it;
  touch(user);
  return empty ? null : it;
}

// ───────────────────────────── routes ─────────────────────────────

const routes = [];
const route = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, ...opts });
};
const needUser = (req) => { const u = currentUser(req); if (!u) throw new ApiError('Please sign in', 401); return u; };
const needKeys = () => { if (!tmdbKey()) throw new ApiError('Add your TMDb API key first', 412, 'NO_TMDB_KEY'); };

route('GET', '/api/status', (req) => {
  const u = currentUser(req);
  return {
    configured: !!tmdbKey(),
    omdb: !!omdbKey(),
    imageBase: tmdb.IMAGE_BASE,
    users: Object.values(db.data.users).sort((a, b) => a.createdAt - b.createdAt).map(publicUser),
    me: u ? meView(u) : null,
  };
});

route('POST', '/api/setup', async (req, res, { body }) => {
  if (tmdbKey() && !currentUser(req) && Object.keys(db.data.users).length) throw new ApiError('Sign in to change API keys', 403);
  const t = String(body.tmdbKey || '').trim();
  const o = String(body.omdbKey || '').trim();
  const cfg = db.data.config;
  const result = {};
  if (t) {
    try { await tmdb.validateKey(t); } catch (e) { throw new ApiError(`TMDb key didn't work: ${e.message}`, 400); }
    cfg.tmdbKey = t; result.tmdb = 'ok';
  } else if (!tmdbKey()) throw new ApiError('A TMDb API key is required', 400);
  if (o) {
    try { await omdb.validateKey(o); } catch (e) { throw new ApiError(`OMDb key didn't work: ${e.message}`, 400); }
    cfg.omdbKey = o; result.omdb = 'ok';
  } else if (body.omdbKey === null) { delete cfg.omdbKey; }
  db.save();
  return { ok: true, ...result, configured: !!tmdbKey(), omdb: !!omdbKey() };
});

route('GET', '/api/keys', (req) => { needUser(req); return { tmdb: mask(tmdbKey()), omdb: mask(omdbKey()), fromEnv: { tmdb: !!process.env.TMDB_API_KEY, omdb: !!process.env.OMDB_API_KEY } }; });

route('POST', '/api/users', (req, res, { body }) => {
  needKeys();
  const name = String(body.name || '').trim().slice(0, 40);
  if (!name) throw new ApiError('Pick a profile name', 400);
  if (Object.values(db.data.users).some((u) => u.name.toLowerCase() === name.toLowerCase())) throw new ApiError('That name is taken', 409);
  const id = auth.newId();
  const user = {
    id, name,
    color: COLORS[Object.keys(db.data.users).length % COLORS.length],
    passHash: body.password ? auth.hashPassword(body.password) : null,
    createdAt: Date.now(),
    onboarded: false,
    settings: { discovery: 0.5, minVotes: 100 },
    interactions: {},
    impressions: {},
    recs: null,
    version: 0,
  };
  db.data.users[id] = user;
  db.save();
  startSession(res, user);
  return { me: meView(user) };
});

route('POST', '/api/login', (req, res, { body }) => {
  const user = db.data.users[body.userId];
  if (!user) throw new ApiError('Profile not found', 404);
  if (!auth.verifyPassword(body.password, user.passHash)) throw new ApiError('Wrong password', 401);
  startSession(res, user);
  return { me: meView(user) };
});

route('POST', '/api/logout', (req, res) => {
  const sid = auth.parseCookies(req.headers.cookie).rm_sid;
  if (sid) { delete db.data.sessions[sid]; db.save(); }
  res.setHeader('set-cookie', 'rm_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  return { ok: true };
});

route('GET', '/api/me', (req) => ({ me: meView(needUser(req)) }));

route('PATCH', '/api/me', (req, res, { body }) => {
  const u = needUser(req);
  if (body.name) u.name = String(body.name).trim().slice(0, 40) || u.name;
  if (body.password !== undefined) u.passHash = body.password ? auth.hashPassword(body.password) : null;
  if (body.settings) {
    const s = body.settings;
    if (s.discovery !== undefined) u.settings.discovery = Math.max(0, Math.min(1, Number(s.discovery) || 0));
    if (s.minVotes !== undefined) u.settings.minVotes = Math.max(10, Math.min(5000, Number(s.minVotes) || 100));
    if (s.prefs && typeof s.prefs === 'object') u.settings.prefs = prefsLib.sanitize(s.prefs, u.settings.prefs);
    u.impressions = {}; // settings changed → start rotation fresh
    touch(u);
  }
  db.save();
  return { me: meView(u) };
});

route('DELETE', '/api/me', (req, res) => {
  const u = needUser(req);
  delete db.data.users[u.id];
  for (const [k, s] of Object.entries(db.data.sessions)) if (s.userId === u.id) delete db.data.sessions[k];
  db.save();
  res.setHeader('set-cookie', 'rm_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  return { ok: true };
});

// Pickers for Settings → Advanced preferences.
route('GET', '/api/lookup/themes', async (req, res, { query }) => {
  needUser(req); needKeys();
  const q = String(query.get('q') || '').trim();
  return { results: q.length < 2 ? [] : await tmdb.searchKeywords(q) };
});
route('GET', '/api/lookup/people', async (req, res, { query }) => {
  needUser(req); needKeys();
  const q = String(query.get('q') || '').trim();
  return { results: q.length < 2 ? [] : await tmdb.searchPeople(q) };
});

route('POST', '/api/me/reset', (req) => {
  const u = needUser(req);
  u.interactions = {}; u.impressions = {}; u.recs = null; u.onboarded = false;
  touch(u);
  return { me: meView(u) };
});

// ── onboarding

route('GET', '/api/onboarding/suggestions', async (req) => {
  needUser(req); needKeys();
  const lists = await Promise.allSettled([
    tmdb.topRated(1), tmdb.topRated(2), tmdb.topRated(3),
    ...[878, 27, 35, 16, 53, 10749, 28, 99, 14, 80].map((g) => tmdb.discover({ with_genres: g, sort_by: 'vote_average.desc', 'vote_count.gte': 1500 })),
  ]);
  const seen = new Set(); const items = [];
  const columns = lists.filter((r) => r.status === 'fulfilled').map((r) => r.value.results.slice());
  // Interleave sources so the grid spans many genres and eras.
  for (let i = 0; items.length < 72 && i < 40; i++) {
    for (const col of columns) {
      const m = col[i];
      if (m && m.poster_path && !seen.has(m.id)) { seen.add(m.id); items.push(rec.summary(m)); }
    }
  }
  return { items };
});

route('POST', '/api/onboarding', async (req, res, { body }) => {
  const u = needUser(req); needKeys();
  const ids = [...new Set((body.ids || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length < 5) throw new ApiError('Pick 5 movies you love', 400);
  const det = await tmdb.detailsMany(ids.slice(0, 10));
  for (const id of ids.slice(0, 10)) {
    const m = det.get(id); if (!m) continue;
    u.interactions[id] = { ...(u.interactions[id] || {}), seed: true, watched: true, notInterested: false, updatedAt: Date.now(), snap: snapshot(m) };
  }
  u.onboarded = true;
  u.version = (u.version || 0) + 1;
  profileCache.delete(u.id);
  db.save();
  const recs = await ensureRecs(u, { force: true });
  return { me: meView(u), recs: { builtAt: recs.builtAt } };
});

// ── recommendations

function withLiveFilter(u, r) {
  const inter = u.interactions || {};
  const rows = r.rows.map((row) => ({ ...row, items: row.items.filter((m) => !inter[m.id]) })).filter((row) => row.items.length);
  const watchlist = Object.entries(inter).filter(([, it]) => it.watchlist && it.rating == null)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .map(([id, it]) => ({ id: Number(id), ...it.snap }));
  if (watchlist.length) rows.splice(Math.min(2, rows.length), 0, { id: 'watchlist', kind: 'watchlist', title: 'Your watchlist', items: watchlist });
  const hero = r.hero && !inter[r.hero.id] ? r.hero : (rows[0] && rows[0].kind !== 'watchlist' ? rows[0].items.find((x) => x.backdrop_path) : null);
  return { builtAt: r.builtAt, hero, rows, tasteMix: r.tasteMix, stale: !!r.dirty };
}

route('GET', '/api/recs', async (req) => {
  const u = needUser(req); needKeys();
  if (!u.onboarded) throw new ApiError('Finish onboarding first', 409, 'NOT_ONBOARDED');
  const r = await ensureRecs(u);
  return withLiveFilter(u, r);
});

route('POST', '/api/recs/rebuild', async (req) => {
  const u = needUser(req); needKeys();
  const r = await ensureRecs(u, { force: true });
  return withLiveFilter(u, r);
});

route('GET', '/api/recs/progress', (req) => {
  const u = needUser(req);
  return { building: building.has(u.id), step: progress.get(u.id) || null };
});

// ── movies

route('GET', '/api/search', async (req, res, { query }) => {
  const u = needUser(req); needKeys();
  const q = String(query.get('q') || '').trim();
  if (!q) return { results: [], page: 1, total_pages: 0 };
  const page = Math.max(1, Math.min(50, Number(query.get('page')) || 1));
  const [data, P] = await Promise.all([tmdb.search(q, page), getProfile(u)]);
  const results = await rec.annotate(u, P, data.results);
  return { results, page: data.page, total_pages: data.total_pages };
});

route('GET', '/api/movie/:id', async (req, res, { params }) => {
  const u = needUser(req); needKeys();
  const id = validId(params.id);
  const [m, P] = await Promise.all([tmdb.details(id), getProfile(u)]);
  const imdb = m.imdb_id ? await Promise.race([omdb.byImdbId(m.imdb_id), new Promise((r) => setTimeout(() => r(omdb.cached(m.imdb_id) ?? null), 4000))]) : null;
  const s = rec.scoreMovie(m, P, { discovery: u.settings.discovery });
  return {
    movie: m,
    imdb,
    you: (u.interactions || {})[id] || null,
    match: P.liked.length ? rec.matchPercent(s.score, u.recs && u.recs.cal) : null,
    reasons: s.reasons,
    warnings: s.warnings,
  };
});

route('GET', '/api/movie/:id/more', async (req, res, { params }) => {
  const u = needUser(req); needKeys();
  const id = validId(params.id);
  const [list, P] = await Promise.all([tmdb.recommendations(id, 1).catch(() => ({ results: [] })), getProfile(u)]);
  const items = (await rec.annotate(u, P, list.results.filter((m) => m.poster_path), { filterSeen: true }))
    .filter((x) => !x.reject).sort((a, b) => (b.match || 0) - (a.match || 0)).slice(0, 16);
  return { items };
});

route('POST', '/api/movie/:id/rate', async (req, res, { params, body }) => {
  const u = needUser(req); needKeys();
  const id = validId(params.id);
  let rating = body.rating;
  if (rating !== null) {
    rating = Number(rating);
    if (!Number.isInteger(rating) || rating < 1 || rating > 10) throw new ApiError('Rating must be 1–10', 400);
  }
  const it = await upsertInteraction(u, id, { rating });
  return { you: it, interactions: compactInteractions(u) };
});

route('POST', '/api/movie/:id/status', async (req, res, { params, body }) => {
  const u = needUser(req); needKeys();
  const id = validId(params.id);
  const patch = {};
  for (const k of ['watched', 'watchlist', 'notInterested']) if (typeof body[k] === 'boolean') patch[k] = body[k];
  if (body.seed === false) patch.seed = false;
  if (patch.watched === false) patch.rating = null;
  const it = await upsertInteraction(u, id, patch);
  return { you: it, interactions: compactInteractions(u) };
});

route('GET', '/api/imdb', async (req, res, { query }) => {
  needUser(req);
  // Accepts IMDb ids (tt123) or TMDb ids (m:550) — the latter are resolved via cached TMDb details.
  const keys = String(query.get('ids') || '').split(',').filter((x) => /^(tt|m:)\d+$/.test(x)).slice(0, 60);
  if (!omdbKey()) return { ratings: {}, enabled: false };
  const map = {};
  await Promise.all(keys.map(async (k) => {
    if (k.startsWith('tt')) { map[k] = k; return; }
    try { const m = await tmdb.details(Number(k.slice(2))); map[k] = m.imdb_id; } catch { map[k] = null; }
  }));
  const found = await omdb.many(Object.values(map).filter(Boolean));
  const ratings = {};
  for (const k of keys) ratings[k] = map[k] ? found[map[k]] ?? null : null;
  return { ratings, enabled: true };
});

route('GET', '/api/library', async (req) => {
  const u = needUser(req);
  const items = Object.entries(u.interactions || {}).map(([id, it]) => {
    const m = tmdb.cachedDetails(id);
    return {
      id: Number(id), ...(it.snap || {}), imdb_id: (m && m.imdb_id) || (it.snap && it.snap.imdb_id) || null,
      vote_average: m ? m.vote_average : null,
      rating: it.rating ?? null, watched: !!it.watched, watchlist: !!it.watchlist, notInterested: !!it.notInterested, seed: !!it.seed, updatedAt: it.updatedAt,
    };
  }).sort((a, b) => b.updatedAt - a.updatedAt);
  return { items };
});

// Profile & stats: hours watched, rating habits, top genres/people, activity.
route('GET', '/api/stats', async (req) => {
  const u = needUser(req); needKeys();
  const entries = Object.entries(u.interactions || {});
  const det = await tmdb.detailsMany(entries.map(([id]) => Number(id)));
  const watched = [];
  let watchlist = 0; let hidden = 0;
  for (const [id, it] of entries) {
    if (it.watchlist && !it.watched && it.rating == null) watchlist++;
    if (it.notInterested) hidden++;
    if (!(it.watched || it.rating != null || it.seed)) continue;
    const m = det.get(Number(id)) || { id: Number(id), ...(it.snap || {}) };
    watched.push({ it, m });
  }
  const tally = (pairs) => {
    const map = new Map();
    for (const { key, name, extra, minutes } of pairs) {
      const e = map.get(key) || { name, count: 0, minutes: 0, ...extra };
      e.count++; e.minutes += minutes || 0; map.set(key, e);
    }
    return [...map.values()].sort((a, b) => b.count - a.count || b.minutes - a.minutes);
  };
  const rt = (m) => m.runtime || 0;
  const minutes = watched.reduce((a, { m }) => a + rt(m), 0);
  const rated = watched.filter(({ it }) => it.rating != null);
  const hist = Array(10).fill(0);
  rated.forEach(({ it }) => hist[it.rating - 1]++);
  const vsAudience = rated.filter(({ m }) => m.vote_average).map(({ it, m }) => it.rating - m.vote_average);
  const months = [];
  const now = new Date();
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push({ key: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, label: d.toLocaleString('en', { month: 'short' }), year: d.getFullYear(), count: 0, minutes: 0 });
  }
  for (const { it, m } of watched) {
    const d = new Date(it.watchedAt || it.updatedAt || u.createdAt);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const slot = months.find((x) => x.key === key);
    if (slot) { slot.count++; slot.minutes += rt(m); }
  }
  const card = ({ it, m }) => ({ id: m.id, title: m.title, year: m.year, poster_path: m.poster_path, runtime: m.runtime || null, rating: it.rating ?? null, seed: !!it.seed });
  const withRuntime = watched.filter(({ m }) => m.runtime);
  const withYear = watched.filter(({ m }) => Number(m.year));
  const by = (arr, f) => arr.slice().sort(f)[0];
  return {
    name: u.name, color: u.color, memberSince: u.createdAt,
    totals: {
      watched: watched.length, minutes, rated: rated.length,
      avgRating: rated.length ? rated.reduce((a, { it }) => a + it.rating, 0) / rated.length : null,
      avgRuntime: withRuntime.length ? Math.round(withRuntime.reduce((a, { m }) => a + m.runtime, 0) / withRuntime.length) : null,
      vsAudience: vsAudience.length ? vsAudience.reduce((a, b) => a + b, 0) / vsAudience.length : null,
      watchlist, hidden,
    },
    ratingHistogram: hist,
    genres: tally(watched.flatMap(({ m }) => (m.genres || []).map((g) => ({ key: g.id, name: g.name, minutes: rt(m) })))).slice(0, 8),
    directors: tally(watched.flatMap(({ m }) => (m.directors || []).map((p) => ({ key: p.id, name: p.name, extra: { profile_path: p.profile_path || null } })))).filter((x) => x.count > 1 || watched.length < 15).slice(0, 6),
    actors: tally(watched.flatMap(({ m }) => (m.cast || []).slice(0, 6).map((p) => ({ key: p.id, name: p.name, extra: { profile_path: p.profile_path || null } })))).filter((x) => x.count > 1 || watched.length < 15).slice(0, 6),
    decades: tally(withYear.map(({ m }) => { const d = Math.floor(Number(m.year) / 10) * 10; return { key: d, name: `${d}s`, minutes: rt(m) }; })).sort((a, b) => a.name.localeCompare(b.name)),
    languages: tally(watched.filter(({ m }) => m.original_language).map(({ m }) => ({ key: m.original_language, name: m.original_language, minutes: rt(m) }))).slice(0, 6),
    months,
    highlights: {
      topRated: rated.slice().sort((a, b) => b.it.rating - a.it.rating || (b.it.updatedAt - a.it.updatedAt)).slice(0, 8).map(card),
      favorites: watched.filter(({ it }) => it.seed).map(card),
      recent: watched.slice().sort((a, b) => (b.it.watchedAt || b.it.updatedAt) - (a.it.watchedAt || a.it.updatedAt)).slice(0, 8).map(card),
      longest: withRuntime.length ? card(by(withRuntime, (a, b) => b.m.runtime - a.m.runtime)) : null,
      shortest: withRuntime.length ? card(by(withRuntime, (a, b) => a.m.runtime - b.m.runtime)) : null,
      oldest: withYear.length ? card(by(withYear, (a, b) => a.m.year - b.m.year)) : null,
      newest: withYear.length ? card(by(withYear, (a, b) => b.m.year - a.m.year)) : null,
    },
  };
});

route('GET', '/api/taste', async (req) => {
  const u = needUser(req); needKeys();
  return rec.tasteReport(await getProfile(u));
});

// ───────────────────────────── static ─────────────────────────────

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

function serveStatic(req, res, pathname) {
  let p = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = path.join(PUBLIC_DIR, p);
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
  const ext = path.extname(file);
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300' });
  fs.createReadStream(file).pipe(res);
}

// ───────────────────────────── server ─────────────────────────────

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;
  try {
    if (!pathname.startsWith('/api/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
      return serveStatic(req, res, pathname);
    }
    // Basic CSRF protection: state-changing calls must come from this app's own origin.
    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) throw new ApiError('Cross-origin request blocked', 403);
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = pathname.match(r.re);
      if (!m) continue;
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = req.method === 'GET' ? {} : await readBody(req);
      const out = await r.handler(req, res, { params, query: url.searchParams, body });
      return send(res, 200, out);
    }
    throw new ApiError('Not found', 404);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[error]', req.method, pathname, err);
    send(res, status, { error: err.message || 'Server error', code: err.code });
  }
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log(`\n  🎬  Reelmind is running →  http://${shown}:${PORT}\n      data folder: ${DATA_DIR}\n`);
  if (!tmdbKey()) console.log('      First run: open the URL above and paste your TMDb + OMDb API keys.\n');
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flushAll(); process.exit(0); });
process.on('exit', () => { try { flushAll(); } catch { /* ignore */ } });
