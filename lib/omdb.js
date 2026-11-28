'use strict';
/**
 * OMDb client for real IMDb ratings (plus Rotten Tomatoes / Metacritic when present).
 * The free OMDb tier allows 1,000 requests/day, so results are cached for a week
 * and ratings are only requested for movies that are actually on screen.
 */
const { Cache } = require('./store');
const { createLimiter } = require('./util');

const BASE = process.env.OMDB_BASE || 'https://www.omdbapi.com/';
const DAY = 86400e3;
const cache = new Cache('cache-imdb.json', 30 * DAY);
const limiter = createLimiter(4);
const inflight = new Map();

let getKey = () => null;
function setKeyProvider(fn) { getKey = fn; }

let limitHitAt = 0; // pause after "Request limit reached"

function trim(d) {
  const num = (s) => { const n = parseFloat(String(s || '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
  const rt = (d.Ratings || []).find((r) => r.Source === 'Rotten Tomatoes');
  return {
    rating: num(d.imdbRating),
    votes: num(d.imdbVotes),
    metascore: num(d.Metascore),
    rt: rt ? rt.Value : null,
    rated: d.Rated && d.Rated !== 'N/A' ? d.Rated : null,
    awards: d.Awards && d.Awards !== 'N/A' ? d.Awards : null,
  };
}

async function query(params, key) {
  const url = new URL(BASE);
  url.searchParams.set('apikey', key);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body };
}

async function byImdbId(imdbId) {
  if (!imdbId || !/^tt\d+$/.test(imdbId)) return null;
  const key = getKey();
  if (!key) return null;
  const hit = cache.get(imdbId, 7 * DAY);
  if (hit !== undefined) return hit;
  if (Date.now() - limitHitAt < 30 * 60e3) return cache.peek(imdbId) ?? null;
  if (inflight.has(imdbId)) return inflight.get(imdbId);
  const p = limiter(async () => {
    try {
      const { body } = await query({ i: imdbId }, key);
      if (body.Response === 'True') return cache.set(imdbId, trim(body));
      if (/limit/i.test(body.Error || '')) { limitHitAt = Date.now(); return cache.peek(imdbId) ?? null; }
      if (/invalid api key/i.test(body.Error || '')) return null;
      return cache.set(imdbId, null);
    } catch {
      return cache.peek(imdbId) ?? null;
    } finally {
      inflight.delete(imdbId);
    }
  });
  inflight.set(imdbId, p);
  return p;
}

async function many(ids) {
  const out = {};
  await Promise.all([...new Set(ids)].slice(0, 60).map(async (id) => { out[id] = await byImdbId(id); }));
  return out;
}

const cached = (imdbId) => cache.peek(imdbId);

async function validateKey(key) {
  const { status, body } = await query({ i: 'tt0111161' }, key);
  if (body.Response === 'True') return true;
  throw Object.assign(new Error(body.Error || `OMDb error ${status}`), { status: 400 });
}

module.exports = { setKeyProvider, byImdbId, many, cached, validateKey };
