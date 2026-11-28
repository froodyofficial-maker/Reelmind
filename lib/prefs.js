'use strict';
/**
 * Explicit user preferences ("Advanced preferences" in Settings).
 *
 * Soft preferences (genres/themes/people you love) are injected into the taste profile.
 * Hard filters (things you never want, age ratings, years, runtime, minimum rating,
 * languages) remove movies everywhere recommendations are made.
 */
const tmdb = require('./tmdb');

const AGE_STEPS = [0, 8, 13, 16, 17, 18];

const DEFAULT_PREFS = Object.freeze({
  loveGenres: [], avoidGenres: [],
  loveThemes: [], avoidThemes: [],
  lovePeople: [], avoidPeople: [],
  minAge: null, maxAge: null, includeUnrated: true,
  yearFrom: null, yearTo: null,
  runtimeMin: null, runtimeMax: null,
  minRating: null,
  languageMode: 'any', languages: [],
  // Home page layout
  layout: Object.freeze({
    rowGenres: [],        // genres that get their own row, in order ([] = automatic from your taste)
    mixRow: false,        // add a row that mixes several genres together
    mixGenres: [],        // which genres go into the mix ([] = all your favourite genres)
    mixPosition: 'after', // 'top' (first row) or 'after' (after the genre rows)
    seedRows: true,       // "Because you loved…"
    directorRow: true,    // "From filmmakers you love"
    gemsRow: true,        // "Hidden gems"
  }),
});

const int = (x, lo, hi) => {
  if (x === null || x === undefined || x === '') return null;
  const n = Math.round(Number(x));
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : null;
};
const idList = (a, max = 30) => [...new Set((Array.isArray(a) ? a : []).map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, max);
const namedList = (a, max = 40, extra = []) => {
  const seen = new Set();
  return (Array.isArray(a) ? a : []).filter((x) => x && Number.isInteger(Number(x.id)) && !seen.has(Number(x.id)) && seen.add(Number(x.id)))
    .slice(0, max)
    .map((x) => {
      const o = { id: Number(x.id), name: String(x.name || '').slice(0, 80) };
      for (const k of extra) if (x[k] != null) o[k] = String(x[k]).slice(0, 120);
      return o;
    });
};

/** Validate/normalise a prefs object coming from the client. */
function sanitize(input = {}, current = DEFAULT_PREFS) {
  const p = { ...DEFAULT_PREFS, ...current };
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  const validGenre = (id) => Boolean(tmdb.GENRES[id]);
  if (has('loveGenres')) p.loveGenres = idList(input.loveGenres).filter(validGenre);
  if (has('avoidGenres')) p.avoidGenres = idList(input.avoidGenres).filter(validGenre);
  p.loveGenres = p.loveGenres.filter((g) => !p.avoidGenres.includes(g));
  if (has('loveThemes')) p.loveThemes = namedList(input.loveThemes);
  if (has('avoidThemes')) p.avoidThemes = namedList(input.avoidThemes);
  if (has('lovePeople')) p.lovePeople = namedList(input.lovePeople, 30, ['dept', 'profile_path']);
  if (has('avoidPeople')) p.avoidPeople = namedList(input.avoidPeople, 30, ['dept', 'profile_path']);
  if (has('minAge')) p.minAge = int(input.minAge, 0, 18);
  if (has('maxAge')) p.maxAge = int(input.maxAge, 0, 18);
  if (p.minAge != null && p.maxAge != null && p.minAge > p.maxAge) [p.minAge, p.maxAge] = [p.maxAge, p.minAge];
  if (has('includeUnrated')) p.includeUnrated = input.includeUnrated !== false;
  const thisYear = new Date().getFullYear();
  if (has('yearFrom')) p.yearFrom = int(input.yearFrom, 1900, thisYear);
  if (has('yearTo')) p.yearTo = int(input.yearTo, 1900, thisYear);
  if (p.yearFrom && p.yearTo && p.yearFrom > p.yearTo) [p.yearFrom, p.yearTo] = [p.yearTo, p.yearFrom];
  if (has('runtimeMin')) p.runtimeMin = int(input.runtimeMin, 0, 400);
  if (has('runtimeMax')) p.runtimeMax = int(input.runtimeMax, 0, 400);
  if (has('minRating')) { const r = Number(input.minRating); p.minRating = input.minRating == null || input.minRating === '' || !Number.isFinite(r) ? null : Math.max(0, Math.min(9.5, r)); }
  if (has('languageMode')) p.languageMode = ['any', 'prefer', 'only'].includes(input.languageMode) ? input.languageMode : 'any';
  if (has('layout') && input.layout && typeof input.layout === 'object') {
    const L = { ...DEFAULT_PREFS.layout, ...(current.layout || {}) };
    const li = input.layout; const lhas = (k) => Object.prototype.hasOwnProperty.call(li, k);
    if (lhas('rowGenres')) L.rowGenres = idList(li.rowGenres, 10).filter(validGenre);
    if (lhas('mixGenres')) L.mixGenres = idList(li.mixGenres, 10).filter(validGenre);
    if (lhas('mixPosition')) L.mixPosition = li.mixPosition === 'top' ? 'top' : 'after';
    for (const k of ['mixRow', 'seedRows', 'directorRow', 'gemsRow']) if (lhas(k)) L[k] = li[k] === true;
    p.layout = L;
  }
  if (has('languages')) p.languages = [...new Set((Array.isArray(input.languages) ? input.languages : []).map(String).filter((l) => /^[a-z]{2}$/.test(l)))].slice(0, 12);
  return p;
}

const get = (user) => {
  const saved = (user.settings && user.settings.prefs) || {};
  return { ...DEFAULT_PREFS, ...saved, layout: { ...DEFAULT_PREFS.layout, ...(saved.layout || {}) } };
};

const genreIds = (m) => (m.genres ? m.genres.map((g) => g.id) : m.genre_ids || []);

/**
 * Returns a human-readable reason if the movie breaks a hard filter, else null.
 * Works on list items too: checks needing data the item lacks are skipped.
 */
function hardFilter(m, p) {
  if (!p) return null;
  const gs = genreIds(m);
  const badG = p.avoidGenres.find((g) => gs.includes(g));
  if (badG) return `${tmdb.GENRES[badG]} is on your never-show list`;
  if (m.keywords && p.avoidThemes.length) {
    const ids = new Set(m.keywords.map((k) => k.id));
    const t = p.avoidThemes.find((k) => ids.has(k.id));
    if (t) return `Contains "${t.name}", which you avoid`;
  }
  if ((m.cast || m.directors) && p.avoidPeople.length) {
    const ids = new Set([...(m.directors || []), ...(m.writers || []), ...(m.cast || []).slice(0, 10)].map((x) => x.id));
    const who = p.avoidPeople.find((x) => ids.has(x.id));
    if (who) return `Features ${who.name}, who you've blocked`;
  }
  if (m.certification !== undefined && (p.minAge != null || p.maxAge != null || !p.includeUnrated)) {
    const c = m.certification;
    if (!c) { if (!p.includeUnrated) return 'Has no age rating'; } else {
      if (p.minAge != null && c.age < p.minAge) return `Rated ${c.label} — below your age-rating range`;
      if (p.maxAge != null && c.age > p.maxAge) return `Rated ${c.label} — above your age-rating range`;
    }
  }
  const y = Number(m.year);
  if (y && p.yearFrom && y < p.yearFrom) return `Released before ${p.yearFrom}`;
  if (y && p.yearTo && y > p.yearTo) return `Released after ${p.yearTo}`;
  if (m.runtime && p.runtimeMax && m.runtime > p.runtimeMax) return `Longer than ${p.runtimeMax} min`;
  if (m.runtime && p.runtimeMin && m.runtime < p.runtimeMin) return `Shorter than ${p.runtimeMin} min`;
  if (p.minRating != null && (m.vote_count || 0) >= 20 && (m.vote_average || 0) < p.minRating) return `Rated below ${p.minRating}`;
  if (p.languageMode === 'only' && p.languages.length && m.original_language && !p.languages.includes(m.original_language)) return 'Not in your chosen languages';
  return null;
}

/** Translate hard filters into TMDb /discover parameters (server-side filtering). */
function discoverParams(p) {
  const out = {};
  if (p.yearFrom) out['primary_release_date.gte'] = `${p.yearFrom}-01-01`;
  if (p.yearTo) out['primary_release_date.lte'] = `${p.yearTo}-12-31`;
  if (p.runtimeMin) out['with_runtime.gte'] = p.runtimeMin;
  if (p.runtimeMax) out['with_runtime.lte'] = p.runtimeMax;
  if (p.minRating != null) out['vote_average.gte'] = p.minRating;
  if (p.languageMode === 'only' && p.languages.length === 1) out.with_original_language = p.languages[0];
  return out;
}

const isActive = (p) => Boolean(p.avoidGenres.length || p.avoidThemes.length || p.avoidPeople.length || p.minAge != null || p.maxAge != null
  || !p.includeUnrated || p.yearFrom || p.yearTo || p.runtimeMin || p.runtimeMax || p.minRating != null || (p.languageMode === 'only' && p.languages.length));

module.exports = { DEFAULT_PREFS, AGE_STEPS, sanitize, get, hardFilter, discoverParams, isActive };
