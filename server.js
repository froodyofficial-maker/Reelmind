'use strict';
/**
 * Reelmind — your private movie recommender.
 * Local server: zero dependencies, run with `node server.js` (Node 18.17+).
 * All the app logic lives in lib/api.js, which the GitHub Pages build also runs in the browser.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const { flushAll, DATA_DIR } = require('./lib/store');
const { ApiError } = require('./lib/util');
const auth = require('./lib/auth');
const { createApi } = require('./lib/api');

const PORT = Number(process.env.PORT) || 4747;
const HOST = process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const api = createApi({
  env: { TMDB_API_KEY: process.env.TMDB_API_KEY, OMDB_API_KEY: process.env.OMDB_API_KEY },
  auth,
});

function send(res, status, body, headers = {}) {
  const isJson = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'content-type': isJson ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readBody(req) {
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 1e6) throw new ApiError('Body too large', 413); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new ApiError('Invalid JSON body', 400); }
}

/** Cookie-backed session for one request. */
function sessionFor(req, res) {
  const sid = auth.parseCookies(req.headers.cookie).rm_sid;
  return {
    get: () => api.sessions.lookup(sid),
    set: (userId) => {
      if (userId) {
        const token = api.sessions.create(userId);
        res.setHeader('set-cookie', `rm_sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`);
      } else {
        api.sessions.destroy(sid);
        res.setHeader('set-cookie', 'rm_sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
      }
    },
  };
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };

function serveStatic(req, res, pathname) {
  const p = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  let file = path.join(PUBLIC_DIR, p);
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden');
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
  const ext = path.extname(file);
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300' });
  fs.createReadStream(file).pipe(res);
}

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
    const body = req.method === 'GET' ? {} : await readBody(req);
    const out = await api.handle(req.method, pathname, url.searchParams, body, { session: sessionFor(req, res) });
    return send(res, 200, out);
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) console.error('[error]', req.method, pathname, err);
    send(res, status, { error: err.message || 'Server error', code: err.code });
  }
});

server.listen(PORT, HOST, () => {
  const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
  console.log(`\n  🎬  Reelmind is running →  http://${shown}:${PORT}\n      data folder: ${DATA_DIR}\n`);
  if (!api.hasTmdbKey()) console.log('      First run: open the URL above and paste your TMDb + OMDb API keys.\n');
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flushAll(); process.exit(0); });
process.on('exit', () => { try { flushAll(); } catch { /* ignore */ } });
