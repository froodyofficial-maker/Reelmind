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

  async function api(path, { method = 'GET', body } = {}) {
    const res = await fetch(path, {
      method,
      headers: body ? { 'content-type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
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
    if (it.r != null) return `<span class="you-badge" style="background:${ratingColor(it.r)}">You ★ ${it.r}</span>`;
    if (it.ni) return '<span class="you-badge ni">Not for me</span>';
    if (it.seed) return '<span class="you-badge">Favorite</span>';
    if (it.w) return '<span class="you-badge wl">Watched</span>';
    if (it.wl) return '<span class="you-badge wl">On watchlist</span>';
    return '';
  }

  function card(m, { why = true, quick = true, match = true } = {}) {
    const key = m.imdb_id || `m:${m.id}`;
    const it = S.inter[m.id];
    const sub = [m.year, (m.genres || []).slice(0, 2).join(', ')].filter(Boolean).join(' · ');
    const reason = why && m.reasons && m.reasons[0];
    return `
    <article class="card" data-id="${m.id}" tabindex="0" aria-label="${esc(m.title)}">
      <div class="poster">
        <div class="ph">${esc(m.title)}</div>
        ${m.poster_path ? `<img loading="lazy" alt="" src="${img(m.poster_path, 'w342')}" srcset="${posterSet(m.poster_path)}" sizes="(max-width: 600px) 34vw, 190px">` : ''}
        <div class="badge-row">
          <span class="imdb pending" data-imdb="${esc(key)}" data-tmdb="${m.vote_average || 0}"></span>
          <span class="you-slot">${youBadge(m.id)}</span>
        </div>
        ${match && m.match && !it ? `<span class="match">${m.match}% match</span>` : ''}
        ${quick ? `<div class="quick">
          <button type="button" data-q="watchlist" title="${it && it.wl ? 'Remove from watchlist' : 'Add to watchlist'}" aria-label="Watchlist">${it && it.wl ? icons.check : icons.plus}</button>
          <button type="button" data-q="seen" title="Seen it — rate it" aria-label="Seen it">${icons.eye}</button>
          <button type="button" data-q="ni" title="Not interested" aria-label="Not interested">${icons.x}</button>
        </div>` : ''}
      </div>
      <div class="card-meta">
        <div class="card-title">${esc(m.title)}</div>
        <div class="card-sub">${esc(sub)}</div>
        ${reason ? `<div class="card-why">${esc(reason)}</div>` : ''}
      </div>
    </article>`;
  }

  function refreshCardBadges(id) {
    for (const c of $$(`.card[data-id="${id}"]`)) {
      const slot = $('.you-slot', c); if (slot) slot.innerHTML = youBadge(id);
      const it = S.inter[id];
      const wl = $('[data-q="watchlist"]', c); if (wl) wl.innerHTML = it && it.wl ? icons.check : icons.plus;
      if (it) $('.match', c)?.remove();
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
      <div class="scroller">${row.items.map((m) => card(m, { why: row.kind !== 'seed' && row.kind !== 'watchlist' })).join('')}</div>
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

    const views = { setup: viewSetup, profiles: viewProfiles, onboarding: viewOnboarding, home: viewHome, search: viewSearch, library: viewLibrary, taste: viewTaste, settings: viewSettings };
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
      <p>Reelmind runs entirely on your machine. It uses two free APIs: TMDb for posters, cast, trailers and discovery, and OMDb for real IMDb ratings. Your keys are stored only in your local data folder.</p>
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
        <div class="why-chips">${(h.reasons || []).map((r) => `<span class="chip accent">${esc(r)}</span>`).join('')}</div>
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
        <button class="btn btn-sm btn-ghost" id="rebuildBtn" style="margin-left:auto">${icons.refresh} Refresh picks</button>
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
      $('#sgrid').insertAdjacentHTML('beforeend', d.results.map((m) => card(m, { why: true })).join(''));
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
      <div class="grid">${list.map((m) => card(m, { why: false, match: false })).join('') || `<div class="empty"><h3>Nothing here yet</h3><p>${tab === 'watchlist' ? 'Hit + on any movie to save it for later.' : 'Rate movies from their detail page.'}</p></div>`}</div>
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

  // ───────────────────────────── settings ─────────────────────────────
  async function viewSettings() {
    const keys = await api('/api/keys');
    const s = S.me.settings;
    app.innerHTML = `<div class="page"><div class="page-head"><div><span class="eyebrow">Settings</span><h1>${esc(S.me.name)}'s settings</h1></div></div>
    <div class="settings">
      <div class="box"><h3>Discovery</h3><p>How far off the beaten path should recommendations go? Reelmind never uses trending or sponsored lists either way.</p>
        <form id="discForm">
          <div class="slider-wrap">
            <input type="range" min="0" max="1" step="0.05" name="discovery" value="${s.discovery}" aria-label="Discovery level">
            <div class="slider-labels"><span>Crowd-pleasers OK</span><span>Balanced</span><span>Deep cuts only</span></div>
          </div>
          <div class="field"><label for="minVotes">Minimum votes on TMDb</label>
            <select class="select" id="minVotes" name="minVotes">${[25, 50, 100, 250, 500, 1000].map((v) => `<option value="${v}" ${+s.minVotes === v ? 'selected' : ''}>${v}+ votes ${v <= 50 ? '(very obscure allowed)' : v >= 500 ? '(well-known only)' : ''}</option>`).join('')}</select>
            <span class="hint">Filters out films with too few ratings to judge.</span></div>
          <div class="inline"><button class="btn btn-primary" type="submit">Save & rebuild picks</button></div>
        </form>
      </div>
      <div class="box"><h3>Profile</h3><p>Rename or set a password for this profile.</p>
        <form id="profForm">
          <div class="field"><label for="sname">Name</label><input class="input" id="sname" name="name" value="${esc(S.me.name)}" maxlength="40"></div>
          <div class="field"><label for="spass">New password</label><input class="input" id="spass" name="password" type="password" autocomplete="new-password" placeholder="${S.me.hasPassword ? 'Leave blank to keep · type a space to remove' : 'Leave blank for none'}"></div>
          <div class="inline"><button class="btn" type="submit">Save profile</button></div>
        </form>
      </div>
      <div class="box"><h3>API keys</h3><p>Shared by all profiles on this machine.</p>
        <div style="display:grid;gap:10px;margin-bottom:16px">
          <div class="keyline"><span class="${keys.tmdb ? 'ok-dot' : 'no-dot'}"></span>TMDb <code>${esc(keys.tmdb || 'not set')}</code>${keys.fromEnv.tmdb ? ' (from env)' : ''}</div>
          <div class="keyline"><span class="${keys.omdb ? 'ok-dot' : 'no-dot'}"></span>OMDb <code>${esc(keys.omdb || 'not set — IMDb ratings off')}</code>${keys.fromEnv.omdb ? ' (from env)' : ''}</div>
        </div>
        <a class="btn" href="#/setup">Change API keys</a>
      </div>
      <div class="box"><h3>Danger zone</h3><p>Reset wipes your ratings and favorites and restarts onboarding. Deleting removes this profile entirely.</p>
        <div class="inline"><button class="btn btn-danger" id="resetBtn">Reset taste profile</button><button class="btn btn-danger" id="delBtn">Delete profile</button></div>
      </div>
    </div></div>`;

    $('#discForm').onsubmit = async (e) => {
      e.preventDefault();
      const { me } = await api('/api/me', { method: 'PATCH', body: { settings: { discovery: +e.target.discovery.value, minVotes: +e.target.minVotes.value } } });
      setMe(me); S.recsStale = true; toast('Saved — rebuilding your picks'); go('#/home');
    };
    $('#profForm').onsubmit = async (e) => {
      e.preventDefault();
      const body = { name: e.target.name.value };
      const pw = e.target.password.value;
      if (pw) body.password = pw.trim() ? pw : '';
      const { me } = await api('/api/me', { method: 'PATCH', body });
      setMe(me); toast('Profile saved'); viewSettings();
    };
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
        <div class="scroller">${r.items.map((m) => card(m, { why: true })).join('')}</div></section>`;
      watchImdb($('#moreHost'));
    }).catch(() => {});
  }

  function renderModal(d, { focusRating, autoplay }) {
    const m = d.movie; const imdb = d.imdb; const you = S.inter[m.id] || {};
    const prevMore = $('#moreHost') ? $('#moreHost').innerHTML : '';
    const facts = [m.year, imdb && imdb.rated ? `<span class="cert">${esc(imdb.rated)}</span>` : '', fmtRuntime(m.runtime), m.genres.map((g) => esc(g.name)).join(', '), m.spoken_languages && m.spoken_languages[0] && m.original_language !== 'en' ? esc(m.spoken_languages[0]) : '']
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
