#!/usr/bin/env node
// screen-nightcap: local "done" signal server for web pages (SSE).
// Zero dependencies. Binds 127.0.0.1 only.
//
//   node server.mjs [--config config.json] [--port 8787] [--static <dir>]
//
// Settings come from config.json (next to this file, or --config <path>);
// --port / --static override it. Default endpoints:
//
//   GET  /events[?job=]   SSE: current state on connect, then changes; ": ping" heartbeat
//   GET  /status[?job=]   {"done": false} or {"done": true, "at": <ms of latest POST /done>}
//   POST /done[?id=]      done=true with a new `at`, broadcast, 204
//   POST /reset[?id=]     done=false, broadcast, 204
//   GET  /_test           built-in SSE test page (always available)
//   GET  /...             files from static dir; without one, / is the test page

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOST = '127.0.0.1';
const DEFAULT_CONFIG_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'config.json');

const DEFAULTS = {
  port: 8787,
  static: null,
  heartbeatMs: 20_000,
  retryMs: 2_000,
  // Other origins (e.g. a page on GitHub Pages) allowed to read /events and /status.
  allowedOrigins: [],
  paths: {
    events: '/events',
    status: '/status',
    done: '/done',
    reset: '/reset',
    testPage: '/_test',
  },
};

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

// ---------- config + args ----------
function parseArgs(argv) {
  const cli = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--config' || a === '-c') cli.config = next();
    else if (a === '--port' || a === '-p') cli.port = Number(next());
    else if (a === '--static' || a === '-s') cli.static = next();
    else if (a === '--help' || a === '-h') {
      console.log('usage: node server.mjs [--config config.json] [--port 8787] [--static <dir>]');
      process.exit(0);
    } else fail(`unknown argument: ${a}`);
  }
  return cli;
}

function loadConfig(cli) {
  const explicit = cli.config !== undefined;
  const configPath = path.resolve(explicit ? cli.config : DEFAULT_CONFIG_PATH);
  let file = {};
  if (fs.existsSync(configPath)) {
    try {
      file = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (e) {
      fail(`cannot parse ${configPath}: ${e.message}`);
    }
  } else if (explicit) {
    fail(`config not found: ${configPath}`);
  }

  const cfg = {
    ...DEFAULTS,
    ...file,
    paths: { ...DEFAULTS.paths, ...(file.paths || {}) },
    configPath: fs.existsSync(configPath) ? configPath : null,
  };
  // relative static dir in the config file is relative to the config file
  if (file.static) cfg.static = path.resolve(path.dirname(configPath), file.static);
  if (cli.port !== undefined) cfg.port = cli.port;
  if (cli.static !== undefined) cfg.static = path.resolve(cli.static);

  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) fail(`invalid port: ${cfg.port}`);
  for (const k of ['heartbeatMs', 'retryMs']) {
    if (!Number.isInteger(cfg[k]) || cfg[k] <= 0) fail(`invalid ${k}: ${cfg[k]}`);
  }
  if (!Array.isArray(cfg.allowedOrigins)) fail('allowedOrigins must be an array');
  for (const o of cfg.allowedOrigins) {
    let origin = null;
    try {
      origin = new URL(o).origin;
    } catch {
      // reported below
    }
    if (typeof o !== 'string' || origin !== o) {
      fail(`invalid allowedOrigins entry: ${JSON.stringify(o)} (use scheme://host[:port], no path or trailing slash)`);
    }
  }
  cfg.allowedOrigins = new Set(cfg.allowedOrigins);
  const seen = new Set();
  for (const [k, v] of Object.entries(cfg.paths)) {
    if (!(k in DEFAULTS.paths)) fail(`unknown paths.${k}`);
    if (typeof v !== 'string' || !/^\/[A-Za-z0-9._~\-/]*$/.test(v)) fail(`invalid paths.${k}: ${JSON.stringify(v)}`);
    if (seen.has(v)) fail(`duplicate path: ${v}`);
    seen.add(v);
  }
  if (cfg.static !== null) {
    let real;
    try {
      real = fs.realpathSync(cfg.static);
    } catch {
      fail(`static dir not found: ${cfg.static}`);
    }
    if (!fs.statSync(real).isDirectory()) fail(`not a directory: ${cfg.static}`);
    cfg.static = real;
  }
  return cfg;
}

const opts = loadConfig(parseArgs(process.argv.slice(2)));
const P = opts.paths;

// ---------- state ----------
/** @type {Map<string, {done: boolean, clients: Set<http.ServerResponse>}>} */
const jobs = new Map();

function getJob(id) {
  let job = jobs.get(id);
  if (!job) {
    job = { done: false, at: null, clients: new Set() };
    jobs.set(id, job);
  }
  return job;
}

function jobIdFrom(url) {
  return url.searchParams.get('job') || url.searchParams.get('id') || 'default';
}

function sseSend(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Public state: `at` (ms epoch of the latest POST /done) identifies each done signal. */
function stateOf(job) {
  return job.done ? { done: true, at: job.at } : { done: false };
}

function setDone(id, done) {
  const job = getJob(id);
  job.done = done;
  job.at = done ? Date.now() : null;
  for (const res of job.clients) sseSend(res, done ? 'done' : 'status', stateOf(job));
}

// ---------- handlers ----------
/**
 * Let an allowed cross-origin page read this response. Same-origin requests need nothing.
 * @returns {boolean} whether the request came from an allowed other origin
 */
function applyCors(req, res) {
  res.setHeader('Vary', 'Origin');
  const origin = req.headers.origin;
  if (!origin || !opts.allowedOrigins.has(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  return true;
}

/** Preflight for /events and /status, including Chrome's Private Network Access header. */
function handlePreflight(req, res) {
  if (!applyCors(req, res)) return sendText(res, 403, 'Forbidden: origin not allowed');
  res.writeHead(204, {
    'Access-Control-Allow-Methods': 'GET, HEAD',
    'Access-Control-Allow-Headers': req.headers['access-control-request-headers'] || '',
    'Access-Control-Allow-Private-Network': 'true',
    'Access-Control-Max-Age': '600',
  });
  res.end();
}

function handleEvents(req, res, id) {
  const job = getJob(id);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`retry: ${opts.retryMs}\n\n`);
  sseSend(res, job.done ? 'done' : 'status', stateOf(job));
  job.clients.add(res);
  req.socket.setKeepAlive(true);
  req.on('close', () => job.clients.delete(res));
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendText(res, status, text) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

function isInside(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function serveStatic(req, res, root, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  if (rel.includes('\0')) return sendText(res, 400, 'Bad Request');

  let target = path.resolve(root, '.' + path.posix.sep + rel);
  if (!isInside(root, target)) return sendText(res, 403, 'Forbidden');

  let stat;
  try {
    // realpath also defeats symlinks pointing outside root
    target = fs.realpathSync(target);
    if (!isInside(root, target)) return sendText(res, 403, 'Forbidden');
    stat = fs.statSync(target);
    if (stat.isDirectory()) {
      target = fs.realpathSync(path.join(target, 'index.html'));
      if (!isInside(root, target)) return sendText(res, 403, 'Forbidden');
      stat = fs.statSync(target);
    }
  } catch {
    return sendText(res, 404, 'Not Found');
  }
  if (!stat.isFile()) return sendText(res, 404, 'Not Found');

  res.writeHead(200, {
    'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(target)
    .on('error', () => res.destroy())
    .pipe(res);
}

function serveTestPage(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(TEST_PAGE),
    'Cache-Control': 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : TEST_PAGE);
}

// ---------- server ----------
let actualPort = opts.port;

function hostAllowed(hostHeader) {
  if (!hostHeader) return false;
  const h = hostHeader.toLowerCase();
  return h === `127.0.0.1:${actualPort}` || h === `localhost:${actualPort}`;
}

const server = http.createServer((req, res) => {
  // DNS rebinding guard
  if (!hostAllowed(req.headers.host)) return sendText(res, 403, 'Forbidden: bad Host header');

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  const { pathname } = url;
  const m = req.method;

  if (pathname === P.events) {
    if (m === 'OPTIONS') return handlePreflight(req, res);
    if (m !== 'GET') return methodNotAllowed(res, 'GET');
    applyCors(req, res);
    return handleEvents(req, res, jobIdFrom(url));
  }
  if (pathname === P.status) {
    if (m === 'OPTIONS') return handlePreflight(req, res);
    if (m !== 'GET' && m !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    applyCors(req, res);
    return sendJson(res, 200, stateOf(getJob(jobIdFrom(url))));
  }
  if (pathname === P.done || pathname === P.reset) {
    if (m !== 'POST') return methodNotAllowed(res, 'POST');
    req.resume(); // discard any body
    setDone(jobIdFrom(url), pathname === P.done);
    res.writeHead(204);
    return res.end();
  }

  if (m !== 'GET' && m !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
  if (pathname === P.testPage) return serveTestPage(req, res);
  if (opts.static) return serveStatic(req, res, opts.static, pathname);
  if (pathname === '/') return serveTestPage(req, res);
  return sendText(res, 404, 'Not Found');
});

function methodNotAllowed(res, allow) {
  res.setHeader('Allow', allow);
  sendText(res, 405, 'Method Not Allowed');
}

const heartbeat = setInterval(() => {
  for (const job of jobs.values()) for (const res of job.clients) res.write(': ping\n\n');
}, opts.heartbeatMs);
heartbeat.unref();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') fail(`port ${opts.port} on ${HOST} is already in use`);
  fail(err.message);
});

server.listen(opts.port, HOST, () => {
  actualPort = server.address().port;
  console.log(`listening on http://${HOST}:${actualPort}/`);
  console.log(`config: ${opts.configPath ?? '(none, using defaults)'}`);
  console.log(opts.static ? `static: ${opts.static}` : 'static: (none, / serves built-in test page)');
  console.log(`endpoints: ${Object.entries(P).map(([k, v]) => `${k}=${v}`).join('  ')}`);
});

function shutdown() {
  for (const job of jobs.values()) for (const res of job.clients) res.end();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// ---------- built-in test page ----------
const TEST_PAGE = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>screen-nightcap 測試頁</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 40rem; margin: 2rem auto; padding: 0 1rem; color: #222; }
  .row { display: flex; gap: .5rem; align-items: center; margin: .4rem 0; }
  .pill { padding: .1rem .6rem; border-radius: 999px; background: #eee; font-weight: 600; }
  .ok { background: #d7f5dd; color: #145a24; }
  .warn { background: #fff1c7; color: #6b4e00; }
  .bad { background: #fbd9d9; color: #7a1414; }
  #log { background: #f6f6f6; padding: .6rem; height: 14rem; overflow: auto; font: 12px/1.4 ui-monospace, monospace; white-space: pre-wrap; }
  button { font: inherit; padding: .25rem .8rem; }
  code { background: #f0f0f0; padding: 0 .25rem; }
</style>
</head>
<body>
<h1>screen-nightcap 測試頁</h1>
<p>只驗證 SSE，不含 wake lock。job：<code id="job"></code></p>
<div class="row">連線：<span id="conn" class="pill warn">連線中</span></div>
<div class="row">狀態：<span id="state" class="pill">未知</span></div>
<div class="row"><button id="done">POST /done</button><button id="reset">POST /reset</button></div>
<p>或在終端機：<code id="curl"></code></p>
<div id="log"></div>
<script>
  const P = __PATHS__;
  const job = new URLSearchParams(location.search).get('job') || 'default';
  const q = job === 'default' ? '' : '?job=' + encodeURIComponent(job);
  const $ = (id) => document.getElementById(id);
  $('job').textContent = job;
  $('curl').textContent = 'curl -X POST ' + location.origin + P.done + q;
  const log = (s) => { $('log').textContent += new Date().toLocaleTimeString() + '  ' + s + '\\n'; $('log').scrollTop = 1e9; };
  const setPill = (el, text, cls) => { el.textContent = text; el.className = 'pill ' + (cls || ''); };
  const showState = (done) => setPill($('state'), done ? '已完成' : '未完成', done ? 'ok' : '');

  const es = new EventSource(P.events + q);
  es.onopen = () => { setPill($('conn'), '已連線', 'ok'); log('open'); };
  es.onerror = () => {
    const closed = es.readyState === EventSource.CLOSED;
    setPill($('conn'), closed ? '已關閉' : '重連中', closed ? 'bad' : 'warn');
    log('error (readyState=' + es.readyState + ')');
  };
  es.addEventListener('status', (e) => { const d = JSON.parse(e.data); showState(d.done); log('status ' + e.data); });
  es.addEventListener('done', (e) => { showState(true); log('done ' + e.data); });

  const post = (p) => fetch(p + q, { method: 'POST' }).then((r) => log('POST ' + p + ' -> ' + r.status), (e) => log('POST ' + p + ' failed: ' + e));
  $('done').textContent = 'POST ' + P.done;
  $('reset').textContent = 'POST ' + P.reset;
  $('done').onclick = () => post(P.done);
  $('reset').onclick = () => post(P.reset);
</script>
</body>
</html>
`.replace('__PATHS__', () => JSON.stringify(P));
