'use strict';
/**
 * TMDb client: posters, metadata, credits, keywords, trailers and
 * candidate lists. Everything is cached on disk so rebuilding
 * recommendations is fast and light on the API.
 */
const { Cache } = require('./store');
const { ApiError, createLimiter, sleep } = require('./util');

const BASE = (process.env.TMDB_BASE || 'https://api.themoviedb.org/3').replace(/\/$/, '');
const IMAGE_BASE = process.env.TMDB_IMAGE_BASE || 'https://image.tmdb.org/t/p/';

const DAY = 86400e3;
const DETAILS_TTL = 21 * DAY;
const DETAILS_VERSION = 2; // bump when trimDetails gains fields, so old cache entries refresh
const LIST_TTL = 3 * DAY;
const SEARCH_TTL = 1 * DAY;

const movieCache = new Cache('cache-movies.json');
const listCache = new Cache('cache-lists.json', 10 * DAY);
const limiter = createLimiter(8);

// TMDb movie genre ids are stable; hardcoding saves a request.
const GENRES = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime',
  99: 'Documentary', 18: 'Drama', 10751: 'Family', 14: 'Fantasy', 36: 'History',
  27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance',
  878: 'Science Fiction', 10770: 'TV Movie', 53: 'Thriller', 10752: 'War', 37: 'Western',
};

let getKey = () => null;
function setKeyProvider(fn) { getKey = fn; }

const isBearer = (key) => /^eyJ/.test(key) && key.length > 60;

async function rawGet(pathname, params = {}, key = getKey()) {
  if (!key) throw new ApiError('TMDb API key is not configured', 412, 'NO_TMDB_KEY');
  const url = new URL(BASE + pathname);
  const headers = { accept: 'application/json' };
  if (isBearer(key)) headers.authorization = 'Bearer ' + key;
  else url.searchParams.set('api_key', key);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await limiter(() => fetch(url, { headers, signal: AbortSignal.timeout(15000) }));
      if (res.status === 429) { await sleep(800 * (attempt + 1)); continue; }
      if (res.status === 401) throw new ApiError('TMDb rejected the API key (401)', 401, 'BAD_TMDB_KEY');
      if (res.status === 404) throw new ApiError('Not found on TMDb', 404);
      if (!res.ok) throw new ApiError(`TMDb error ${res.status}`, 502);
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (err instanceof ApiError && err.status !== 502) throw err;
      await sleep(400 * (attempt + 1));
    }
  }
  throw lastErr instanceof ApiError ? lastErr : new ApiError(`Could not reach TMDb: ${lastErr && lastErr.message}`, 502);
}

function listKey(pathname, params) {
  const qs = Object.entries(params).filter(([, v]) => v !== undefined && v !== '').sort()
    .map(([k, v]) => `${k}=${v}`).join('&');
  return `${pathname}?${qs}`;
}

async function cachedList(pathname, params = {}, ttl = LIST_TTL) {
  const key = listKey(pathname, params);
  const hit = listCache.get(key, ttl);
  if (hit) return hit;
  const data = await rawGet(pathname, params);
  const out = {
    page: data.page || 1,
    total_pages: data.total_pages || 1,
    results: (data.results || []).filter((r) => !r.adult).map(trimListItem),
  };
  return listCache.set(key, out);
}

function year(date) { return date ? String(date).slice(0, 4) : ''; }

function trimListItem(r) {
  return {
    id: r.id,
    title: r.title || r.original_title,
    year: year(r.release_date),
    release_date: r.release_date || '',
    poster_path: r.poster_path || null,
    backdrop_path: r.backdrop_path || null,
    genre_ids: r.genre_ids || (r.genres || []).map((g) => g.id),
    vote_average: r.vote_average || 0,
    vote_count: r.vote_count || 0,
    popularity: r.popularity || 0,
    original_language: r.original_language || '',
    overview: r.overview || '',
  };
}

function pickTrailer(videos) {
  const list = (videos && videos.results) || [];
  const yt = list.filter((v) => v.site === 'YouTube');
  const rank = (v) => (v.type === 'Trailer' ? 0 : v.type === 'Teaser' ? 1 : 2) + (v.official ? 0 : 0.5) + (v.iso_639_1 === 'en' ? 0 : 0.25);
  yt.sort((a, b) => rank(a) - rank(b));
  return yt[0] ? { key: yt[0].key, name: yt[0].name } : null;
}

// ── Age ratings ──
// Certifications differ per country, so each is mapped to a minimum viewer age.
// Filters then work the same whether TMDb has a US, UK, Indian… rating.
const CERT_AGES = {
  US: { G: 0, PG: 8, 'PG-13': 13, R: 17, 'NC-17': 18 },
  GB: { U: 0, PG: 8, '12A': 12, 12: 12, 15: 15, 18: 18, R18: 18 },
  IN: { U: 0, UA: 12, 'U/A': 12, 'UA 7+': 7, 'UA 13+': 13, 'UA 16+': 16, 'U/A 7+': 7, 'U/A 13+': 13, 'U/A 16+': 16, A: 18, S: 18 },
  CA: { G: 0, PG: 8, '14A': 14, '18A': 18, R: 18 },
  AU: { G: 0, PG: 8, M: 15, 'MA15+': 15, 'R18+': 18 },
  IE: { G: 0, PG: 8, '12A': 12, '15A': 15, 16: 16, 18: 18 },
  DE: { 0: 0, 6: 6, 12: 12, 16: 16, 18: 18 },
  FR: { U: 0, TP: 0, 10: 10, 12: 12, 16: 16, 18: 18 },
  NL: { AL: 0, 6: 6, 9: 9, 12: 12, 14: 14, 16: 16, 18: 18 },
  BR: { L: 0, 10: 10, 12: 12, 14: 14, 16: 16, 18: 18 },
  KR: { All: 0, 12: 12, 15: 15, 18: 18, 'Restricted Screening': 18 },
  JP: { G: 0, PG12: 12, 'R15+': 15, 'R18+': 18 },
};
const CERT_ORDER = ['US', 'GB', 'IN', 'CA', 'AU', 'IE', 'DE', 'FR', 'NL', 'BR', 'KR', 'JP'];

function extractCertification(releaseDates) {
  const list = (releaseDates && releaseDates.results) || [];
  for (const country of CERT_ORDER) {
    const entry = list.find((r) => r.iso_3166_1 === country);
    if (!entry) continue;
    // Prefer theatrical (3) / digital (4) releases, then anything with a rating.
    const dates = (entry.release_dates || []).slice().sort((a, b) => ([3, 4].includes(a.type) ? 0 : 1) - ([3, 4].includes(b.type) ? 0 : 1));
    for (const r of dates) {
      const label = String(r.certification || '').trim();
      const age = CERT_AGES[country][label];
      if (label && age !== undefined) return { country, label, age };
    }
  }
  return null;
}

function trimDetails(d) {
  const crew = (d.credits && d.credits.crew) || [];
  const castList = (d.credits && d.credits.cast) || [];
  const uniq = (arr) => { const s = new Set(); return arr.filter((p) => (s.has(p.id) ? false : s.add(p.id))); };
  return {
    id: d.id,
    title: d.title || d.original_title,
    original_title: d.original_title,
    year: year(d.release_date),
    release_date: d.release_date || '',
    tagline: d.tagline || '',
    overview: d.overview || '',
    runtime: d.runtime || null,
    status: d.status,
    genres: (d.genres || []).map((g) => ({ id: g.id, name: g.name })),
    poster_path: d.poster_path || null,
    backdrop_path: d.backdrop_path || null,
    vote_average: d.vote_average || 0,
    vote_count: d.vote_count || 0,
    popularity: d.popularity || 0,
    original_language: d.original_language || '',
    spoken_languages: (d.spoken_languages || []).map((l) => l.english_name || l.name).slice(0, 3),
    countries: (d.production_countries || []).map((c) => c.iso_3166_1).slice(0, 3),
    imdb_id: d.imdb_id || (d.external_ids && d.external_ids.imdb_id) || null,
    adult: !!d.adult,
    collection: d.belongs_to_collection ? { id: d.belongs_to_collection.id, name: d.belongs_to_collection.name } : null,
    directors: uniq(crew.filter((c) => c.job === 'Director')).map((p) => ({ id: p.id, name: p.name, profile_path: p.profile_path || null })),
    writers: uniq(crew.filter((c) => ['Screenplay', 'Writer', 'Story', 'Novel'].includes(c.job))).slice(0, 4).map((p) => ({ id: p.id, name: p.name })),
    dop: uniq(crew.filter((c) => c.job === 'Director of Photography')).slice(0, 1).map((p) => ({ id: p.id, name: p.name })),
    composer: uniq(crew.filter((c) => c.job === 'Original Music Composer')).slice(0, 1).map((p) => ({ id: p.id, name: p.name })),
    cast: castList.slice(0, 14).map((p) => ({ id: p.id, name: p.name, character: p.character || '', profile_path: p.profile_path || null })),
    keywords: (((d.keywords && (d.keywords.keywords || d.keywords.results)) || [])).slice(0, 25).map((k) => ({ id: k.id, name: k.name })),
    companies: (d.production_companies || []).slice(0, 4).map((c) => ({ id: c.id, name: c.name })),
    trailer: pickTrailer(d.videos),
    certification: extractCertification(d.release_dates),
    v: DETAILS_VERSION,
  };
}

const inflight = new Map();

/** Full movie details (credits, keywords, trailer). Also seeds the recommendations cache. */
async function details(id, { maxAge = DETAILS_TTL } = {}) {
  id = Number(id);
  const hit = movieCache.get(String(id), maxAge);
  if (hit && hit.v === DETAILS_VERSION) return hit;
  if (inflight.has(id)) return inflight.get(id);
  const p = (async () => {
    try {
      const d = await rawGet(`/movie/${id}`, { append_to_response: 'credits,keywords,videos,recommendations,release_dates' });
      if (d.recommendations) {
        listCache.set(listKey(`/movie/${id}/recommendations`, { page: 1 }), {
          page: 1,
          total_pages: d.recommendations.total_pages || 1,
          results: (d.recommendations.results || []).filter((r) => !r.adult).map(trimListItem),
        });
      }
      return movieCache.set(String(id), trimDetails(d));
    } catch (err) {
      // Serve stale data if TMDb is unreachable.
      const stale = movieCache.peek(String(id));
      if (stale && err.status !== 401) return stale;
      throw err;
    } finally {
      inflight.delete(id);
    }
  })();
  inflight.set(id, p);
  return p;
}

/** Fetch many details; failures are skipped. Returns Map<id, details>. */
async function detailsMany(ids) {
  const out = new Map();
  await Promise.all([...new Set(ids.map(Number))].map(async (id) => {
    try { out.set(id, await details(id)); } catch (err) {
      if (err.code === 'BAD_TMDB_KEY' || err.code === 'NO_TMDB_KEY') throw err;
    }
  }));
  return out;
}

const cachedDetails = (id) => movieCache.peek(String(id));

async function searchKeywords(query) {
  const data = await rawGet('/search/keyword', { query: String(query).trim(), page: 1 });
  return (data.results || []).slice(0, 12).map((k) => ({ id: k.id, name: k.name }));
}
async function searchPeople(query) {
  const data = await rawGet('/search/person', { query: String(query).trim(), include_adult: false, page: 1 });
  return (data.results || []).slice(0, 10).map((p) => ({
    id: p.id, name: p.name, profile_path: p.profile_path || null, dept: p.known_for_department || '',
    known: (p.known_for || []).map((k) => k.title || k.name).filter(Boolean).slice(0, 2).join(', '),
  }));
}

const search = (query, page = 1) => cachedList('/search/movie', { query: String(query).trim(), include_adult: false, page }, SEARCH_TTL);
const recommendations = (id, page = 1) => cachedList(`/movie/${id}/recommendations`, { page });
const similar = (id, page = 1) => cachedList(`/movie/${id}/similar`, { page });
const topRated = (page = 1) => cachedList('/movie/top_rated', { page }, 7 * DAY);
const discover = (params) => cachedList('/discover/movie', { include_adult: false, include_video: false, ...params });

async function validateKey(key) {
  await rawGet('/configuration', {}, key);
  return true;
}

const img = (p, size = 'w500') => (p ? `${IMAGE_BASE}${size}${p}` : null);

module.exports = {
  GENRES, IMAGE_BASE, setKeyProvider, validateKey, details, detailsMany, cachedDetails,
  search, searchKeywords, searchPeople, recommendations, similar, topRated, discover, img,
};
