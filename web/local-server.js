'use strict';

/**
 * NOVA AI — Local-First Full-Stack Server (Frontend + Backend API)
 * Serves `web/` static files with production-parity security headers (CSP, X-Frame-Options)
 * AND mounts real `/api/auth`, `/api/agent`, `/api/zandila`, and `/api/nova` handlers locally.
 *
 * Security:
 * - Binds STRICTLY to 127.0.0.1 (never 0.0.0.0 / never exposed to LAN or internet).
 * - Loads local secrets from gitignored `web/.env.local` (skips `[SENSITIVE]` placeholders).
 * - Never modifies production Vercel fail-closed logic in `web/lib/auth.js` or `web/lib/guard.js`.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

const WEB_DIR = __dirname;
const REPO_DIR = path.resolve(WEB_DIR, '..');
const HOST = '127.0.0.1';
const PORT = Number(process.env.NOVA_LOCAL_PORT || 3000);

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const out = {};
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    // Skip Vercel CLI sensitive placeholders so invalid strings are never sent to external APIs
    if (!val || val === '[SENSITIVE]') continue;
    out[key] = val;
  }
  return out;
}

function loadLocalEnv() {
  const candidates = [
    path.join(REPO_DIR, '.env.local'),
    path.join(WEB_DIR, '.env.local')
  ];
  const merged = {};
  for (const p of candidates) {
    Object.assign(merged, parseEnvFile(p));
  }
  for (const [k, v] of Object.entries(merged)) {
    if (process.env[k] === undefined || process.env[k] === '' || process.env[k] === '[SENSITIVE]') {
      process.env[k] = v;
    }
  }
  // Keep local loopback runtime usable online & offline without relaxing Vercel production code
  process.env.NOVA_LOCAL_MODE = 'true';
  process.env.VERCEL_ENV = 'development';
  if (String(process.env.NOVA_LOCAL_STRICT_AUTH || '').toLowerCase() !== 'true') {
    process.env.NOVA_FAIL_CLOSED = 'false';
    process.env.NOVA_AUTH_REQUIRED = 'false';
  }
}

loadLocalEnv();

const authHandler = require('./api/auth');
const agentHandler = require('./api/agent');
const zandilaHandler = require('./api/zandila');
const novaHandler = require('./api/nova');
const { getApiKey } = require('./lib/gemini');
const { hasRedis } = require('./lib/guard');

const API_ROUTES = new Map([
  ['/api/auth', authHandler],
  ['/api/agent', agentHandler],
  ['/api/zandila', zandilaHandler],
  ['/api/nova', novaHandler]
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8'
};

// Mirror exact security headers from web/vercel.json
function loadSecurityHeaders() {
  const fallback = [
    { key: 'Permissions-Policy', value: 'microphone=(self), camera=(self), display-capture=(self)' },
    { key: 'X-Content-Type-Options', value: 'nosniff' },
    { key: 'Referrer-Policy', value: 'no-referrer' },
    { key: 'X-Frame-Options', value: 'DENY' },
    {
      key: 'Content-Security-Policy',
      value: "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob: https:; media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' blob: data: https://generativelanguage.googleapis.com wss://generativelanguage.googleapis.com https://script.google.com https://script.googleusercontent.com https://cdn.jsdelivr.net https://tessdata.projectnaptha.com http://127.0.0.1:47821 http://localhost:47821; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    }
  ];
  try {
    const vj = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'vercel.json'), 'utf8'));
    const hdrs = vj?.headers?.[0]?.headers;
    if (Array.isArray(hdrs) && hdrs.length) return hdrs;
  } catch (e) {}
  return fallback;
}

const SECURITY_HEADERS = loadSecurityHeaders();

function applySecurityHeaders(res) {
  for (const h of SECURITY_HEADERS) {
    res.setHeader(h.key, h.value);
  }
}

function sendJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(obj));
}

function createLocalWebServer({ port = PORT } = {}) {
  const server = http.createServer(async (req, res) => {
    try {
      const activePort = (server.address() && server.address().port) || port;
      const hostHdr = String(req.headers.host || '').toLowerCase();
      const parsedUrl = new URL(req.url || '/', `http://${HOST}:${activePort}`);
      const pathname = decodeURIComponent(parsedUrl.pathname);

      // Canonicalize http://localhost:<port> GET navigations to http://127.0.0.1:<port>
      // so NOVA Web and Desktop Companion (127.0.0.1:47821) stay strictly same-site for HttpOnly auto-connect cookies.
      if (req.method === 'GET' && !pathname.startsWith('/api/') && hostHdr.startsWith('localhost:')) {
        res.statusCode = 302;
        res.setHeader('Location', `http://${HOST}:${activePort}${parsedUrl.pathname}${parsedUrl.search}`);
        res.end();
        return;
      }

      // Local-first status endpoint (zero secrets returned)
      if (pathname === '/api/local-status') {
        const key = getApiKey(process.env);
        return sendJson(res, 200, {
          ok: true,
          localMode: true,
          origin: `http://${HOST}:${activePort}`,
          geminiConfigured: Boolean(key && key !== '[SENSITIVE]'),
          redisConfigured: hasRedis(process.env),
          companionUrl: 'http://127.0.0.1:47821',
          ollamaUrl: 'http://127.0.0.1:11434',
          branch: 'feat/oss-openjarvis-openultron'
        });
      }

      // Mount Vercel-compatible API handlers
      const apiHandler = API_ROUTES.get(pathname);
      if (apiHandler) {
        req.query = Object.fromEntries(parsedUrl.searchParams.entries());
        await apiHandler(req, res);
        return;
      }

      if (pathname.startsWith('/api/')) {
        return sendJson(res, 404, { ok: false, error: 'Endpoint API tidak ditemukan: ' + pathname });
      }

      // Static file serving strictly inside web/ (blocks path traversal, .env, api/, lib/)
      applySecurityHeaders(res);
      const rawPathOnly = String(req.url || '/').split('?')[0];
      const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      if (
        /(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(rawPathOnly) ||
        /%2e%2e/i.test(rawPathOnly) ||
        cleanRel.startsWith('.') ||
        cleanRel.includes('..') ||
        /^api(\/|$)/i.test(cleanRel) ||
        /^lib(\/|$)/i.test(cleanRel) ||
        /^local-server\.js$/i.test(cleanRel) ||
        /\.env/i.test(cleanRel)
      ) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Forbidden');
        return;
      }

      const fullPath = path.resolve(WEB_DIR, cleanRel);
      const relCheck = path.relative(WEB_DIR, fullPath);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck) || !fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Not Found');
        return;
      }

      const ext = path.extname(fullPath).toLowerCase();
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
      res.setHeader('Cache-Control', ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600');
      fs.createReadStream(fullPath).pipe(res);
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'Kesalahan server lokal: ' + String(err && err.message || err) });
      }
    }
  });

  return server;
}

if (require.main === module) {
  const stateDir = path.join(os.homedir(), '.nova-companion');
  try { fs.mkdirSync(stateDir, { recursive: true }); } catch (e) {}
  const pidPath = path.join(stateDir, 'web-local.pid');
  const server = createLocalWebServer({ port: PORT });

  server.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      console.error(`[NOVA Local] Port ${PORT} sudah digunakan. Kemungkinan NOVA Local Server sudah berjalan.`);
      process.exit(0);
    }
    console.error('[NOVA Local] Gagal memulai server:', err && err.message || err);
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    try { fs.writeFileSync(pidPath, String(process.pid), 'utf8'); } catch (e) {}
    const hasGemini = Boolean(getApiKey(process.env) && getApiKey(process.env) !== '[SENSITIVE]');
    console.log('====================================================');
    console.log(' NOVA AI Local-First Full-Stack Server Aktif');
    console.log('====================================================');
    console.log(` URL Aplikasi  : http://${HOST}:${PORT}`);
    console.log(` Companion URL : http://127.0.0.1:47821`);
    console.log(` Gemini Cloud  : ${hasGemini ? 'TERKONFIGURASI' : 'BELUM DIISI (isi GEMINI_API_KEY di web/.env.local)'}`);
    console.log(` Redis Cloud   : ${hasRedis(process.env) ? 'TERKONFIGURASI' : 'OPSIONAL (fallback lokal)'}`);
    console.log('====================================================');
  });

  const shutdown = () => {
    try { if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath); } catch (e) {}
    try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch (e) {}
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createLocalWebServer, loadLocalEnv, parseEnvFile };
