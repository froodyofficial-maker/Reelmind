'use strict';
/**
 * Reelmind recommendation engine.
 *
 * 1. TASTE PROFILE  — every interaction becomes a signed signal (+1 = loved, -1 = hated).
 *    Signals are spread over each movie's features: genres, themes (TMDb keywords),
 *    directors, writers, cast, studios (a proxy for "style"), decade and language.
 *    Disliked signals are weighted more heavily than liked ones, so bad ratings bite.
 *
 * 2. CANDIDATES — pulled only from taste-driven sources: TMDb "recommendations" for
 *    the movies you love, per-genre acclaimed & under-seen discovery, your favourite
 *    directors, actors, themes and studios. No trending / popular / sponsored feeds.
 *
 * 3. SCORING — feature affinity + item-to-item similarity to movies you loved
 *    − similarity to movies you disliked + quality (Bayesian vote) − a mainstream
 *    penalty you control. Anything too close to what you dislike is dropped.
 *
 * 4. ROWS — a "Top picks" row that deliberately balances ALL the genres you like
 *    (weighted round-robin, not intersections), then one row per liked genre, plus
 *    "Because you loved…", "Filmmakers you love" and "Hidden gems".
 */
const tmdb = require('./tmdb');
const prefsLib = require('./prefs');
const { clamp } = require('./util');

const TYPE_W = { g: 1.0, k: 1.0, d: 1.5, w: 0.7, a: 0.8, c: 0.5, dec: 0.35, lang: 0.45 };
const SIM_W = { g: 1.0, k: 0.9, d: 2.0, w: 1.0, a: 0.7, c: 0.6, dec: 0.4, lang: 0.4 };
// When judging "is this like a movie you disliked?", the specifics matter (who made it,
// who's in it, what it's about) — not the broad genre, era or language it shares with
// plenty of movies you love.
const DISLIKE_SIM_W = { g: 0.3, k: 1.0, d: 2.2, w: 1.2, a: 0.9, c: 0.6, dec: 0.15, lang: 0.15 };
const BROAD = new Set(['g', 'dec', 'lang']);
// A single bad rating says little about a whole genre. Broad features only turn
// negative once several disliked movies agree (1 → 15%, 2 → 55%, 3+ → full weight).
const corroboration = (n) => (n <= 1 ? 0.15 : n === 2 ? 0.55 : 1);
const DISLIKE_MULT = 1.3;
const RECS_VERSION = 2; // bump when row layout/scoring changes so saved picks rebuild
const LANGS = {
  en: 'English', fr: 'French', es: 'Spanish', de: 'German', it: 'Italian', ja: 'Japanese', ko: 'Korean',
  zh: 'Chinese', cn: 'Cantonese', hi: 'Hindi', ru: 'Russian', pt: 'Portuguese', sv: 'Swedish', da: 'Danish',
  no: 'Norwegian', fa: 'Persian', tr: 'Turkish', pl: 'Polish', th: 'Thai', nl: 'Dutch', ta: 'Tamil', te: 'Telugu',
};

// ───────────────────────────── features ─────────────────────────────

const featCache = new WeakMap();
function featureList(m) {
  if (featCache.has(m)) return featCache.get(m);
  const f = [];
  const push = (t, id, name) => f.push({ key: `${t}:${id}`, t, id, name });
  if (m.genres) m.genres.forEach((g) => push('g', g.id, g.name));
  else (m.genre_ids || []).forEach((id) => push('g', id, tmdb.GENRES[id] || 'Other'));
  (m.keywords || []).slice(0, 20).forEach((k) => push('k', k.id, k.name));
  (m.directors || []).forEach((p) => push('d', p.id, p.name));
  (m.writers || []).slice(0, 3).forEach((p) => push('w', p.id, p.name));
  (m.cast || []).slice(0, 8).forEach((p) => push('a', p.id, p.name));
  (m.companies || []).slice(0, 3).forEach((c) => push('c', c.id, c.name));
  if (m.year) { const d = Math.floor(Number(m.year) / 10) * 10; push('dec', d, `${d}s`); }
  if (m.original_language) push('lang', m.original_language, LANGS[m.original_language] || m.original_language.toUpperCase());
  // de-dupe keys (e.g. same keyword twice)
  const seen = new Set();
  const out = f.filter((x) => (seen.has(x.key) ? false : seen.add(x.key)));
  featCache.set(m, out);
  return out;
}

function weightVector(fs, W) {
  const v = new Map();
  let total = 0;
  for (const f of fs) { const w = W[f.t] || 0.5; v.set(f.key, w); total += w; }
  return { v, total };
}

function similarity(a, b) {
  let inter = 0;
  const [small, big] = a.v.size < b.v.size ? [a, b] : [b, a];
  for (const [k, w] of small.v) if (big.v.has(k)) inter += w;
  const union = a.total + b.total - inter;
  return union > 0 ? inter / union : 0;
}
// Jaccard values are naturally small; ~0.22 already means "very alike".
const simScaled = (s) => clamp(s / 0.22, 0, 1);

// ───────────────────────────── signals ─────────────────────────────

/** Convert a user's interaction with a movie into a signed taste signal. */
function signal(it) {
  if (!it) return 0;
  if (it.notInterested) return -0.55;
  let s = 0;
  if (typeof it.rating === 'number') {
    const r = it.rating;
    s = r >= 6 ? (r - 6) / 4 : ((r - 6) / 4) * 1.15; // 10→+1, 8→+.5, 6→0, 4→-.58, 2→-1
    s = clamp(s, -1, 1);
    if (it.seed && r >= 8) s = Math.max(s, 0.9);
  } else if (it.seed) s = 1.0;
  else if (it.watchlist) s = 0.35;
  else if (it.watched) s = 0.15;
  // Gentle recency weighting: tastes drift, recent ratings count a bit more.
  const ageDays = (Date.now() - (it.updatedAt || Date.now())) / 86400e3;
  const recency = clamp(1 - ageDays / 1460, 0.65, 1);
  return s * recency;
}

// ───────────────────────────── profile ─────────────────────────────

/** Fold Settings → "Advanced preferences" into the learned profile. */
function applyExplicitPrefs(p, raw, aff) {
  const put = (t, id, name, value, kind) => {
    const key = `${t}:${id}`;
    let e = raw.get(key);
    if (!e) raw.set(key, (e = { key, t, id, name, pos: 0, neg: 0, n: 0, nNeg: 0, raw: 0, value: 0 }));
    if (kind === 'love') { e.value = Math.max(e.value || 0, value); e.pos = Math.max(e.pos, 1); }
    else { e.value = Math.min(e.value || 0, value); e.neg = Math.max(e.neg, 1); e.nNeg = Math.max(e.nNeg, 3); }
    e.explicit = kind;
    aff.set(key, e.value);
  };
  p.loveGenres.forEach((id) => put('g', id, tmdb.GENRES[id], 0.8, 'love'));
  p.avoidGenres.forEach((id) => put('g', id, tmdb.GENRES[id], -1, 'avoid'));
  p.loveThemes.forEach((k) => put('k', k.id, k.name, 0.9, 'love'));
  p.avoidThemes.forEach((k) => put('k', k.id, k.name, -1, 'avoid'));
  for (const x of p.lovePeople) {
    const primary = x.dept === 'Directing' ? 'd' : x.dept === 'Writing' ? 'w' : 'a';
    for (const t of ['d', 'w', 'a']) put(t, x.id, x.name, t === primary ? 0.95 : 0.5, 'love');
  }
  for (const x of p.avoidPeople) for (const t of ['d', 'w', 'a']) put(t, x.id, x.name, -1, 'avoid');
}

function buildProfile(user, detailsMap) {
  const raw = new Map();
  const liked = [];
  const disliked = [];
  let rated = 0; let ratingSum = 0;
  const signals = [];
  for (const [mid, it] of Object.entries(user.interactions || {})) {
    if (typeof it.rating === 'number') { rated++; ratingSum += it.rating; }
    const m = detailsMap.get(Number(mid));
    if (!m) continue;
    const s = signal(it);
    if (!s) continue;
    const fs = featureList(m);
    // TMDb lists a film's primary genre first; incidental tags at the end count less.
    let gi = 0;
    const fw = fs.map((f) => (f.t === 'g' ? [1, 0.85, 0.7, 0.55][Math.min(gi++, 3)] : 1));
    signals.push({ m, s, fs, fw });
    if (s >= 0.3) liked.push({ id: m.id, title: m.title, s, vec: weightVector(fs, SIM_W) });
    if (s < 0) disliked.push({ id: m.id, title: m.title, s: -s, fs });
  }
  const entry = (f) => {
    let e = raw.get(f.key);
    if (!e) raw.set(f.key, (e = { key: f.key, t: f.t, id: f.id, name: f.name, pos: 0, neg: 0, n: 0, nNeg: 0 }));
    return e;
  };
  // Pass 1 — positive evidence.
  for (const { s, fs, fw } of signals) {
    if (s <= 0) continue;
    fs.forEach((f, i) => { const e = entry(f); e.pos += s * fw[i]; e.n++; });
  }
  // A disliked movie's "fingerprint" is what set it apart from the movies you love:
  // features you've loved elsewhere (shared themes, cast, genre…) are left out, so
  // "movies like that one" means its specific director, cast and story elements.
  for (const D of disliked) {
    const own = D.fs.filter((f) => !(raw.get(f.key) && raw.get(f.key).pos >= 0.75));
    D.vec = weightVector(own.length ? own : D.fs, DISLIKE_SIM_W);
    delete D.fs;
  }
  // Pass 2 — negative evidence with "explaining away": when you dislike a movie, the
  // blame lands mostly on the features you *don't* already love. Hating a horror-thriller
  // teaches "less horror", not "less thriller" if your favourite films are thrillers.
  for (const { s, fs, fw } of signals) {
    if (s >= 0) continue;
    fs.forEach((f, i) => {
      const e = entry(f);
      const loved = clamp(e.pos, 0, 1); // ~one loved movie with this feature shields it
      const shield = f.t === 'g' ? 0.95 : 0.8; // genres you love are almost fully protected
      e.neg += -s * fw[i] * (1 - shield * Math.sqrt(loved));
      e.n++; e.nNeg++;
    });
  }

  // Per feature-type normalisation to [-1, 1]; sqrt flattens so secondary
  // genres/themes you like still register (key for multi-genre balance).
  const maxAbs = {};
  for (const e of raw.values()) {
    e.raw = e.pos - DISLIKE_MULT * e.neg * (BROAD.has(e.t) ? corroboration(e.nNeg) : 1);
    maxAbs[e.t] = Math.max(maxAbs[e.t] || 1, Math.abs(e.raw));
  }
  const aff = new Map();
  for (const e of raw.values()) {
    const x = e.raw / maxAbs[e.t];
    e.value = Math.sign(x) * Math.sqrt(Math.abs(x));
    // Single-movie actor/keyword matches are weak evidence; dampen a little.
    if ((e.t === 'k' || e.t === 'a' || e.t === 'c') && e.n === 1) e.value *= 0.75;
    aff.set(e.key, e.value);
  }

  const prefs = prefsLib.get(user);
  applyExplicitPrefs(prefs, raw, aff);

  const ofType = (t) => [...raw.values()].filter((e) => e.t === t).sort((a, b) => b.value - a.value);
  const genres = ofType('g');
  const likedGenres = genres.filter((g) => g.value > 0.18 && g.pos > 0).slice(0, 8);
  // Whole-genre exclusion needs repeated dislikes (or an explicit "never show").
  const dislikedGenres = genres.filter((g) => g.explicit === 'avoid' || (g.value < -0.35 && g.nNeg >= 3)).reverse();

  liked.sort((a, b) => b.s - a.s);
  return {
    aff, raw, liked, disliked, likedGenres, dislikedGenres, prefs,
    top: {
      directors: ofType('d').filter((e) => e.value > 0.25).slice(0, 6),
      actors: ofType('a').filter((e) => e.value > 0.3 && e.pos >= 0.8).slice(0, 6),
      keywords: ofType('k').filter((e) => e.value > 0.3).slice(0, 10),
      companies: ofType('c').filter((e) => e.value > 0.4 && e.pos >= 1.2).slice(0, 3),
      badKeywords: ofType('k').filter((e) => e.value < -0.45).reverse().slice(0, 6),
    },
    ofType,
    stats: { interactions: Object.keys(user.interactions || {}).length, rated, avgRating: rated ? ratingSum / rated : null },
  };
}

// ───────────────────────────── scoring ─────────────────────────────

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const topSum = (a, n) => a.filter((x) => x > 0).sort((x, y) => y - x).slice(0, n).reduce((x, y) => x + y, 0);
const negSum = (a) => a.filter((x) => x < 0).reduce((x, y) => x + y, 0);
const extreme = (a) => { if (!a.length) return 0; const mx = Math.max(...a); const mn = Math.min(...a); return Math.abs(mn) > mx ? mn : mx; };

function bayes(m) {
  const v = m.vote_count || 0; const R = m.vote_average || 0;
  return (v * R + 250 * 6.3) / (v + 250);
}

/**
 * Score a movie (full details or list item) against the profile.
 * ctx: { discovery: 0..1, sources: Map(id → [{seedId, s, title}]), impressions }
 */
function scoreMovie(m, P, ctx = {}) {
  const fs = featureList(m);
  const byT = {};
  for (const f of fs) (byT[f.t] ||= []).push({ f, v: P.aff.get(f.key) || 0 });
  const vals = (t) => (byT[t] || []).map((x) => x.v);

  const comp = {};
  const gv = vals('g');
  comp.g = gv.length ? 0.55 * Math.max(0, ...gv) + 0.45 * avg(gv) + 0.7 * Math.min(0, ...gv) : 0;
  comp.k = clamp(topSum(vals('k'), 4) * 0.42 + negSum(vals('k')) * 0.45, -1.4, 1.4);
  comp.d = extreme(vals('d'));
  comp.w = extreme(vals('w'));
  comp.a = clamp(topSum(vals('a'), 3) * 0.5 + negSum(vals('a')) * 0.4, -1, 1.2);
  comp.c = extreme(vals('c'));
  comp.dec = extreme(vals('dec'));
  comp.lang = extreme(vals('lang'));
  let base = 0;
  for (const t of Object.keys(comp)) base += (TYPE_W[t] || 0) * comp[t];

  // Item-to-item similarity (only meaningful with full details).
  let likeSim = 0; let likeBest = null; let dislikeSim = 0; let dislikeBest = null;
  if (m.keywords || m.cast) {
    const vec = weightVector(fs, SIM_W);
    const dvec = weightVector(fs, DISLIKE_SIM_W);
    for (const L of P.liked) { const s = simScaled(similarity(vec, L.vec)) * L.s; if (s > likeSim) { likeSim = s; likeBest = L; } }
    for (const D of P.disliked) { const s = simScaled(similarity(dvec, D.vec)) * D.s; if (s > dislikeSim) { dislikeSim = s; dislikeBest = D; } }
  }

  // Collaborative signal: TMDb says people who liked your favourites liked this.
  const src = (ctx.sources && ctx.sources.get(m.id)) || [];
  const seedHits = src.filter((x) => x.seedId);
  const srcBoost = Math.min(0.9, seedHits.reduce((a, x) => a + 0.28 * x.s, 0));

  const b = bayes(m);
  const quality = (b - 6.6) * 0.45;
  const d = ctx.discovery ?? 0.5;
  const vc = m.vote_count || 0;
  const mainstream = d * Math.max(0, Math.log10(vc + 1) - 3.0) * 0.8;
  const gem = vc < 1500 && b > 6.6 ? d * 0.15 : 0;
  const fatigue = Math.min(0.25, ((ctx.impressions && ctx.impressions[m.id]) || 0) * 0.03);

  const p = ctx.prefs || P.prefs;
  const langBoost = p && p.languageMode === 'prefer' && p.languages.includes(m.original_language) ? 0.35 : 0;

  const score = base + 1.1 * likeSim + srcBoost + quality + gem + langBoost - 1.6 * dislikeSim - mainstream - fatigue;

  const blocked = prefsLib.hardFilter(m, p);
  const reject = Boolean(blocked) || comp.g < -0.45 || (dislikeSim > 0.4 && dislikeSim > likeSim) || score < -0.2;

  // Human-readable reasons.
  const reasons = [];
  const bestSeed = seedHits.sort((a, b2) => b2.s - a.s)[0];
  if (bestSeed && bestSeed.s >= 0.5) reasons.push(`Because you loved ${bestSeed.title}`);
  else if (likeBest && likeSim > 0.45) reasons.push(`Similar to ${likeBest.title}`);
  const pick = (t, thr) => (byT[t] || []).filter((x) => x.v > thr).sort((a, b2) => b2.v - a.v);
  const dir = pick('d', 0.25)[0];
  if (dir) reasons.push(`Directed by ${dir.f.name}`);
  const act = pick('a', 0.3)[0];
  if (act) reasons.push(`Stars ${act.f.name}`);
  const kws = pick('k', 0.25).slice(0, 2).map((x) => x.f.name);
  if (kws.length) reasons.push(`Themes you like: ${kws.join(', ')}`);
  const gen = pick('g', 0.2)[0];
  if (gen && reasons.length < 2) reasons.push(`Fits your love of ${gen.f.name}`);
  if (gem && reasons.length < 3) reasons.push('Under-seen gem');

  const warnings = [];
  if (blocked) warnings.push(blocked);
  if (dislikeBest && dislikeSim > 0.25) warnings.push(`A bit like ${dislikeBest.title}, which you didn't enjoy`);
  const badG = (byT.g || []).filter((x) => x.v < -0.3).map((x) => x.f.name);
  if (badG.length && !blocked) warnings.push(`${badG.join(', ')} isn't usually your thing`);

  const shown = warnings.length ? reasons.filter((r) => !r.startsWith('Fits your love')) : reasons;
  return { score, reject, blocked, reasons: shown.slice(0, 3), warnings, likeSim, dislikeSim, comp };
}

/**
 * Map an internal score to a friendly "match %". Calibrated against the user's own
 * candidate distribution (median pick ≈ 75%, top 5% ≈ 96%) so it means the same
 * thing regardless of how much data the profile has.
 */
const DEFAULT_CAL = { p50: 1.2, p95: 2.4 };
function matchPercent(score, cal = DEFAULT_CAL) {
  const spread = Math.max(0.3, cal.p95 - cal.p50);
  const z = (score - cal.p50) / spread;
  return Math.round(clamp(100 / (1 + Math.exp(-(1.1 + 2.1 * z))), 20, 99));
}

// ───────────────────────────── candidates ─────────────────────────────

async function gatherCandidates(P, user, exclude) {
  const pool = new Map();
  const sources = new Map();
  const minVotes = user.settings.minVotes ?? 100;
  const p = P.prefs;
  const add = (items, src) => {
    for (const it of items || []) {
      if (!it || exclude.has(it.id) || !it.poster_path) continue;
      if (prefsLib.hardFilter(it, p)) continue;
      if (!it.release_date || it.release_date > new Date().toISOString().slice(0, 10)) continue;
      if ((it.vote_count || 0) < Math.min(minVotes, 40)) continue;
      if (!pool.has(it.id)) pool.set(it.id, it);
      if (!sources.has(it.id)) sources.set(it.id, []);
      sources.get(it.id).push(src);
    }
  };

  const without_genres = P.dislikedGenres.map((g) => g.id).join(',') || undefined;
  const without_keywords = [...new Set([...P.top.badKeywords.map((k) => k.id), ...p.avoidThemes.map((k) => k.id)])].join('|') || undefined;
  const F = prefsLib.discoverParams(p); // year / runtime / rating / language filters, applied by TMDb
  const discover = (params) => tmdb.discover({ without_genres, ...params, ...F });
  const jobs = [];
  const safe = (pr, src) => jobs.push(pr.then((r) => add(r.results, src)).catch(() => {}));

  // 1) Collaborative: TMDb recommendations for the movies you love most.
  const seeds = P.liked.slice(0, 10);
  seeds.forEach((L, i) => {
    const src = { seedId: L.id, title: L.title, s: L.s };
    safe(tmdb.recommendations(L.id, 1), src);
    if (i < 4) safe(tmdb.recommendations(L.id, 2), src);
    if (i < 3) safe(tmdb.similar(L.id, 1), { ...src, s: L.s * 0.5 });
  });

  // 2) Every genre you like gets its own discovery pass (acclaimed + under-seen),
  //    so multi-genre tastes are represented independently.
  const rot = Math.floor(Date.now() / 86400e3); // rotate pages daily for freshness
  P.likedGenres.slice(0, 7).concat(layoutGenres(P).filter((g) => !P.likedGenres.slice(0, 7).some((x) => x.id === g.id))).forEach((g, i) => {
    const common = { with_genres: g.id, without_keywords, sort_by: 'vote_average.desc' };
    safe(discover({ ...common, 'vote_count.gte': Math.max(minVotes, 600), page: 1 + ((rot + i) % 3) }), { genre: g.id });
    safe(discover({ ...common, 'vote_count.gte': Math.max(minVotes, 60), 'vote_count.lte': 2500, page: 1 + ((rot + i) % 2) }), { genre: g.id, gem: true });
    // Pair each genre with your strongest themes for more "you"-flavoured picks.
    const kw = P.top.keywords.slice(0, 5).map((k) => k.id).join('|');
    if (kw && i < 4) safe(discover({ ...common, with_keywords: kw, 'vote_count.gte': Math.max(minVotes, 80), page: 1 }), { genre: g.id, kw: true });
  });

  // 3) People and studios you love.
  P.top.directors.slice(0, 4).forEach((x) => safe(discover({ with_crew: x.id, sort_by: 'vote_average.desc', 'vote_count.gte': Math.min(minVotes, 50) }), { person: x.id }));
  P.top.actors.slice(0, 3).forEach((x) => safe(discover({ with_cast: x.id, sort_by: 'vote_average.desc', 'vote_count.gte': Math.max(minVotes, 150) }), { person: x.id }));
  P.top.companies.slice(0, 2).forEach((c) => safe(discover({ with_companies: c.id, sort_by: 'vote_average.desc', 'vote_count.gte': Math.max(minVotes, 150) }), { company: c.id }));
  if (P.top.keywords.length) {
    const kw = P.top.keywords.slice(0, 6).map((k) => k.id).join('|');
    safe(discover({ with_keywords: kw, without_keywords, sort_by: 'vote_average.desc', 'vote_count.gte': Math.max(minVotes, 150) }), { kw: true });
  }
  // People you explicitly follow in Settings.
  p.lovePeople.slice(0, 6).forEach((x) => safe(discover({ [x.dept === 'Acting' || !x.dept ? 'with_cast' : 'with_crew']: x.id, sort_by: 'vote_average.desc', 'vote_count.gte': Math.min(minVotes, 50) }), { person: x.id }));
  // Several "only these languages": one extra discovery pass per language.
  if (p.languageMode !== 'any' && p.languages.length && !F.with_original_language) {
    p.languages.slice(0, 4).forEach((lang) => P.likedGenres.slice(0, 3).forEach((g) => safe(discover({ with_genres: g.id, with_original_language: lang, without_keywords, sort_by: 'vote_average.desc', 'vote_count.gte': Math.min(minVotes, 50) }), { genre: g.id })));
  }

  await Promise.all(jobs);
  return { pool, sources };
}

// ───────────────────────────── rows ─────────────────────────────

function summary(m, extra = {}) {
  return {
    id: m.id,
    title: m.title,
    year: m.year,
    poster_path: m.poster_path,
    backdrop_path: m.backdrop_path,
    genres: (m.genres ? m.genres.map((g) => g.name) : (m.genre_ids || []).map((id) => tmdb.GENRES[id])).filter(Boolean).slice(0, 3),
    vote_average: m.vote_average,
    vote_count: m.vote_count,
    imdb_id: m.imdb_id || null,
    runtime: m.runtime || null,
    overview: m.overview,
    tagline: m.tagline || '',
    directors: (m.directors || []).map((d) => d.name).slice(0, 2),
    trailer: m.trailer || null,
    certification: m.certification ? m.certification.label : null,
    ...extra,
  };
}

/** Genres the user explicitly asked for in Settings → Home layout (rows + mix). */
function layoutGenres(P) {
  const L = P.prefs.layout;
  const ids = [...new Set([...L.rowGenres, ...(L.mixRow ? L.mixGenres : [])])];
  return ids.filter((id) => !P.prefs.avoidGenres.includes(id)).map((id) => ({ id, name: tmdb.GENRES[id], value: Math.max(0.3, P.aff.get(`g:${id}`) || 0) }));
}

/**
 * A row that blends several genres: a weighted round-robin so every genre in the
 * mix gets its share (proportional to how much you like it, with a floor).
 */
function balancedMix(scored, P, size, genres) {
  const ids = new Set(genres.map((g) => g.id));
  const buckets = new Map(genres.map((g) => [g.id, []]));
  for (const s of scored) {
    let best = null; let bestV = -1;
    for (const g of s.m.genres || []) {
      if (!ids.has(g.id)) continue;
      // Movies fitting several genres go to the one you like *least* of those, so
      // smaller tastes aren't swallowed by your biggest genre.
      const pref = 1.5 - (P.aff.get(`g:${g.id}`) || 0) + Math.random() * 0.1;
      if (pref > bestV) { bestV = pref; best = g.id; }
    }
    if (best != null) buckets.get(best).push(s);
  }
  const weights = new Map(genres.map((g) => [g.id, 0.45 + Math.max(0, g.value)]));
  const taken = new Map(genres.map((g) => [g.id, 0]));
  const out = []; const used = new Set();
  while (out.length < size) {
    let pickKey = null; let pickRatio = Infinity;
    for (const [k, list] of buckets) {
      if (!list.some((s) => !used.has(s.m.id))) continue;
      const ratio = (taken.get(k) + 1) / weights.get(k);
      if (ratio < pickRatio) { pickRatio = ratio; pickKey = k; }
    }
    if (pickKey == null) break;
    const next = buckets.get(pickKey).find((s) => !used.has(s.m.id));
    used.add(next.m.id); taken.set(pickKey, taken.get(pickKey) + 1);
    out.push(next);
  }
  return out;
}

const joinNames = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}` : names[0] || '');

/**
 * Home page rows, following Settings → Home layout:
 *   1. one section per genre (automatic from your taste, or the genres you chose, in your order)
 *   2. an optional mixed row of the genres you picked (first, or after the genre rows)
 *   3. optional extras: "Because you loved…", "From filmmakers you love", "Hidden gems"
 */
function assembleRows(scored, P, ctx) {
  const L = P.prefs.layout;
  const toItem = (s) => summary(s.m, { match: matchPercent(s.score, ctx.cal), reasons: s.reasons });
  // Don't pad rows with weak matches when there are enough strong ones.
  const strong = scored.filter((s) => matchPercent(s.score, ctx.cal) >= 55);
  if (strong.length >= 40) scored = strong;
  const rows = [];

  // 1) Genre sections. Each movie appears in only one genre row where possible, so
  //    the sections feel distinct (a horror-comedy shows up once, not twice).
  const auto = !L.rowGenres.length;
  const genreList = auto
    ? P.likedGenres.filter((g) => g.value >= 0.3).slice(0, 6)
    : L.rowGenres.filter((id) => !P.prefs.avoidGenres.includes(id)).map((id) => ({ id, name: tmdb.GENRES[id] }));
  const inRow = new Set();
  for (const g of genreList) {
    const inG = scored.filter((s) => (s.m.genres || []).some((x) => x.id === g.id));
    const fresh = inG.filter((s) => !inRow.has(s.m.id));
    const list = (fresh.length >= 10 ? fresh : inG).slice(0, 20);
    if (list.length < (auto ? 8 : 3)) continue;
    list.forEach((s) => inRow.add(s.m.id));
    rows.push({ id: `genre-${g.id}`, kind: 'genre', genreId: g.id, title: g.name, subtitle: `Your ${g.name.toLowerCase()} picks`, items: list.map(toItem) });
  }

  // 2) Optional mixed row.
  if (L.mixRow) {
    const mixGenres = L.mixGenres.length
      ? L.mixGenres.filter((id) => !P.prefs.avoidGenres.includes(id)).map((id) => ({ id, name: tmdb.GENRES[id], value: P.aff.get(`g:${id}`) || 0.3 }))
      : P.likedGenres.slice(0, 6);
    const mix = balancedMix(scored, P, 30, mixGenres);
    if (mix.length >= 4) {
      const row = { id: 'mix', kind: 'mix', title: 'Your mix', subtitle: joinNames(mixGenres.map((g) => g.name)), items: mix.map(toItem) };
      if (L.mixPosition === 'top') rows.unshift(row); else rows.push(row);
    }
  }

  // Always have at least one row.
  if (!rows.length && scored.length) rows.push({ id: 'best', kind: 'mix', title: 'Top picks for you', items: scored.slice(0, 30).map(toItem) });

  // 3) Extras, after the sections.
  if (L.seedRows) {
    let n = 0;
    for (const Lk of P.liked.slice(0, 4)) {
      const list = scored.filter((s) => (ctx.sources.get(s.m.id) || []).some((x) => x.seedId === Lk.id)).slice(0, 18);
      if (list.length >= 6) { rows.push({ id: `seed-${Lk.id}`, kind: 'seed', title: `Because you loved ${Lk.title}`, items: list.map(toItem) }); n++; }
      if (n >= 2) break;
    }
  }
  if (L.directorRow) {
    const dirIds = new Set(P.top.directors.map((d) => d.id));
    const byDir = scored.filter((s) => (s.m.directors || []).some((d) => dirIds.has(d.id))).slice(0, 18);
    if (byDir.length >= 4) rows.push({ id: 'directors', kind: 'people', title: 'From filmmakers you love', subtitle: P.top.directors.slice(0, 3).map((d) => d.name).join(' · '), items: byDir.map(toItem) });
  }
  if (L.gemsRow) {
    const gems = scored.filter((s) => s.m.vote_count < 1800 && s.score > 0.6).slice(0, 18);
    if (gems.length >= 5) rows.push({ id: 'gems', kind: 'gems', title: 'Hidden gems', subtitle: 'Highly rated, rarely talked about', items: gems.map(toItem) });
  }
  return rows;
}

// ───────────────────────────── orchestration ─────────────────────────────

async function interactionDetails(user) {
  return tmdb.detailsMany(Object.keys(user.interactions || {}).map(Number));
}

async function profileFor(user) {
  const det = await interactionDetails(user);
  return buildProfile(user, det);
}

async function buildRecommendations(user, onProgress = () => {}) {
  const t0 = Date.now();
  onProgress('Reading your taste');
  const P = await profileFor(user);
  const exclude = new Set(Object.keys(user.interactions || {}).map(Number));
  const discovery = user.settings.discovery ?? 0.5;

  onProgress('Finding candidates');
  const { pool, sources } = await gatherCandidates(P, user, exclude);
  const ctx = { discovery, sources, impressions: user.impressions || {}, prefs: P.prefs };

  // Cheap prescore on list data, then fetch full details for the best slice.
  const pre = [...pool.values()].map((m) => ({ m, s: scoreMovie(m, P, ctx).score }));
  pre.sort((a, b) => b.s - a.s);
  // Age-rating / theme / people filters can only be checked on full details,
  // so look at a wider slice when they're active.
  const budget = prefsLib.isActive(P.prefs) ? 220 : 150;
  const chosen = new Set(pre.slice(0, budget).map((x) => x.m.id));
  for (const g of P.likedGenres.slice(0, 7).concat(layoutGenres(P))) {
    pre.filter((x) => x.m.genre_ids.includes(g.id)).slice(0, 22).forEach((x) => chosen.add(x.m.id));
  }

  onProgress('Analysing candidates');
  const det = await tmdb.detailsMany([...chosen]);
  const minVotes = user.settings.minVotes ?? 100;
  const scored = [];
  for (const m of det.values()) {
    if (m.adult || !m.poster_path || exclude.has(m.id)) continue;
    if ((m.vote_count || 0) < minVotes) continue;
    const r = scoreMovie(m, P, ctx);
    if (r.reject) continue;
    scored.push({ m, ...r });
  }
  scored.sort((a, b) => b.score - a.score);

  const q = (p) => (scored.length ? scored[Math.min(scored.length - 1, Math.floor(scored.length * p))].score : 0);
  const cal = scored.length >= 20 ? { p50: q(0.5), p95: q(0.05) } : DEFAULT_CAL;
  ctx.cal = cal;

  onProgress('Arranging your rows');
  const rows = assembleRows(scored, P, ctx);

  // Track impressions to gently rotate long-ignored picks out over time.
  user.impressions ||= {};
  for (const r of rows) for (const it of r.items.slice(0, 8)) user.impressions[it.id] = (user.impressions[it.id] || 0) + 1;

  // Hero = the single strongest pick (with artwork), not just the first of the mix.
  const heroS = scored.find((x) => x.m.backdrop_path);
  const hero = heroS ? summary(heroS.m, { match: matchPercent(heroS.score, cal), reasons: heroS.reasons }) : null;
  return {
    builtAt: Date.now(),
    ms: Date.now() - t0,
    hero,
    rows,
    tasteMix: P.likedGenres.slice(0, 6).map((g) => ({ id: g.id, name: g.name, value: +g.value.toFixed(3) })),
    candidates: scored.length,
    cal,
    v: RECS_VERSION,
  };
}

/** Score an arbitrary list for display (search results, "more like this"). */
async function annotate(user, P, movies, { filterSeen = false } = {}) {
  const ctx = { discovery: user.settings.discovery ?? 0.5, sources: new Map(), prefs: P.prefs };
  const cal = (user.recs && user.recs.cal) || DEFAULT_CAL;
  return movies
    .filter((m) => !filterSeen || !(user.interactions || {})[m.id])
    .map((m) => {
      const r = scoreMovie(m, P, ctx);
      return { ...summary(m), match: P.liked.length ? matchPercent(r.score, cal) : null, reasons: r.reasons, reject: r.reject, blocked: r.blocked };
    });
}

function tasteReport(P) {
  const pick = (arr, n) => arr.slice(0, n).map((e) => ({ id: e.id, name: e.name, value: +e.value.toFixed(3), loved: +e.pos.toFixed(2), disliked: +e.neg.toFixed(2) }));
  const all = (t) => P.ofType(t);
  return {
    genres: all('g').map((e) => ({ id: e.id, name: e.name, value: +e.value.toFixed(3) })),
    directors: pick(all('d').filter((e) => e.value > 0), 10),
    writers: pick(all('w').filter((e) => e.value > 0), 6),
    actors: pick(all('a').filter((e) => e.value > 0), 12),
    themes: pick(all('k').filter((e) => e.value > 0), 18),
    studios: pick(all('c').filter((e) => e.value > 0), 8),
    decades: pick(all('dec'), 8),
    languages: pick(all('lang'), 6),
    avoid: {
      genres: pick(all('g').filter((e) => e.explicit === 'avoid' || (e.value < -0.3 && e.nNeg >= 2)).reverse(), 6),
      themes: pick(all('k').filter((e) => e.value < -0.2).reverse(), 12),
      people: pick([...all('d'), ...all('a')].filter((e) => e.value < -0.3 && e.neg >= 0.9).sort((a, b) => a.value - b.value)
        .filter((e, i, arr) => arr.findIndex((x) => x.id === e.id) === i), 8),
    },
    stats: P.stats,
    likedCount: P.liked.length,
    dislikedCount: P.disliked.length,
  };
}

module.exports = { RECS_VERSION, buildRecommendations, profileFor, buildProfile, scoreMovie, matchPercent, annotate, tasteReport, summary, signal };
