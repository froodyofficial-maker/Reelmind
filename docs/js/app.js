/* Reelmind front-end — vanilla JS, no build step. */
(() => {
  'use strict';

  // ───────────────────────────── state & helpers ─────────────────────────────
  const S = {
    status: null,
    me: null,
    inter: {},        // movieId → { r, w, wl, ni, seed }
    imageBase: 'https://image.tmdb.org/t/p/',
    omdb: false,
    lastRecs: null,
    recsStale: false,
    view: null,
  };
  const app = document.getElementById('app');
  const $ = (sel, el = document) => el.querySelector(sel);
  const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const img = (p, size) => (p ? `${S.imageBase}${size}${p}` : '');
  const posterSet = (p) => (p ? `${img(p, 'w342')} 342w, ${img(p, 'w500')} 500w, ${img(p, 'w780')} 780w` : '');
  const fmtVotes = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'K' : String(n || 0));
  const fmtRuntime = (m) => (m ? `${Math.floor(m / 60)}h ${m % 60}m` : '');
  const ratingColor = (r) => `hsl(${Math.round(((r - 1) / 9) * 135)}, 72%, 60%)`;
  const RATING_WORDS = ['', 'Awful', 'Terrible', 'Bad', 'Poor', 'Meh', 'Okay', 'Good', 'Great', 'Amazing', 'Masterpiece'];
  const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

  // On GitHub Pages the whole engine runs in this browser (window.ReelmindLocal);
  // locally it talks to the Node server over HTTP. Both return the same JSON.
  const WEB = !!window.ReelmindLocal;
  async function api(path, { method = 'GET', body } = {}) {
    let res; let data = {};
    if (WEB) {
      const out = await window.ReelmindLocal.request(method, path, body);
      res = { ok: out.status < 400, status: out.status }; data = out.data || {};
    } else {
      res = await fetch(path, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
      });
      try { data = await res.json(); } catch { /* empty */ }
    }
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status; err.code = data.code;
      if (res.status === 401 && !path.startsWith('/api/login')) { S.me = null; go('#/profiles'); }
      if (data.code === 'NO_TMDB_KEY' || data.code === 'BAD_TMDB_KEY') go('#/setup');
      throw err;
    }
    return data;
  }

  function toast(msg, { err = false, action, onAction, ms = 3600 } = {}) {
    const el = document.createElement('div');
    el.className = 'toast' + (err ? ' err' : '');
    el.innerHTML = `<span>${esc(msg)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}`;
    if (action) el.querySelector('button').onclick = () => { el.remove(); onAction && onAction(); };
    $('#toasts').appendChild(el);
    setTimeout(() => { el.style.transition = 'opacity .3s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 300); }, ms);
  }

  const icons = {
    plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg>',
    eye: '<svg viewBox="0 0 24 24"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="2"/></svg>',
    play: '<svg viewBox="0 0 24 24"><path d="M7 4.5v15l13-7.5z" fill="currentColor"/></svg>',
    info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2"/><path d="M12 11v6M12 7.5v.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
    left: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    right: '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" fill="none" stroke="currentColor" stroke-width="2"/><path d="M20 20l-4-4" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
    refresh: '<svg viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  };

  // Fade posters in once loaded; show placeholder text if an image fails.
  document.addEventListener('load', (e) => { if (e.target.tagName === 'IMG') e.target.classList.add('loaded'); }, true);
  document.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.style.display = 'none'; }, true);

  // ───────────────────────────── IMDb lazy ratings ─────────────────────────────
  const imdbCache = new Map();
  const imdbQueue = new Set();
  const flushImdb = debounce(async () => {
    const ids = [...imdbQueue].filter((k) => !imdbCache.has(k)).slice(0, 40);
    imdbQueue.clear();
    if (!ids.length) return;
    try {
      const { ratings } = await api('/api/imdb?ids=' + encodeURIComponent(ids.join(',')));
      for (const id of ids) imdbCache.set(id, ratings[id] || null);
    } catch { for (const id of ids) imdbCache.set(id, null); }
    ids.forEach(paintImdb);
  }, 120);
  const io = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      io.unobserve(e.target);
      const key = e.target.dataset.imdb;
      if (imdbCache.has(key)) paintImdb(key); else { imdbQueue.add(key); flushImdb(); }
    }
  }, { rootMargin: '300px' }) : null;

  function paintImdb(key) {
    const r = imdbCache.get(key);
    for (const el of $$(`.imdb[data-imdb="${CSS.escape(key)}"]`)) {
      if (r && r.rating) { el.className = 'imdb'; el.innerHTML = `<i>IMDb</i>${r.rating.toFixed(1)}`; el.title = `IMDb ${r.rating}/10 · ${fmtVotes(r.votes)} votes`; }
      else if (el.dataset.tmdb && +el.dataset.tmdb > 0) { el.className = 'imdb tmdb'; el.innerHTML = `<i>TMDb</i>${(+el.dataset.tmdb).toFixed(1)}`; }
      else el.remove();
    }
  }
  function watchImdb(root = document) {
    for (const el of $$('.imdb.pending[data-imdb]', root)) {
      if (!S.omdb) { imdbCache.set(el.dataset.imdb, null); paintImdb(el.dataset.imdb); continue; }
      if (imdbCache.has(el.dataset.imdb)) paintImdb(el.dataset.imdb);
      else if (io) io.observe(el); else { imdbQueue.add(el.dataset.imdb); flushImdb(); }
    }
  }

  // ───────────────────────────── cards ─────────────────────────────
  function youBadge(id) {
    const it = S.inter[id];
    if (!it) return '';
    if (it.r != null) return `<span class="you-t" style="color:${ratingColor(it.r)}">★ ${it.r} yours</span>`;
    if (it.ni) return '<span class="you-t ni">Hidden</span>';
    if (it.seed) return '<span class="you-t">♥ Favorite</span>';
    if (it.w) return '<span class="you-t">Watched</span>';
    if (it.wl) return '<span class="you-t">On watchlist</span>';
    return '';
  }

  function card(m, { quick = true, match = true } = {}) {
    const key = m.imdb_id || `m:${m.id}`;
    const it = S.inter[m.id];
    const sub = [m.year, (m.genres || []).slice(0, 2).join(', ')].filter(Boolean).join(' · ');
    return `
    <article class="card" data-id="${m.id}" tabindex="0" aria-label="${esc(m.title)}">
      <div class="poster">
        <div class="ph">${esc(m.title)}</div>
        ${m.poster_path ? `<img loading="lazy" alt="" src="${img(m.poster_path, 'w342')}" srcset="${posterSet(m.poster_path)}" sizes="(max-width: 600px) 34vw, 200px">` : ''}
        ${quick ? `<div class="quick">
          <button type="button" data-q="watchlist" title="${it && it.wl ? 'Remove from watchlist' : 'Add to watchlist'}" aria-label="Watchlist">${it && it.wl ? icons.check : icons.plus}</button>
          <button type="button" data-q="seen" title="Seen it — rate it" aria-label="Seen it">${icons.eye}</button>
          <button type="button" data-q="ni" title="Not interested" aria-label="Not interested">${icons.x}</button>
        </div>` : ''}
      </div>
      <div class="card-meta">
        <div class="card-title">${esc(m.title)}</div>
        <div class="card-sub">${esc(sub)}</div>
        <div class="card-stats">
          <span class="imdb pending" data-imdb="${esc(key)}" data-tmdb="${m.vote_average || 0}"></span>
          ${match && m.match && !it ? `<span class="match-t">${m.match}% match</span>` : ''}
          <span class="you-slot">${youBadge(m.id)}</span>
        </div>
      </div>
    </article>`;
  }

  function refreshCardBadges(id) {
    for (const c of $$(`.card[data-id="${id}"]`)) {
      const slot = $('.you-slot', c); if (slot) slot.innerHTML = youBadge(id);
      const it = S.inter[id];
      const wl = $('[data-q="watchlist"]', c); if (wl) wl.innerHTML = it && it.wl ? icons.check : icons.plus;
      if (it) $('.match-t', c)?.remove();
    }
  }

  function rowHTML(row) {
    return `
    <section class="row" data-row="${esc(row.id)}">
      <div class="row-head">
        <h2>${esc(row.title)}</h2>
        ${row.subtitle ? `<span class="sub">${esc(row.subtitle)}</span>` : ''}
      </div>
      <button class="row-arrow l" aria-label="Scroll left" disabled>${icons.left}</button>
      <div class="scroller">${row.items.map((m) => card(m)).join('')}</div>
      <button class="row-arrow r" aria-label="Scroll right">${icons.right}</button>
    </section>`;
  }

  function wireRows(root) {
    for (const row of $$('.row', root)) {
      const sc = $('.scroller', row); const l = $('.row-arrow.l', row); const r = $('.row-arrow.r', row);
      if (!sc || !l) continue;
      const upd = () => { l.disabled = sc.scrollLeft < 8; r.disabled = sc.scrollLeft + sc.clientWidth >= sc.scrollWidth - 8; };
      l.onclick = () => sc.scrollBy({ left: -sc.clientWidth * 0.85, behavior: 'smooth' });
      r.onclick = () => sc.scrollBy({ left: sc.clientWidth * 0.85, behavior: 'smooth' });
      sc.addEventListener('scroll', upd, { passive: true });
      requestAnimationFrame(upd);
    }
    watchImdb(root);
  }

  // Global card interactions.
  document.addEventListener('click', (e) => {
    const q = e.target.closest('[data-q]');
    const c = e.target.closest('.card');
    if (q && c) {
      e.stopPropagation();
      const id = +c.dataset.id;
      if (q.dataset.q === 'watchlist') setStatus(id, { watchlist: !(S.inter[id] && S.inter[id].wl) }, { from: c });
      else if (q.dataset.q === 'ni') setStatus(id, { notInterested: true }, { from: c });
      else if (q.dataset.q === 'seen') openMovie(id, { focusRating: true });
      return;
    }
    if (c && !e.target.closest('a')) openMovie(+c.dataset.id);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.classList && e.target.classList.contains('card')) openMovie(+e.target.dataset.id);
    if (e.key === 'Escape' && !$('#modal').hidden) closeModal();
  });

  // ───────────────────────────── interactions ─────────────────────────────
  function afterInteraction(id, { from } = {}) {
    S.recsStale = true;
    refreshCardBadges(id);
    // On the home page, interacted cards leave the recommendation rows straight away.
    if (S.view === 'home') {
      for (const c of $$(`.row:not([data-row="watchlist"]) .card[data-id="${id}"]`)) {
        if (from && !from.isConnected) continue;
        c.classList.add('leaving'); setTimeout(() => c.remove(), 360);
      }
    }
  }

  async function rate(id, rating) {
    const { interactions } = await api(`/api/movie/${id}/rate`, { method: 'POST', body: { rating } });
    S.inter = interactions;
    afterInteraction(id);
    if (rating == null) toast('Rating cleared');
    else if (rating >= 8) toast(`Rated ${rating}/10 — finding more like this`);
    else if (rating >= 6) toast(`Rated ${rating}/10 — noted`);
    else toast(`Rated ${rating}/10 — we'll steer clear of movies like this`);
  }

  async function setStatus(id, patch, { from } = {}) {
    try {
      const prev = S.inter[id] ? { ...S.inter[id] } : null;
      const { interactions } = await api(`/api/movie/${id}/status`, { method: 'POST', body: patch });
      S.inter = interactions;
      afterInteraction(id, { from });
      const undo = async () => {
        const back = prev ? { watched: prev.w, watchlist: prev.wl, notInterested: prev.ni } : { watched: false, watchlist: false, notInterested: false };
        const r = await api(`/api/movie/${id}/status`, { method: 'POST', body: back });
        S.inter = r.interactions; S.recsStale = true; refreshCardBadges(id);
        if (S.view === 'home') renderRoute();
      };
      if (patch.notInterested) toast('Hidden — you\'ll see fewer like this', { action: 'Undo', onAction: undo });
      else if (patch.watchlist === true) toast('Added to your watchlist', { action: 'Undo', onAction: undo });
      else if (patch.watchlist === false) toast('Removed from watchlist');
      else if (patch.watched === true) toast('Marked as watched — rate it to teach Reelmind more');
    } catch (err) { toast(err.message, { err: true }); }
  }

  // ───────────────────────────── router ─────────────────────────────
  function go(hash) { if (location.hash !== hash) location.hash = hash; else renderRoute(); }
  window.addEventListener('hashchange', () => renderRoute());

  function parseHash() {
    const raw = location.hash.replace(/^#\/?/, '');
    const [path, qs] = raw.split('?');
    const parts = path.split('/').filter(Boolean);
    return { name: parts[0] || 'home', arg: parts[1], query: new URLSearchParams(qs || '') };
  }

  async function renderRoute() {
    const r = parseHash();
    if (!S.status || !S.status.configured) { if (r.name !== 'setup') return go('#/setup'); }
    else if (!S.me) { if (!['profiles', 'setup'].includes(r.name)) return go('#/profiles'); }
    else if (!S.me.onboarded && !['onboarding', 'settings', 'setup'].includes(r.name)) return go('#/onboarding');

    const authed = !!S.me && S.me.onboarded && !['setup', 'profiles', 'onboarding'].includes(r.name);
    $('#nav').hidden = !authed;
    S.view = r.name;
    $$('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === r.name));
    if (r.name !== 'search') $('#navSearch input').value = '';
    window.scrollTo(0, 0);

    const views = { setup: viewSetup, profiles: viewProfiles, onboarding: viewOnboarding, home: viewHome, search: viewSearch, library: viewLibrary, taste: viewTaste, settings: viewSettings, profile: viewProfile };
    try { await (views[r.name] || viewHome)(r); } catch (err) {
      if (err.status === 401 || err.code === 'NO_TMDB_KEY') return;
      app.innerHTML = `<div class="page"><div class="empty"><h3>Something went wrong</h3><p>${esc(err.message)}</p><button class="btn" onclick="location.reload()">Reload</button></div></div>`;
    }
  }

  function setMe(me) {
    S.me = me;
    S.inter = (me && me.interactions) || {};
    if (me) {
      const b = $('#avatarBtn'); b.textContent = me.name[0].toUpperCase(); b.style.background = me.color;
      $('#menuHead').innerHTML = `<b>${esc(me.name)}</b>${Object.values(S.inter).filter((x) => x.r != null).length} ratings`;
    }
  }

  // nav search & user menu
  $('#navSearch').addEventListener('submit', (e) => { e.preventDefault(); const q = e.target.q.value.trim(); if (q) go('#/search?q=' + encodeURIComponent(q)); });
  $('#navSearch input').addEventListener('input', debounce((e) => {
    const q = e.target.value.trim();
    if (q.length >= 2) { const h = '#/search?q=' + encodeURIComponent(q); if (S.view === 'search') history.replaceState(null, '', h), viewSearch(parseHash()); else go(h); }
  }, 350));
  $('#avatarBtn').addEventListener('click', (e) => { e.stopPropagation(); const m = $('#userMenu'); m.hidden = !m.hidden; $('#avatarBtn').setAttribute('aria-expanded', String(!m.hidden)); });
  document.addEventListener('click', () => { $('#userMenu').hidden = true; });
  document.addEventListener('click', async (e) => {
    if (e.target.closest('[data-action="switch-profile"]')) {
      await api('/api/logout', { method: 'POST' }).catch(() => {});
      setMe(null); S.lastRecs = null; await loadStatus(); go('#/profiles');
    }
  });

  async function loadStatus() {
    S.status = await api('/api/status');
    S.imageBase = S.status.imageBase || S.imageBase;
    S.omdb = S.status.omdb;
    setMe(S.status.me);
  }

  // ───────────────────────────── setup ─────────────────────────────
  async function viewSetup() {
    const editing = S.status && S.status.configured;
    app.innerHTML = `
    <div class="center-screen"><div class="panel">
      <span class="eyebrow">${editing ? 'API keys' : 'Welcome to Reelmind'}</span>
      <h1>${editing ? 'Update your API keys' : 'Connect your movie data'}</h1>
      <p>${WEB
        ? 'Reelmind runs entirely in your browser. It uses two free APIs: TMDb for posters, cast, trailers and discovery, and OMDb for real IMDb ratings. Your keys, profiles and ratings are saved only in this browser — never on GitHub or any server.'
        : 'Reelmind runs entirely on your machine. It uses two free APIs: TMDb for posters, cast, trailers and discovery, and OMDb for real IMDb ratings. Your keys are stored only in your local data folder.'}</p>
      <div class="steps">
        <div><b>1. TMDb</b> — create a free account, then go to <a href="https://www.themoviedb.org/settings/api" target="_blank" rel="noopener">Settings → API</a>. Paste either the <b>API Key</b> or the <b>API Read Access Token</b>.</div>
        <div><b>2. OMDb</b> — get a free key at <a href="https://www.omdbapi.com/apikey.aspx" target="_blank" rel="noopener">omdbapi.com/apikey.aspx</a> (check your email to activate it).</div>
      </div>
      <form id="setupForm" autocomplete="off">
        <div class="field">
          <label for="tmdbKey">TMDb API key or read access token</label>
          <input class="input" id="tmdbKey" name="tmdbKey" placeholder="${editing ? 'Leave blank to keep the current key' : 'e.g. 3f1c… or eyJhbGciOi…'}" ${editing ? '' : 'required'} spellcheck="false">
        </div>
        <div class="field">
          <label for="omdbKey">OMDb API key <span style="color:var(--muted);font-weight:500">(for IMDb ratings)</span></label>
          <input class="input" id="omdbKey" name="omdbKey" placeholder="${editing && S.omdb ? 'Leave blank to keep the current key' : 'e.g. a1b2c3d4'}" spellcheck="false">
          <span class="hint">Optional but recommended — without it, cards show TMDb scores instead of IMDb ratings.</span>
        </div>
        <div class="error-text" id="setupErr"></div>
        <div class="inline">
          <button class="btn btn-primary" type="submit">${editing ? 'Save keys' : 'Verify & continue'}</button>
          ${editing ? '<a class="btn btn-ghost" href="#/settings">Cancel</a>' : ''}
        </div>
      </form>
    </div></div>`;
    $('#setupForm').onsubmit = async (e) => {
      e.preventDefault();
      const btn = e.target.querySelector('button[type=submit]');
      btn.disabled = true; btn.textContent = 'Checking keys…'; $('#setupErr').textContent = '';
      try {
        await api('/api/setup', { method: 'POST', body: { tmdbKey: e.target.tmdbKey.value, omdbKey: e.target.omdbKey.value } });
        await loadStatus();
        toast('Keys verified ✓');
        go(S.me ? (S.me.onboarded ? '#/settings' : '#/onboarding') : '#/profiles');
      } catch (err) {
        $('#setupErr').textContent = err.message;
        btn.disabled = false; btn.textContent = editing ? 'Save keys' : 'Verify & continue';
      }
    };
  }

  // ───────────────────────────── profiles ─────────────────────────────
  async function viewProfiles() {
    await loadStatus();
    if (S.me) return go(S.me.onboarded ? '#/home' : '#/onboarding');
    const users = S.status.users;
    app.innerHTML = `
    <div class="center-screen"><div class="profiles">
      <span class="eyebrow">Reelmind</span>
      <h1>${users.length ? 'Who\'s watching?' : 'Create your profile'}</h1>
      <div class="profile-grid">
        ${users.map((u) => `<button class="profile-tile" data-user="${u.id}"><span class="pic" style="background:${u.color}">${esc(u.name[0].toUpperCase())}</span>${esc(u.name)}${u.hasPassword ? '<span class="lock">🔒 Password</span>' : ''}</button>`).join('')}
        <button class="profile-tile" data-new><span class="pic add">+</span>Add profile</button>
      </div>
      <div id="profileForm" style="margin-top:34px"></div>
    </div></div>`;

    const formHost = $('#profileForm');
    const showCreate = () => {
      formHost.innerHTML = `
      <div class="panel" style="margin:0 auto;text-align:left">
        <h1 style="font-size:22px;margin-top:0">New profile</h1>
        <p>Each profile gets its own taste profile and recommendations.</p>
        <form id="createForm">
          <div class="field"><label for="pname">Name</label><input class="input" id="pname" name="name" maxlength="40" required autofocus></div>
          <div class="field"><label for="ppass">Password <span style="color:var(--muted);font-weight:500">(optional)</span></label><input class="input" id="ppass" name="password" type="password" autocomplete="new-password"><span class="hint">Leave blank for a one-click profile.</span></div>
          <div class="error-text" id="createErr"></div>
          <button class="btn btn-primary" type="submit">Create & pick my 5 movies →</button>
        </form>
      </div>`;
      $('#pname').focus();
      $('#createForm').onsubmit = async (e) => {
        e.preventDefault();
        try {
          const { me } = await api('/api/users', { method: 'POST', body: { name: e.target.name.value, password: e.target.password.value } });
          setMe(me); go('#/onboarding');
        } catch (err) { $('#createErr').textContent = err.message; }
      };
    };
    const login = async (u, password) => {
      const { me } = await api('/api/login', { method: 'POST', body: { userId: u.id, password } });
      setMe(me); S.lastRecs = null; go(me.onboarded ? '#/home' : '#/onboarding');
    };
    $$('[data-user]').forEach((b) => b.onclick = async () => {
      const u = users.find((x) => x.id === b.dataset.user);
      if (!u.hasPassword) return login(u).catch((err) => toast(err.message, { err: true }));
      formHost.innerHTML = `
      <div class="panel" style="margin:0 auto;text-align:left;width:min(400px,100%)">
        <form id="pwForm"><div class="field"><label for="pw">Password for ${esc(u.name)}</label><input class="input" id="pw" type="password" autocomplete="current-password" required></div>
        <div class="error-text" id="pwErr"></div><button class="btn btn-primary" type="submit">Sign in</button></form>
      </div>`;
      $('#pw').focus();
      $('#pwForm').onsubmit = (e) => { e.preventDefault(); login(u, $('#pw').value).catch((err) => { $('#pwErr').textContent = err.message; }); };
    });
    $('[data-new]').onclick = showCreate;
    if (!users.length) showCreate();
  }

  // ───────────────────────────── onboarding ─────────────────────────────
  async function viewOnboarding() {
    if (S.me && S.me.onboarded) return go('#/home');
    const picks = [];
    app.innerHTML = `
    <div class="onb">
      <div class="onb-head">
        <span class="eyebrow">Step 1 of 1 · Build your taste profile</span>
        <h1>Pick 5 movies you love</h1>
        <p>Choose films that really represent your taste — mix genres freely. Reelmind learns genres, themes, directors, actors and style from them, then keeps learning from every rating.</p>
      </div>
      <div class="onb-search">${icons.search}<input class="input" id="onbQ" type="search" placeholder="Search any movie…" autocomplete="off"></div>
      <h3 id="onbLabel" style="margin:0 0 14px;font-size:15px;color:var(--text-2)">Acclaimed films across every genre</h3>
      <div class="pick-grid" id="onbGrid"><div class="empty">Loading…</div></div>
    </div>
    <div class="tray">
      <div class="tray-count" id="trayCount">0 / 5 <span>picked</span></div>
      <div class="tray-slots" id="traySlots"></div>
      <button class="btn btn-primary" id="onbGo" disabled>Build my recommendations →</button>
    </div>`;

    let current = [];
    const renderGrid = (items) => {
      current = items;
      $('#onbGrid').innerHTML = items.length ? items.map((m) => `
        <button class="pick ${picks.some((p) => p.id === m.id) ? 'selected' : ''}" data-pick="${m.id}">
          <div class="poster"><div class="ph">${esc(m.title)}</div>${m.poster_path ? `<img loading="lazy" alt="" src="${img(m.poster_path, 'w342')}" srcset="${posterSet(m.poster_path)}" sizes="(max-width:600px) 30vw, 160px">` : ''}</div>
          <span class="check">✓</span>
          <div class="t">${esc(m.title)}</div><div class="y">${esc(m.year || '')}</div>
        </button>`).join('') : '<div class="empty">No movies found.</div>';
    };
    const renderTray = () => {
      $('#trayCount').innerHTML = `${picks.length} / 5 <span>picked</span>`;
      const slots = [];
      for (let i = 0; i < 5; i++) {
        const p = picks[i];
        slots.push(`<div class="slot">${p ? `<img alt="${esc(p.title)}" src="${img(p.poster_path, 'w185')}"><button data-unpick="${p.id}" aria-label="Remove ${esc(p.title)}">×</button>` : ''}</div>`);
      }
      $('#traySlots').innerHTML = slots.join('');
      $('#onbGo').disabled = picks.length < 5;
      $$('.pick').forEach((el) => el.classList.toggle('selected', picks.some((p) => p.id === +el.dataset.pick)));
    };
    app.onclick = (e) => {
      const p = e.target.closest('[data-pick]');
      const u = e.target.closest('[data-unpick]');
      if (u) { const i = picks.findIndex((x) => x.id === +u.dataset.unpick); if (i >= 0) picks.splice(i, 1); renderTray(); return; }
      if (!p) return;
      const id = +p.dataset.pick;
      const i = picks.findIndex((x) => x.id === id);
      if (i >= 0) picks.splice(i, 1);
      else if (picks.length >= 5) toast('You\'ve picked 5 — remove one to swap it out');
      else picks.push(current.find((m) => m.id === id));
      renderTray();
    };
    renderTray();

    let suggestions = [];
    api('/api/onboarding/suggestions').then((r) => { suggestions = r.items; if (!$('#onbQ').value.trim()) renderGrid(suggestions); }).catch((err) => { $('#onbGrid').innerHTML = `<div class="empty">${esc(err.message)}</div>`; });
    $('#onbQ').addEventListener('input', debounce(async (e) => {
      const q = e.target.value.trim();
      if (!q) { $('#onbLabel').textContent = 'Acclaimed films across every genre'; return renderGrid(suggestions); }
      $('#onbLabel').textContent = `Results for “${q}”`;
      try { const r = await api('/api/search?q=' + encodeURIComponent(q)); renderGrid(r.results.filter((m) => m.poster_path)); } catch (err) { toast(err.message, { err: true }); }
    }, 300));
    $('#onbQ').focus();

    $('#onbGo').onclick = async () => {
      app.onclick = null;
      $('.tray').remove();
      app.innerHTML = `
      <div class="center-screen"><div class="building">
        <div class="seed-strip">${picks.map((p) => `<img alt="" src="${img(p.poster_path, 'w185')}">`).join('')}</div>
        <div class="orbit"></div>
        <h2>Building your taste profile</h2>
        <p id="buildStep">Studying your 5 favorites…</p>
      </div></div>`;
      const poll = setInterval(async () => {
        try { const p = await api('/api/recs/progress'); if (p.step) $('#buildStep').textContent = p.step + '…'; } catch { /* ignore */ }
      }, 700);
      try {
        const { me } = await api('/api/onboarding', { method: 'POST', body: { ids: picks.map((p) => p.id) } });
        setMe(me);
        go('#/home');
      } catch (err) {
        toast(err.message, { err: true });
        renderRoute();
      } finally { clearInterval(poll); }
    };
  }

  // ───────────────────────────── home ─────────────────────────────
  const GENRE_COLORS = ['#9d8cff', '#ff6b8b', '#3ccf91', '#ffb547', '#4cc3ff', '#f472b6', '#a3e635'];

  function heroHTML(h) {
    if (!h) return '';
    const facts = [h.year, fmtRuntime(h.runtime), (h.genres || []).join(' · ')].filter(Boolean);
    return `
    <section class="hero">
      <div class="hero-bg" style="background-image:url('${img(h.backdrop_path, 'original')}')"></div>
      <div class="hero-inner">
        <span class="eyebrow">Your top pick right now</span>
        <h1>${esc(h.title)}</h1>
        <div class="hero-meta">
          ${h.match ? `<span class="match-pill">${h.match}% match</span>` : ''}
          <span class="imdb pending" data-imdb="${esc(h.imdb_id || 'm:' + h.id)}" data-tmdb="${h.vote_average || 0}"></span>
          ${facts.map((f) => `<span>${esc(f)}</span>`).join('')}
        </div>
        <p class="ov">${esc(h.overview)}</p>
        <div class="hero-actions">
          <button class="btn btn-light" data-hero="open" data-id="${h.id}">${h.trailer ? icons.play + ' Trailer & details' : icons.info + ' Details'}</button>
          <button class="btn" data-hero="watchlist" data-id="${h.id}">${icons.plus} Watchlist</button>
          <button class="btn btn-ghost" data-hero="ni" data-id="${h.id}">Not for me</button>
        </div>
      </div>
    </section>`;
  }

  function filterRecs(r) {
    const rows = r.rows.map((row) => row.kind === 'watchlist'
      ? { ...row, items: row.items.filter((m) => S.inter[m.id] && S.inter[m.id].wl && S.inter[m.id].r == null) }
      : { ...row, items: row.items.filter((m) => !S.inter[m.id]) }).filter((row) => row.items.length);
    return { ...r, rows, hero: r.hero && !S.inter[r.hero.id] ? r.hero : null };
  }

  function renderHome(r, { rebuilding = false } = {}) {
    const total = (r.tasteMix || []).reduce((a, g) => a + g.value, 0) || 1;
    app.innerHTML = `
      ${heroHTML(r.hero)}
      ${r.tasteMix && r.tasteMix.length ? `<div class="taste-mix" ${r.hero ? '' : 'style="padding-top:28px"'}>
        <span>Your taste mix</span>
        <span class="mixbar">${r.tasteMix.map((g, i) => `<span style="width:${(g.value / total) * 100}%;background:${GENRE_COLORS[i % GENRE_COLORS.length]}" title="${esc(g.name)}"></span>`).join('')}</span>
        ${r.tasteMix.map((g, i) => `<span style="color:${GENRE_COLORS[i % GENRE_COLORS.length]}">${esc(g.name)}</span>`).join('<span>·</span>')}
        <a class="btn btn-sm btn-ghost" href="#/settings/layout" style="margin-left:auto">Customize rows</a>
        <button class="btn btn-sm btn-ghost" id="rebuildBtn">${icons.refresh} Refresh picks</button>
      </div>` : ''}
      ${rebuilding ? '<div class="status-bar"><span class="mini-spin"></span>Re-tuning your picks from your latest ratings…</div>' : ''}
      ${r.rows.map(rowHTML).join('')}
      ${r.rows.length ? '' : '<div class="page"><div class="empty"><h3>No recommendations yet</h3><p>Rate a few more movies or lower the minimum-votes filter in Settings.</p></div></div>'}
      <div style="height:60px"></div>`;
    wireRows(app);
    $$('[data-hero]').forEach((b) => b.onclick = () => {
      const id = +b.dataset.id;
      if (b.dataset.hero === 'open') openMovie(id, { autoplay: true });
      else if (b.dataset.hero === 'watchlist') setStatus(id, { watchlist: true }).then(() => S.view === 'home' && refreshHome());
      else setStatus(id, { notInterested: true }).then(() => S.view === 'home' && refreshHome());
    });
    const rb = $('#rebuildBtn');
    if (rb) rb.onclick = async () => {
      rb.disabled = true; rb.innerHTML = `${icons.refresh} Refreshing…`;
      try { const fresh = await api('/api/recs/rebuild', { method: 'POST' }); S.lastRecs = fresh; S.recsStale = false; renderHome(filterRecs(fresh)); toast('Fresh picks ready'); } catch (err) { toast(err.message, { err: true }); rb.disabled = false; }
    };
  }

  async function refreshHome() {
    if (S.lastRecs) renderHome(filterRecs(S.lastRecs), { rebuilding: true });
    const y = window.scrollY;
    const r = await api('/api/recs');
    S.lastRecs = r; S.recsStale = false;
    if (S.view === 'home') { renderHome(filterRecs(r)); window.scrollTo(0, y); }
  }

  async function viewHome() {
    if (S.lastRecs && S.recsStale) return refreshHome();
    if (S.lastRecs && Date.now() - S.lastRecs.builtAt < 30 * 60e3) return renderHome(filterRecs(S.lastRecs));
    app.innerHTML = `<div style="height:40px"></div>${'<div class="skel-line"></div><div class="skeleton-row">' + '<div class="skel"></div>'.repeat(10) + '</div>'}`.repeat(3);
    const r = await api('/api/recs');
    S.lastRecs = r; S.recsStale = false;
    if (S.view === 'home') renderHome(filterRecs(r));
  }

  // ───────────────────────────── search ─────────────────────────────
  async function viewSearch(r) {
    const q = r.query.get('q') || '';
    $('#navSearch input').value = q;
    app.innerHTML = `<div class="page">
      <div class="page-head"><div><span class="eyebrow">Search</span><h1>${q ? `“${esc(q)}”` : 'Search movies'}</h1><p>Match scores are personalised to your taste profile.</p></div></div>
      <div class="grid" id="sgrid"></div><div style="text-align:center;margin-top:30px" id="smore"></div></div>`;
    if (!q) { $('#sgrid').innerHTML = '<div class="empty">Type in the search bar above.</div>'; return; }
    let page = 1;
    const load = async () => {
      const d = await api(`/api/search?q=${encodeURIComponent(q)}&page=${page}`);
      if (S.view !== 'search' || parseHash().query.get('q') !== q) return;
      $('#sgrid').insertAdjacentHTML('beforeend', d.results.map((m) => card(m)).join(''));
      if (page === 1 && !d.results.length) $('#sgrid').innerHTML = `<div class="empty"><h3>No results</h3><p>Try a different title.</p></div>`;
      watchImdb($('#sgrid'));
      $('#smore').innerHTML = d.page < d.total_pages ? '<button class="btn">Load more</button>' : '';
      const b = $('#smore button'); if (b) b.onclick = () => { page++; b.disabled = true; load(); };
    };
    await load();
  }

  // ───────────────────────────── library ─────────────────────────────
  async function viewLibrary(r) {
    const tab = r.arg || 'rated';
    const { items } = await api('/api/library');
    const tabs = {
      rated: { label: 'Rated', f: (m) => m.rating != null, sort: (a, b) => b.rating - a.rating || b.updatedAt - a.updatedAt },
      favorites: { label: 'Your 5 favorites', f: (m) => m.seed },
      watchlist: { label: 'Watchlist', f: (m) => m.watchlist },
      watched: { label: 'Watched', f: (m) => m.watched },
      hidden: { label: 'Not interested', f: (m) => m.notInterested },
    };
    const cur = tabs[tab] || tabs.rated;
    let list = items.filter(cur.f);
    if (cur.sort) list = list.sort(cur.sort);
    app.innerHTML = `<div class="page">
      <div class="page-head"><div><span class="eyebrow">Library</span><h1>Your movies</h1><p>Everything here shapes your recommendations — and never shows up in them.</p></div></div>
      <div class="tabs">${Object.entries(tabs).map(([k, t]) => `<a class="tab ${k === tab ? 'active' : ''}" href="#/library/${k}">${t.label}<span class="n">${items.filter(t.f).length}</span></a>`).join('')}</div>
      <div class="grid">${list.map((m) => card(m, { match: false })).join('') || `<div class="empty"><h3>Nothing here yet</h3><p>${tab === 'watchlist' ? 'Hit + on any movie to save it for later.' : 'Rate movies from their detail page.'}</p></div>`}</div>
    </div>`;
    watchImdb(app);
  }

  // ───────────────────────────── taste ─────────────────────────────
  async function viewTaste() {
    const t = await api('/api/taste');
    const dbar = (e) => {
      const w = Math.min(50, Math.abs(e.value) * 50);
      return `<div class="dbar"><span>${esc(e.name)}</span><span class="track"><span class="fill ${e.value >= 0 ? 'pos' : 'neg'}" style="width:${w}%"></span></span><span class="v">${e.value > 0 ? '+' : ''}${Math.round(e.value * 100)}</span></div>`;
    };
    const wlist = (arr, neg) => arr.length ? `<div class="wlist">${arr.map((e) => `<div class="witem ${neg ? 'neg' : ''}"><span>${esc(e.name)}</span><span class="bar"><span style="width:${Math.min(100, Math.abs(e.value) * 100)}%"></span></span></div>`).join('')}</div>` : '<p style="color:var(--muted);font-size:13.5px;margin:0">Not enough signal yet — keep rating.</p>';
    const cloud = (arr, cls) => arr.length ? `<div class="cloud">${arr.map((e) => `<span class="chip ${cls}">${esc(e.name)}</span>`).join('')}</div>` : '<p style="color:var(--muted);font-size:13.5px;margin:0">Nothing yet.</p>';
    const genres = t.genres.filter((g) => Math.abs(g.value) > 0.02);
    app.innerHTML = `<div class="page">
      <div class="page-head"><div><span class="eyebrow">Taste profile</span><h1>What Reelmind has learned</h1><p>Updated live from your favorites, ratings, watchlist and "not interested" picks.</p></div>
        <a class="btn" href="#/settings">Tune discovery</a></div>
      <div class="stat-row">
        <div class="stat"><b>${t.stats.interactions}</b><span>movies in your profile</span></div>
        <div class="stat"><b>${t.stats.rated}</b><span>ratings</span></div>
        <div class="stat"><b>${t.stats.avgRating ? t.stats.avgRating.toFixed(1) : '—'}</b><span>average rating</span></div>
        <div class="stat"><b>${t.likedCount}</b><span>movies you love</span></div>
        <div class="stat"><b>${t.dislikedCount}</b><span>movies you disliked</span></div>
      </div>
      <div class="taste-grid">
        <div class="box"><h3>Genres</h3><p>Right = more of this, left = steer away.</p>${genres.map(dbar).join('') || '<p>—</p>'}</div>
        <div class="box"><h3>Themes you're drawn to</h3><p>From TMDb keywords across the movies you like.</p>${cloud(t.themes, 'accent')}</div>
        <div class="box"><h3>Directors</h3><p>Filmmakers whose work you rate highly.</p>${wlist(t.directors)}</div>
        <div class="box"><h3>Actors</h3><p>Faces that keep showing up in movies you love.</p>${wlist(t.actors)}</div>
        <div class="box"><h3>Style signals</h3><p>Studios, eras and languages.</p>
          ${cloud([...t.studios, ...t.decades.filter((d) => d.value > 0), ...t.languages.filter((d) => d.value > 0)], '')}</div>
        <div class="box"><h3>Actively avoiding</h3><p>Learned from low ratings and "not interested".</p>
          ${cloud([...t.avoid.genres, ...t.avoid.themes, ...t.avoid.people], 'bad')}</div>
      </div>
    </div>`;
  }

  // ───────────────────────────── profile & stats ─────────────────────────────
  // Shared hover tooltip for chart marks (anything with data-tip).
  const tipEl = $('#tip');
  document.addEventListener('pointermove', (e) => {
    const t = e.target.closest && e.target.closest('[data-tip]');
    if (!t) { tipEl.hidden = true; return; }
    tipEl.textContent = t.dataset.tip; tipEl.hidden = false;
    const r = tipEl.getBoundingClientRect();
    tipEl.style.left = Math.min(window.innerWidth - r.width - 8, Math.max(8, e.clientX - r.width / 2)) + 'px';
    tipEl.style.top = Math.max(8, e.clientY - r.height - 14) + 'px';
  });
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const fmtHours = (min) => (min >= 60 ? `${Math.round(min / 6) / 10}h`.replace('.0h', 'h') : `${min}m`);
  const LANG_NAMES = { en: 'English', hi: 'Hindi', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', ko: 'Korean', ja: 'Japanese', zh: 'Chinese', cn: 'Cantonese', fr: 'French', es: 'Spanish', de: 'German', it: 'Italian', pt: 'Portuguese', sv: 'Swedish', da: 'Danish', fa: 'Persian', tr: 'Turkish', ru: 'Russian' };

  // Vertical column chart: one series, so no legend; the max value gets a direct label.
  function vchart(data, caption) {
    const max = Math.max(1, ...data.map((d) => d.value));
    const top = data.reduce((b, d, i) => (d.value > data[b].value ? i : b), 0);
    return `<figure class="vchart" aria-label="${esc(caption)}">
      <div class="vbars">${data.map((d, i) => `
        <div class="vcol" data-tip="${esc(d.tip)}">
          ${i === top && d.value ? `<span class="vval">${d.value}</span>` : ''}
          <div class="vbar ${d.value ? '' : 'zero'}" style="height:${(d.value / max) * 100}%"></div>
        </div>`).join('')}</div>
      <div class="vlabels">${data.map((d) => `<span>${esc(d.label)}</span>`).join('')}</div>
      <table class="sr-only"><caption>${esc(caption)}</caption>${data.map((d) => `<tr><th>${esc(d.label)}</th><td>${d.value}</td></tr>`).join('')}</table>
    </figure>`;
  }
  // Horizontal ranked bars with the value written as text in its own column.
  function hchart(data) {
    const max = Math.max(1, ...data.map((d) => d.value));
    return `<div class="hchart">${data.map((d) => `
      <div class="hrow" data-tip="${esc(d.tip)}">
        <span class="hname">${esc(d.name)}</span>
        <span class="htrack"><span class="hbar" style="width:${(d.value / max) * 100}%"></span></span>
        <span class="hval">${esc(d.label)}</span>
      </div>`).join('')}</div>`;
  }
  const people = (list) => list.length ? `<div class="plist">${list.map((p) => `
    <div class="prow"><span class="face-sm">${p.profile_path ? `<img src="${img(p.profile_path, 'w92')}" alt="">` : esc(p.name[0])}</span>
    <span class="pname">${esc(p.name)}</span><span class="pcount">${plural(p.count, 'film')}</span></div>`).join('')}</div>` : '<p class="muted-s">Watch a few more films to see who you keep coming back to.</p>';
  const mini = (m, label, value) => m ? `<button class="fact" data-open="${m.id}">
      <span class="fact-poster">${m.poster_path ? `<img src="${img(m.poster_path, 'w185')}" alt="">` : ''}</span>
      <span><small>${label}</small><b>${esc(m.title)}</b><span>${esc(value)}</span></span></button>` : '';

  async function viewProfile() {
    const st = await api('/api/stats');
    const t = st.totals;
    const since = new Date(st.memberSince).toLocaleDateString('en', { month: 'long', year: 'numeric' });
    const topG = st.genres.slice(0, 2).map((g) => g.name);
    const critic = t.vsAudience == null ? null : Math.abs(t.vsAudience) < 0.3 ? 'You rate about the same as audiences'
      : t.vsAudience > 0 ? `You rate ${t.vsAudience.toFixed(1)} pts kinder than audiences` : `You rate ${Math.abs(t.vsAudience).toFixed(1)} pts tougher than audiences`;
    const ratingWord = (r) => RATING_WORDS[r] ? ` (${RATING_WORDS[r]})` : '';

    app.innerHTML = `<div class="page profile-page">
      <header class="profile-head">
        <span class="big-avatar" style="background:${st.color}">${esc(st.name[0].toUpperCase())}</span>
        <div>
          <span class="eyebrow">Your profile</span>
          <h1>${esc(st.name)}</h1>
          <p>Member since ${since}${topG.length ? ` · Mostly into <b>${esc(topG.join(' & '))}</b>` : ''}</p>
        </div>
        <a class="btn btn-sm" href="#/settings" style="margin-left:auto">Edit preferences</a>
      </header>

      <div class="stat-row big">
        <div class="stat"><b>${t.watched}</b><span>movies watched</span></div>
        <div class="stat"><b>${Math.round(t.minutes / 60)}<small>h</small></b><span>${t.minutes >= 1440 ? `≈ ${(t.minutes / 1440).toFixed(1)} days of movies` : 'hours watched'}</span></div>
        <div class="stat"><b>${t.rated}</b><span>ratings given</span></div>
        <div class="stat"><b>${t.avgRating ? t.avgRating.toFixed(1) : '—'}<small>/10</small></b><span>${critic ? esc(critic) : 'average rating'}</span></div>
        <div class="stat"><b>${t.avgRuntime ? fmtRuntime(t.avgRuntime) : '—'}</b><span>average length</span></div>
        <div class="stat"><b>${t.watchlist}</b><span>on your watchlist</span></div>
      </div>

      ${t.watched ? `
      <div class="stats-grid">
        <section class="box"><h3>How you rate</h3><p>${plural(t.rated, 'rating')} across the 1–10 scale.</p>
          ${t.rated ? vchart(st.ratingHistogram.map((v, i) => ({ label: String(i + 1), value: v, tip: `Rated ${i + 1}${ratingWord(i + 1)}: ${plural(v, 'movie')}` })), 'Ratings given by score') : '<p class="muted-s">Rate movies from their detail page to see this.</p>'}
        </section>
        <section class="box"><h3>Your movie year</h3><p>Movies logged per month, last 12 months.</p>
          ${vchart(st.months.map((m) => ({ label: m.label, value: m.count, tip: `${m.label} ${m.year}: ${plural(m.count, 'movie')} · ${fmtHours(m.minutes)}` })), 'Movies logged per month')}
        </section>
        <section class="box"><h3>Top genres</h3><p>By number of movies watched.</p>
          ${hchart(st.genres.map((g) => ({ name: g.name, value: g.count, label: `${g.count}`, tip: `${g.name}: ${plural(g.count, 'movie')} · ${fmtHours(g.minutes)}` })))}
        </section>
        <section class="box"><h3>Eras</h3><p>When your movies were released.</p>
          ${vchart(st.decades.map((d) => ({ label: `'${d.name.slice(2)}`, value: d.count, tip: `${d.name}: ${plural(d.count, 'movie')}` })), 'Movies watched by decade')}
          ${st.languages.length > 1 ? `<div class="lang-line">${st.languages.map((l) => `<span class="chip">${esc(LANG_NAMES[l.name] || l.name.toUpperCase())} · ${l.count}</span>`).join('')}</div>` : ''}
        </section>
        <section class="box"><h3>Directors you watch most</h3>${people(st.directors)}</section>
        <section class="box"><h3>Actors you watch most</h3>${people(st.actors)}</section>
      </div>

      <section class="box facts-box"><h3>Highlights</h3>
        <div class="facts">
          ${mini(st.highlights.longest, 'Longest movie', fmtRuntime(st.highlights.longest && st.highlights.longest.runtime))}
          ${mini(st.highlights.shortest, 'Shortest movie', fmtRuntime(st.highlights.shortest && st.highlights.shortest.runtime))}
          ${mini(st.highlights.oldest, 'Oldest movie', st.highlights.oldest && st.highlights.oldest.year)}
          ${mini(st.highlights.newest, 'Newest movie', st.highlights.newest && st.highlights.newest.year)}
        </div>
      </section>

      ${st.highlights.topRated.length ? rowHTML({ id: 'p-top', title: 'Your highest rated', items: st.highlights.topRated }) : ''}
      ${rowHTML({ id: 'p-recent', title: 'Recently watched', items: st.highlights.recent })}
      ${st.highlights.favorites.length ? rowHTML({ id: 'p-fav', title: 'Your 5 favorites', items: st.highlights.favorites }) : ''}
      ` : `<div class="empty"><h3>No stats yet</h3><p>Rate movies or mark them as watched and your stats will appear here.</p></div>`}
    </div>`;
    wireRows(app);
    $$('[data-open]').forEach((b) => b.onclick = () => openMovie(+b.dataset.open));
  }

  // ───────────────────────────── settings ─────────────────────────────
  const GENRE_LIST = [[28, 'Action'], [12, 'Adventure'], [16, 'Animation'], [35, 'Comedy'], [80, 'Crime'], [99, 'Documentary'], [18, 'Drama'], [10751, 'Family'], [14, 'Fantasy'], [36, 'History'], [27, 'Horror'], [10402, 'Music'], [9648, 'Mystery'], [10749, 'Romance'], [878, 'Science Fiction'], [53, 'Thriller'], [10752, 'War'], [37, 'Western'], [10770, 'TV Movie']];
  const LANGS = [['en', 'English'], ['hi', 'Hindi'], ['ta', 'Tamil'], ['te', 'Telugu'], ['ml', 'Malayalam'], ['ko', 'Korean'], ['ja', 'Japanese'], ['zh', 'Chinese'], ['fr', 'French'], ['es', 'Spanish'], ['de', 'German'], ['it', 'Italian'], ['pt', 'Portuguese'], ['sv', 'Swedish'], ['da', 'Danish'], ['fa', 'Persian'], ['tr', 'Turkish']];
  const AGE_OPTS = [[0, 'G / U — all ages'], [8, 'PG — 8+'], [13, 'PG-13 — 13+'], [16, '16+'], [17, 'R — 17+'], [18, 'NC-17 / A — 18+']];
  const THEME_SUGGEST = {
    love: ['heist', 'time travel', 'twist ending', 'coming of age', 'dystopia', 'based on true story', 'road trip', 'revenge'],
    avoid: ['gore', 'torture', 'sexual violence', 'animal cruelty', 'suicide', 'drug addiction', 'body horror', 'jump scare'],
  };
  const opt = (v, label, cur) => `<option value="${v}" ${String(cur ?? '') === String(v) ? 'selected' : ''}>${esc(label)}</option>`;

  async function viewSettings(route) {
    const keys = await api('/api/keys');
    const draft = JSON.parse(JSON.stringify({ discovery: S.me.settings.discovery, minVotes: S.me.settings.minVotes, prefs: S.me.settings.prefs }));
    const P = draft.prefs;
    const sections = [['recs', 'Recommendations'], ['layout', 'Home layout'], ['age', 'Age ratings'], ['genres', 'Genres'], ['themes', 'Themes & content'], ['people', 'People'], ['filters', 'Era, length & quality'], ['profile', 'Profile'], ['keys', 'API keys'], ...(WEB ? [['backup', 'Backup']] : []), ['danger', 'Danger zone']];

    app.innerHTML = `<div class="page">
    <div class="page-head"><div><span class="eyebrow">Settings</span><h1>Preferences</h1><p>Tell Reelmind exactly what you're into — and what you never want to see.</p></div></div>
    <div class="settings-layout">
      <nav class="settings-nav">${sections.map(([id, label], i) => `<button type="button" data-goto="${id}" class="${i ? '' : 'active'}">${label}</button>`).join('')}</nav>
      <div class="settings-main">

        <section class="box" id="s-recs">
          <h3>Recommendations</h3>
          <p>How adventurous should your picks be? Reelmind never uses trending or sponsored lists either way.</p>
          <div class="field"><label>Discovery</label>
            <input type="range" min="0" max="1" step="0.05" data-k="discovery" value="${draft.discovery}" aria-label="Discovery level">
            <div class="slider-labels"><span>Crowd-pleasers OK</span><span>Balanced</span><span>Deep cuts only</span></div></div>
          <div class="field-row">
            <div class="field"><label for="minVotes">Minimum votes on TMDb</label>
              <select class="select" id="minVotes" data-k="minVotes">${[25, 50, 100, 250, 500, 1000].map((v) => opt(v, `${v}+ votes`, draft.minVotes)).join('')}</select>
              <span class="hint">Hides films with too few ratings to judge.</span></div>
            <div class="field"><label for="langMode">Languages</label>
              <select class="select" id="langMode" data-p="languageMode">${opt('any', 'Any language', P.languageMode)}${opt('prefer', 'Prefer my languages', P.languageMode)}${opt('only', 'Only my languages', P.languageMode)}</select>
              <span class="hint">Pick your languages below.</span></div>
          </div>
          <div class="chip-select" id="langChips">${LANGS.map(([c, n]) => `<button type="button" class="tchip ${P.languages.includes(c) ? 'love' : ''}" data-lang="${c}">${n}</button>`).join('')}</div>
        </section>

        <section class="box" id="s-layout">
          <h3>Home layout</h3>
          <p>Choose how your recommendations are arranged on the home page.</p>
          <div class="pref-group">
            <h4>Genre sections <span>— one row per genre</span></h4>
            <div class="seg" id="rowMode" role="group" aria-label="Genre rows"><button type="button" data-mode="auto">Automatic</button><button type="button" data-mode="custom">Choose my own</button></div>
            <p class="muted-s" id="rowNote"></p>
            <div class="chip-select" id="rowChips"></div>
          </div>
          <div class="pref-group">
            <h4>Mixed row</h4>
            <label class="check"><input type="checkbox" id="mixToggle"> Add a row that mixes genres together</label>
            <div id="mixOpts" class="stack">
              <p class="muted-s">Pick the genres to mix. Leave all off to mix every genre you like.</p>
              <div class="chip-select" id="mixChips"></div>
              <div class="field" style="max-width:320px"><label for="mixPos">Where should it go?</label>
                <select class="select" id="mixPos"><option value="top">First row</option><option value="after">After my genre rows</option></select></div>
            </div>
          </div>
          <div class="pref-group">
            <h4>Extra rows</h4>
            <label class="check"><input type="checkbox" data-l="seedRows"> “Because you loved…” rows</label>
            <label class="check"><input type="checkbox" data-l="directorRow"> “From filmmakers you love”</label>
            <label class="check"><input type="checkbox" data-l="gemsRow"> “Hidden gems”</label>
          </div>
        </section>

        <section class="box" id="s-age">
          <h3>Age ratings</h3>
          <p>Keep picks inside an age-rating range. Works with US, UK, Indian, Canadian, Australian and European ratings.</p>
          <div class="field-row">
            <div class="field"><label for="minAge">Lowest rating to show</label>
              <select class="select" id="minAge" data-p="minAge" data-num>${opt('', 'No minimum', P.minAge)}${AGE_OPTS.map(([v, l]) => opt(v, l, P.minAge)).join('')}</select>
              <span class="hint">e.g. PG-13 skips kids' & family films.</span></div>
            <div class="field"><label for="maxAge">Highest rating to show</label>
              <select class="select" id="maxAge" data-p="maxAge" data-num>${AGE_OPTS.map(([v, l]) => opt(v, l, P.maxAge)).join('')}${opt('', 'No maximum', P.maxAge)}</select>
              <span class="hint">e.g. PG-13 keeps things family-friendly.</span></div>
          </div>
          <label class="check"><input type="checkbox" data-p="includeUnrated" ${P.includeUnrated ? 'checked' : ''}> Include movies that have no age rating</label>
        </section>

        <section class="box" id="s-genres">
          <h3>Genres</h3>
          <p>Tap once for <b class="t-love">more of this</b>, twice for <b class="t-avoid">never show</b>, again to reset. Genres you don't touch are learned from your ratings.</p>
          <div class="chip-select" id="genreChips">${GENRE_LIST.map(([id, n]) => `<button type="button" class="tchip ${P.loveGenres.includes(id) ? 'love' : P.avoidGenres.includes(id) ? 'avoid' : ''}" data-genre="${id}">${n}</button>`).join('')}</div>
          <p class="note">Disliking one movie never blocks a whole genre — Reelmind steers away from movies like that one instead. Use "never show" here for genres you truly don't want.</p>
        </section>

        <section class="box" id="s-themes">
          <h3>Themes & content</h3>
          <p>Themes are TMDb keywords — subjects, settings and story elements.</p>
          <div class="pref-group"><h4>Themes you love</h4><div id="pick-loveThemes"></div></div>
          <div class="pref-group"><h4>Content to avoid <span>— movies with these are never shown</span></h4><div id="pick-avoidThemes"></div></div>
        </section>

        <section class="box" id="s-people">
          <h3>People</h3>
          <p>Follow directors and actors to see more of their work, or block people entirely.</p>
          <div class="pref-group"><h4>Favourite directors & actors</h4><div id="pick-lovePeople"></div></div>
          <div class="pref-group"><h4>Never show movies with</h4><div id="pick-avoidPeople"></div></div>
        </section>

        <section class="box" id="s-filters">
          <h3>Era, length & quality</h3>
          <p>Hard limits — anything outside them is left out.</p>
          <div class="field-row">
            <div class="field"><label for="yearFrom">Released from</label><select class="select" id="yearFrom" data-p="yearFrom" data-num>${opt('', 'Any year', P.yearFrom)}${[1940, 1950, 1960, 1970, 1980, 1990, 2000, 2010, 2015, 2020].map((y) => opt(y, `${y}`, P.yearFrom)).join('')}</select></div>
            <div class="field"><label for="yearTo">Released up to</label><select class="select" id="yearTo" data-p="yearTo" data-num>${[1959, 1969, 1979, 1989, 1999, 2009, 2014, 2019, 2022].map((y) => opt(y, `${y}`, P.yearTo)).join('')}${opt('', 'Today', P.yearTo)}</select></div>
          </div>
          <div class="field-row">
            <div class="field"><label for="runtimeMin">Shortest runtime</label><select class="select" id="runtimeMin" data-p="runtimeMin" data-num>${opt('', 'Any', P.runtimeMin)}${[60, 80, 90, 100].map((v) => opt(v, `${v} min`, P.runtimeMin)).join('')}</select></div>
            <div class="field"><label for="runtimeMax">Longest runtime</label><select class="select" id="runtimeMax" data-p="runtimeMax" data-num>${[90, 105, 120, 135, 150, 180].map((v) => opt(v, `${Math.floor(v / 60)}h ${v % 60 ? (v % 60) + 'm' : ''}`.trim(), P.runtimeMax)).join('')}${opt('', 'Any length', P.runtimeMax)}</select></div>
          </div>
          <div class="field" style="max-width:320px"><label for="minRating">Minimum audience rating</label><select class="select" id="minRating" data-p="minRating" data-num>${opt('', 'Any', P.minRating)}${[5, 6, 6.5, 7, 7.5, 8].map((v) => opt(v, `${v}+ / 10`, P.minRating)).join('')}</select></div>
        </section>

        <section class="box" id="s-profile">
          <h3>Profile</h3>
          <p>Rename or set a password for this profile.</p>
          <form id="profForm" class="stack">
            <div class="field-row">
              <div class="field"><label for="sname">Name</label><input class="input" id="sname" name="name" value="${esc(S.me.name)}" maxlength="40"></div>
              <div class="field"><label for="spass">New password</label><input class="input" id="spass" name="password" type="password" autocomplete="new-password" placeholder="${S.me.hasPassword ? 'Blank = keep · space = remove' : 'Leave blank for none'}"></div>
            </div>
            <div><button class="btn" type="submit">Save profile</button></div>
          </form>
        </section>

        <section class="box" id="s-keys">
          <h3>API keys</h3>
          <p>${WEB ? 'Saved in this browser and shared by all profiles in it.' : 'Shared by all profiles on this computer.'}</p>
          <div class="stack" style="gap:10px;margin-bottom:18px">
            <div class="keyline"><span class="${keys.tmdb ? 'ok-dot' : 'no-dot'}"></span>TMDb <code>${esc(keys.tmdb || 'not set')}</code>${keys.fromEnv.tmdb ? ' (from env)' : ''}</div>
            <div class="keyline"><span class="${keys.omdb ? 'ok-dot' : 'no-dot'}"></span>OMDb <code>${esc(keys.omdb || 'not set — IMDb ratings off')}</code>${keys.fromEnv.omdb ? ' (from env)' : ''}</div>
          </div>
          <a class="btn" href="#/setup">Change API keys</a>
        </section>

        ${WEB ? `<section class="box" id="s-backup">
          <h3>Backup</h3>
          <p>Everything — profiles, ratings, preferences and API keys — lives in this browser. Clearing your browser data erases it, so download a backup now and then. You can also use a backup to move to another browser or computer.</p>
          <div class="inline">
            <button class="btn" id="exportBtn" type="button">Download backup</button>
            <label class="btn btn-ghost" for="importFile">Restore from backup…</label>
            <input type="file" id="importFile" accept="application/json,.json" hidden>
          </div>
          ${window.ReelmindLocal.persistent() ? '' : '<p class="note">This browser is not letting Reelmind save data (private window?). Changes will be lost when you close the tab.</p>'}
        </section>` : ''}

        <section class="box" id="s-danger">
          <h3>Danger zone</h3>
          <p>Reset wipes this profile's ratings and favorites and restarts onboarding. Delete removes the profile entirely.</p>
          <div class="inline"><button class="btn btn-danger" id="resetBtn">Reset taste profile</button><button class="btn btn-danger" id="delBtn">Delete profile</button></div>
        </section>
      </div>
    </div>
    <div class="savebar" id="savebar" hidden>
      <span>You have unsaved preference changes</span>
      <div class="inline"><button class="btn btn-ghost btn-sm" id="discardBtn">Discard</button><button class="btn btn-primary btn-sm" id="saveBtn">Save & update my picks</button></div>
    </div>
    </div>`;

    const dirty = () => { $('#savebar').hidden = false; };

    // Home layout controls
    const L = P.layout;
    let rowMode = L.rowGenres.length ? 'custom' : 'auto';
    const layoutGenres = GENRE_LIST.filter(([id]) => id !== 10770);
    const renderLayout = () => {
      $$('#rowMode button').forEach((b) => b.classList.toggle('on', b.dataset.mode === rowMode));
      $('#rowNote').textContent = rowMode === 'auto'
        ? 'Rows follow the genres you like most, strongest first.'
        : (L.rowGenres.length ? 'Rows appear in the order you tap them. Tap again to remove.' : 'Tap genres to give each its own row, in the order you tap them.');
      $('#rowChips').hidden = rowMode === 'auto';
      $('#rowChips').innerHTML = layoutGenres.map(([id, n]) => { const i = L.rowGenres.indexOf(id); return `<button type="button" class="tchip ${i >= 0 ? 'love on' : ''}" data-rg="${id}">${i >= 0 ? `<i class="ord">${i + 1}</i>` : ''}${n}</button>`; }).join('');
      $('#mixToggle').checked = L.mixRow;
      $('#mixOpts').hidden = !L.mixRow;
      $('#mixChips').innerHTML = layoutGenres.map(([id, n]) => `<button type="button" class="tchip ${L.mixGenres.includes(id) ? 'love' : ''}" data-mg="${id}">${n}</button>`).join('');
      $('#mixPos').value = L.mixPosition;
      $$('[data-l]').forEach((c) => { c.checked = !!L[c.dataset.l]; });
    };
    renderLayout();
    const toggleIn = (arr, id) => { const i = arr.indexOf(id); if (i >= 0) arr.splice(i, 1); else arr.push(id); };
    $('#rowMode').onclick = (e) => { const b = e.target.closest('[data-mode]'); if (!b) return; rowMode = b.dataset.mode; if (rowMode === 'auto') L.rowGenres = []; renderLayout(); dirty(); };
    $('#rowChips').onclick = (e) => { const b = e.target.closest('[data-rg]'); if (!b) return; toggleIn(L.rowGenres, +b.dataset.rg); renderLayout(); dirty(); };
    $('#mixToggle').onchange = (e) => { L.mixRow = e.target.checked; renderLayout(); dirty(); };
    $('#mixChips').onclick = (e) => { const b = e.target.closest('[data-mg]'); if (!b) return; toggleIn(L.mixGenres, +b.dataset.mg); renderLayout(); dirty(); };
    $('#mixPos').onchange = (e) => { L.mixPosition = e.target.value; dirty(); };
    $$('[data-l]').forEach((c) => c.addEventListener('change', () => { L[c.dataset.l] = c.checked; dirty(); }));
    if (route && route.arg) {
      setTimeout(() => {
        const sec = $(`#s-${route.arg}`);
        if (sec) { sec.scrollIntoView({ block: 'start' }); $$('.settings-nav button').forEach((x) => x.classList.toggle('active', x.dataset.goto === route.arg)); }
      }, 50);
    }

    // Simple fields
    $$('[data-k]').forEach((el) => el.addEventListener('input', () => { draft[el.dataset.k] = +el.value; dirty(); }));
    $$('[data-p]').forEach((el) => el.addEventListener('change', () => {
      const k = el.dataset.p;
      P[k] = el.type === 'checkbox' ? el.checked : el.dataset.num !== undefined ? (el.value === '' ? null : +el.value) : el.value;
      dirty();
    }));
    $('#langChips').onclick = (e) => {
      const b = e.target.closest('[data-lang]'); if (!b) return;
      const c = b.dataset.lang; const i = P.languages.indexOf(c);
      if (i >= 0) P.languages.splice(i, 1); else P.languages.push(c);
      b.classList.toggle('love', i < 0);
      if (P.languages.length && P.languageMode === 'any') { P.languageMode = 'prefer'; $('#langMode').value = 'prefer'; }
      dirty();
    };
    $('#genreChips').onclick = (e) => {
      const b = e.target.closest('[data-genre]'); if (!b) return;
      const id = +b.dataset.genre;
      const state = P.loveGenres.includes(id) ? 'love' : P.avoidGenres.includes(id) ? 'avoid' : '';
      P.loveGenres = P.loveGenres.filter((x) => x !== id); P.avoidGenres = P.avoidGenres.filter((x) => x !== id);
      const next = state === '' ? 'love' : state === 'love' ? 'avoid' : '';
      if (next === 'love') P.loveGenres.push(id); if (next === 'avoid') P.avoidGenres.push(id);
      b.className = 'tchip ' + next;
      dirty();
    };

    // Search-as-you-type pickers for themes and people.
    const picker = (key, kind, tone) => {
      const host = $(`#pick-${key}`);
      const render = () => {
        const list = P[key];
        host.innerHTML = `
          <div class="picked">${list.map((x) => `<span class="tchip ${tone} on">${kind === 'people' && x.profile_path ? `<img src="${img(x.profile_path, 'w45')}" alt="">` : ''}${esc(x.name)}<button type="button" data-rm="${x.id}" aria-label="Remove ${esc(x.name)}">×</button></span>`).join('') || '<span class="none">None yet</span>'}</div>
          <div class="picker"><span class="picker-icon">${icons.search}</span><input class="input" placeholder="${kind === 'people' ? 'Search for a director or actor…' : 'Search themes, e.g. “space”, “heist”…'}" autocomplete="off"><div class="dropdown" hidden></div></div>
          ${kind === 'themes' ? `<div class="suggest"><span>Quick add:</span>${THEME_SUGGEST[tone].filter((t) => !list.some((x) => x.name.toLowerCase() === t)).map((t) => `<button type="button" class="tchip ghost" data-sug="${esc(t)}">+ ${esc(t)}</button>`).join('')}</div>` : ''}`;
        const input = $('input', host); const dd = $('.dropdown', host);
        const add = (item) => {
          if (P[key].some((x) => x.id === item.id)) return;
          const other = key.startsWith('love') ? key.replace('love', 'avoid') : key.replace('avoid', 'love');
          P[other] = P[other].filter((x) => x.id !== item.id);
          P[key].push(item); dirty(); render();
          const otherHost = $(`#pick-${other}`); if (otherHost && otherHost.renderPicker) otherHost.renderPicker();
        };
        input.addEventListener('input', debounce(async () => {
          const q = input.value.trim();
          if (q.length < 2) { dd.hidden = true; return; }
          try {
            const { results } = await api(`/api/lookup/${kind}?q=${encodeURIComponent(q)}`);
            dd.innerHTML = results.length ? results.map((r, i) => `<button type="button" data-i="${i}">${kind === 'people' ? `<span class="face-sm">${r.profile_path ? `<img src="${img(r.profile_path, 'w45')}" alt="">` : esc(r.name[0])}</span><span><b>${esc(r.name)}</b><small>${esc([r.dept, r.known].filter(Boolean).join(' · '))}</small></span>` : esc(r.name)}</button>`).join('') : '<div class="dd-empty">No matches</div>';
            dd.hidden = false;
            dd.onclick = (e) => { const b = e.target.closest('[data-i]'); if (!b) return; const r = results[+b.dataset.i]; add(kind === 'people' ? { id: r.id, name: r.name, dept: r.dept, profile_path: r.profile_path } : { id: r.id, name: r.name }); };
          } catch (err) { toast(err.message, { err: true }); }
        }, 300));
        input.addEventListener('blur', () => setTimeout(() => { dd.hidden = true; }, 200));
        host.onclick = async (e) => {
          const rm = e.target.closest('[data-rm]');
          if (rm) { P[key] = P[key].filter((x) => x.id !== +rm.dataset.rm); dirty(); render(); return; }
          const sug = e.target.closest('[data-sug]');
          if (sug) {
            sug.disabled = true;
            try {
              const { results } = await api(`/api/lookup/themes?q=${encodeURIComponent(sug.dataset.sug)}`);
              const hit = results.find((r) => r.name.toLowerCase() === sug.dataset.sug) || results[0];
              if (hit) add({ id: hit.id, name: hit.name }); else toast('No TMDb theme found for that');
            } catch (err) { toast(err.message, { err: true }); sug.disabled = false; }
          }
        };
      };
      host.renderPicker = render;
      render();
    };
    picker('loveThemes', 'themes', 'love'); picker('avoidThemes', 'themes', 'avoid');
    picker('lovePeople', 'people', 'love'); picker('avoidPeople', 'people', 'avoid');

    // Section nav (buttons, since the URL hash is used for routing).
    $('.settings-nav').onclick = (e) => {
      const b = e.target.closest('[data-goto]'); if (!b) return;
      $(`#s-${b.dataset.goto}`).scrollIntoView({ behavior: 'smooth', block: 'start' });
      $$('.settings-nav button').forEach((x) => x.classList.toggle('active', x === b));
    };

    $('#discardBtn').onclick = () => viewSettings();
    $('#saveBtn').onclick = async () => {
      const btn = $('#saveBtn'); btn.disabled = true; btn.textContent = 'Saving…';
      try {
        const { me } = await api('/api/me', { method: 'PATCH', body: { settings: draft } });
        setMe(me); S.recsStale = true; S.lastRecs && (S.lastRecs.builtAt = 0);
        $('#savebar').hidden = true;
        toast('Saved — your picks are being updated', { action: 'See picks', onAction: () => go('#/home') });
      } catch (err) { toast(err.message, { err: true }); }
      btn.disabled = false; btn.textContent = 'Save & update my picks';
    };
    $('#profForm').onsubmit = async (e) => {
      e.preventDefault();
      const body = { name: e.target.name.value };
      const pw = e.target.password.value;
      if (pw) body.password = pw.trim() ? pw : '';
      const { me } = await api('/api/me', { method: 'PATCH', body });
      setMe(me); toast('Profile saved'); e.target.password.value = '';
    };
    if (WEB) {
      $('#exportBtn').onclick = async () => {
        const blob = new Blob([await window.ReelmindLocal.exportData()], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `reelmind-backup-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 2000);
        toast('Backup downloaded — it contains your API keys, so keep it private');
      };
      $('#importFile').onchange = async (e) => {
        const f = e.target.files[0]; if (!f) return;
        if (!confirm('Restore this backup? It replaces all profiles and ratings in this browser.')) { e.target.value = ''; return; }
        try { await window.ReelmindLocal.importData(await f.text()); setMe(null); S.lastRecs = null; await loadStatus(); toast('Backup restored'); go('#/profiles'); } catch (err) { toast(err.message, { err: true }); }
      };
    }
    $('#resetBtn').onclick = async () => {
      if (!confirm('Reset your taste profile? All ratings and favorites for this profile will be erased.')) return;
      const { me } = await api('/api/me/reset', { method: 'POST' });
      setMe(me); S.lastRecs = null; go('#/onboarding');
    };
    $('#delBtn').onclick = async () => {
      if (!confirm(`Delete the profile “${S.me.name}”? This cannot be undone.`)) return;
      await api('/api/me', { method: 'DELETE' });
      setMe(null); S.lastRecs = null; await loadStatus(); go('#/profiles');
    };
  }

  // ───────────────────────────── movie modal ─────────────────────────────
  let modalToken = 0;
  function closeModal() {
    $('#modal').hidden = true;
    $('#modalBody').innerHTML = '';
    document.body.classList.remove('no-scroll');
    if (S.view === 'home' && S.recsStale) refreshHome().catch(() => {});
  }
  $('#modal').addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeModal(); });

  async function openMovie(id, { focusRating = false, autoplay = false } = {}) {
    const token = ++modalToken;
    $('#modal').hidden = false;
    document.body.classList.add('no-scroll');
    $('#modal').scrollTop = 0;
    $('#modalBody').innerHTML = '<div class="m-loading"><div class="orbit"></div></div>';
    let d;
    try { d = await api(`/api/movie/${id}`); } catch (err) { if (token === modalToken) $('#modalBody').innerHTML = `<div class="empty"><h3>Couldn't load this movie</h3><p>${esc(err.message)}</p></div>`; return; }
    if (token !== modalToken) return;
    renderModal(d, { focusRating, autoplay });
    api(`/api/movie/${id}/more`).then((r) => {
      if (token !== modalToken || !r.items.length) return;
      $('#moreHost').innerHTML = `<section class="row more-row" style="margin-top:0"><div class="row-head" style="padding:0"><h2>More like this</h2><span class="sub">Filtered for your taste</span></div>
        <div class="scroller">${r.items.map((m) => card(m)).join('')}</div></section>`;
      watchImdb($('#moreHost'));
    }).catch(() => {});
  }

  function renderModal(d, { focusRating, autoplay }) {
    const m = d.movie; const imdb = d.imdb; const you = S.inter[m.id] || {};
    const prevMore = $('#moreHost') ? $('#moreHost').innerHTML : '';
    const facts = [m.year, (m.certification && m.certification.label) || (imdb && imdb.rated) ? `<span class="cert">${esc((m.certification && m.certification.label) || imdb.rated)}</span>` : '', fmtRuntime(m.runtime), m.genres.map((g) => esc(g.name)).join(', '), m.spoken_languages && m.spoken_languages[0] && m.original_language !== 'en' ? esc(m.spoken_languages[0]) : '']
      .filter(Boolean).join('<span class="dot"></span>');
    const scores = [];
    if (imdb && imdb.rating) scores.push(`<div class="score"><span class="logo imdb-l">IMDb</span><div><b>${imdb.rating.toFixed(1)}</b><span style="color:var(--muted)">/10</span><small>${fmtVotes(imdb.votes)} votes</small></div></div>`);
    if (imdb && imdb.rt) scores.push(`<div class="score"><span class="logo rt-l">RT</span><div><b>${esc(imdb.rt)}</b><small>Rotten Tomatoes</small></div></div>`);
    if (imdb && imdb.metascore) scores.push(`<div class="score"><span class="logo mc-l">MC</span><div><b>${imdb.metascore}</b><small>Metascore</small></div></div>`);
    scores.push(`<div class="score"><span class="logo tmdb-l">TMDb</span><div><b>${(m.vote_average || 0).toFixed(1)}</b><small>${fmtVotes(m.vote_count)} votes</small></div></div>`);
    if (d.match && !S.inter[m.id]) scores.push(`<div class="score match-score"><div><b>${d.match}%</b><small>match for you</small></div></div>`);
    if (!imdb && S.omdb && m.imdb_id) scores.unshift('<div class="score"><span class="logo imdb-l">IMDb</span><div><b>—</b><small>not available</small></div></div>');

    const crew = [
      m.directors.length && ['Director', m.directors.map((p) => p.name).join(', ')],
      m.writers.length && ['Writers', m.writers.map((p) => p.name).join(', ')],
      m.composer.length && ['Music', m.composer[0].name],
      m.dop.length && ['Cinematography', m.dop[0].name],
      m.companies.length && ['Studio', m.companies.slice(0, 2).map((c) => c.name).join(', ')],
      imdb && imdb.awards && ['Awards', imdb.awards],
    ].filter(Boolean);

    $('#modalBody').innerHTML = `
      <div class="m-hero" id="mHero" style="background-image:url('${img(m.backdrop_path, 'w1280')}')">
        ${m.trailer ? `<button class="m-play" id="mPlay" aria-label="Play trailer">${icons.play}</button>` : ''}
      </div>
      <div class="m-body">
        <div class="m-poster"><div class="poster">${m.poster_path ? `<img alt="${esc(m.title)} poster" src="${img(m.poster_path, 'w500')}" srcset="${img(m.poster_path, 'w500')} 1x, ${img(m.poster_path, 'w780')} 2x">` : `<div class="ph">${esc(m.title)}</div>`}</div></div>
        <div class="m-main">
          <h2>${esc(m.title)}</h2>
          ${m.tagline ? `<p class="m-tagline">${esc(m.tagline)}</p>` : ''}
          <div class="m-facts">${facts}</div>
          <div class="scores">${scores.join('')}</div>
          ${(d.reasons.length || d.warnings.length) ? `<div class="why-chips">${d.reasons.map((r) => `<span class="chip accent">${esc(r)}</span>`).join('')}${d.warnings.map((w) => `<span class="chip bad">${esc(w)}</span>`).join('')}</div>` : ''}

          <div class="you-panel" id="youPanel">
            <div class="lbl"><span>Your rating ${you.seed ? '· <span style="color:var(--accent)">one of your 5 favorites</span>' : ''}</span><b id="rateWord">${you.r != null ? `${you.r}/10 · ${RATING_WORDS[you.r]}` : 'Not rated'}</b></div>
            <div class="rating" id="rating">${Array.from({ length: 10 }, (_, i) => `<button type="button" data-r="${i + 1}" aria-label="Rate ${i + 1} out of 10">${i + 1}</button>`).join('')}</div>
            <div class="you-actions">
              <button class="btn btn-sm ${you.w ? 'on' : ''}" data-s="watched">${you.w ? icons.check : icons.eye} ${you.w ? 'Watched' : 'Mark watched'}</button>
              <button class="btn btn-sm ${you.wl ? 'on' : ''}" data-s="watchlist">${you.wl ? icons.check : icons.plus} Watchlist</button>
              <button class="btn btn-sm ${you.ni ? 'on-bad' : ''}" data-s="ni">${icons.x} ${you.ni ? 'Not interested' : 'Not for me'}</button>
              ${you.r != null ? '<button class="btn btn-sm btn-ghost" data-s="clear">Clear rating</button>' : ''}
            </div>
          </div>

          <div class="m-section"><h3>Synopsis</h3><p class="m-overview">${esc(m.overview || 'No synopsis available.')}</p>
            <div class="crew">${crew.map(([k, v]) => `<div><span>${k}</span>${esc(v)}</div>`).join('')}</div></div>
          ${m.cast.length ? `<div class="m-section"><h3>Cast</h3><div class="cast">${m.cast.map((p) => `<div class="person"><div class="face">${p.profile_path ? `<img loading="lazy" alt="" src="${img(p.profile_path, 'w185')}">` : esc(p.name[0])}</div><b>${esc(p.name)}</b><span>${esc(p.character)}</span></div>`).join('')}</div></div>` : ''}
          ${m.keywords.length ? `<div class="m-section"><h3>Themes</h3><div class="kw">${m.keywords.slice(0, 16).map((k) => `<span class="chip">${esc(k.name)}</span>`).join('')}</div></div>` : ''}
          ${m.imdb_id ? `<div class="m-section" style="font-size:13px"><a href="https://www.imdb.com/title/${esc(m.imdb_id)}/" target="_blank" rel="noopener" style="color:var(--muted);text-decoration:underline">View on IMDb ↗</a></div>` : ''}
        </div>
      </div>
      <div id="moreHost">${prevMore}</div>`;
    if (prevMore) watchImdb($('#moreHost'));

    // Trailer
    const play = () => {
      const hero = $('#mHero'); if (!hero || !m.trailer) return;
      hero.classList.add('playing');
      hero.innerHTML = `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(m.trailer.key)}?autoplay=1&rel=0" title="${esc(m.trailer.name || 'Trailer')}" allow="autoplay; encrypted-media; picture-in-picture; fullscreen" allowfullscreen></iframe>`;
    };
    if ($('#mPlay')) $('#mPlay').onclick = play;
    if (autoplay && m.trailer && window.innerWidth > 700) play();

    // Rating widget
    const rateEl = $('#rating');
    const paint = (n) => $$('button', rateEl).forEach((b) => {
      const r = +b.dataset.r; const lit = n && r <= n;
      b.classList.toggle('lit', !!lit); b.style.background = lit ? ratingColor(n) : '';
    });
    const current = () => (S.inter[m.id] || {}).r;
    paint(current());
    rateEl.addEventListener('pointerover', (e) => { if (e.pointerType !== 'mouse') return; const b = e.target.closest('[data-r]'); if (b) { paint(+b.dataset.r); $('#rateWord').textContent = `${b.dataset.r}/10 · ${RATING_WORDS[+b.dataset.r]}`; } });
    rateEl.addEventListener('pointerleave', () => { const c = current(); paint(c); $('#rateWord').textContent = c != null ? `${c}/10 · ${RATING_WORDS[c]}` : 'Not rated'; });
    rateEl.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-r]'); if (!b) return;
      try { await rate(m.id, +b.dataset.r); renderModal({ ...d, match: null }, {}); } catch (err) { toast(err.message, { err: true }); }
    });
    $$('[data-s]').forEach((b) => b.onclick = async () => {
      const it = S.inter[m.id] || {};
      try {
        if (b.dataset.s === 'clear') await rate(m.id, null);
        else if (b.dataset.s === 'watched') await setStatus(m.id, { watched: !it.w });
        else if (b.dataset.s === 'watchlist') await setStatus(m.id, { watchlist: !it.wl });
        else await setStatus(m.id, { notInterested: !it.ni });
        renderModal(d, {});
      } catch (err) { toast(err.message, { err: true }); }
    });
    if (focusRating) setTimeout(() => { $('#youPanel').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('#rating button')?.focus(); }, 80);
  }

  // ───────────────────────────── boot ─────────────────────────────
  (async () => {
    try { await loadStatus(); } catch (err) {
      app.innerHTML = `<div class="center-screen"><div class="panel"><h1>Can't reach the Reelmind server</h1><p>${esc(err.message)}</p></div></div>`;
      return;
    }
    renderRoute();
  })();
})();
