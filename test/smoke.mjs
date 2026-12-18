// Smoke tests for server.mjs. Run: node test/smoke.mjs
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${!cond && detail ? `  (${detail})` : ''}`);
  if (!cond) failures++;
}

function startServer(args = []) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SERVER, '--port', '0', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stderr.on('data', (d) => (err += d));
    proc.stdout.on('data', (d) => {
      out += d;
      const m = out.match(/listening on http:\/\/127\.0\.0\.1:(\d+)\//);
      if (m) resolve({ proc, port: Number(m[1]) });
    });
    proc.on('exit', (code) => reject(new Error(`server exited ${code}: ${err}`)));
  });
}

function request(port, method, p, { host, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: p, headers: { Host: host ?? `127.0.0.1:${port}`, ...headers } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

// Opens an SSE stream; returns { next(): Promise<{event,data}>, close() }.
function openSse(port, p = '/events') {
  return new Promise((resolve, reject) => {
    const queue = [];
    const waiters = [];
    let buf = '';
    const req = http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      if (res.statusCode !== 200) return reject(new Error(`SSE status ${res.statusCode}`));
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let event = 'message';
          let data = null;
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) data = JSON.parse(line.slice(6));
          }
          if (data === null) continue; // retry: / comments
          const msg = { event, data };
          const w = waiters.shift();
          w ? w(msg) : queue.push(msg);
        }
      });
      resolve({
        next: (ms = 2000) =>
          queue.length
            ? Promise.resolve(queue.shift())
            : new Promise((res2, rej2) => {
                const t = setTimeout(() => rej2(new Error('SSE timeout')), ms);
                waiters.push((m) => (clearTimeout(t), res2(m)));
              }),
        close: () => req.destroy(),
      });
    });
    req.on('error', (e) => {
      if (e.code !== 'ECONNRESET') reject(e);
    });
  });
}

async function main() {
  // ---------- without --static ----------
  const a = await startServer();
  try {
    const p = a.port;

    // 1. live stream receives done
    const s1 = await openSse(p);
    let ev = await s1.next();
    check('1a initial status done=false', ev.event === 'status' && ev.data.done === false, JSON.stringify(ev));
    check('1b POST /done -> 204', (await request(p, 'POST', '/done')).status === 204);
    ev = await s1.next();
    check('1c stream receives done', ev.event === 'done' && ev.data.done === true, JSON.stringify(ev));

    // 2. flag persists for late subscribers
    const s2 = await openSse(p);
    ev = await s2.next();
    check('2  late subscriber gets done immediately', ev.event === 'done' && ev.data.done === true, JSON.stringify(ev));

    check('done carries a numeric at', Number.isSafeInteger(ev.data.at), JSON.stringify(ev));
    const firstAt = ev.data.at;
    let r = await request(p, 'GET', '/status');
    check('/status -> {"done":true,"at":...}', r.status === 200 && JSON.parse(r.body).done === true &&
      JSON.parse(r.body).at === firstAt, r.body);

    // a repeated POST /done while already done is a new signal
    await new Promise((res) => setTimeout(res, 5));
    await request(p, 'POST', '/done');
    ev = await s1.next();
    check('repeated done broadcasts a newer at', ev.event === 'done' && ev.data.at > firstAt, JSON.stringify(ev));
    ev = await s2.next();
    r = await request(p, 'GET', '/status');
    check('/status reflects the newer at', JSON.parse(r.body).at === ev.data.at, r.body);

    // reset
    check('POST /reset -> 204', (await request(p, 'POST', '/reset')).status === 204);
    ev = await s1.next();
    check('reset broadcasts status done=false', ev.event === 'status' && ev.data.done === false, JSON.stringify(ev));
    s1.close();
    s2.close();

    // job isolation
    const sj = await openSse(p, '/events?job=build');
    await sj.next();
    await request(p, 'POST', '/done?id=other');
    await request(p, 'POST', '/done?id=build');
    ev = await sj.next();
    check('job id: done?id=build reaches job=build', ev.event === 'done', JSON.stringify(ev));
    r = await request(p, 'GET', '/status');
    check('job id: default unaffected', JSON.parse(r.body).done === false, r.body);
    sj.close();

    // built-in page
    r = await request(p, 'GET', '/');
    check('GET / serves built-in test page', r.status === 200 && r.body.includes('EventSource'));
    check('GET /nope -> 404', (await request(p, 'GET', '/nope')).status === 404);

    // 5. host check
    r = await request(p, 'GET', '/status', { host: 'evil.example:' + p });
    check('5a bad Host -> 403', r.status === 403);
    r = await request(p, 'GET', '/status', { host: `localhost:${p}` });
    check('5b localhost Host -> 200', r.status === 200);

    // methods
    check('GET /done -> 405', (await request(p, 'GET', '/done')).status === 405);
    check('POST /status -> 405', (await request(p, 'POST', '/status')).status === 405);

    // port already in use
    const code = await new Promise((resolve) => {
      const proc = spawn(process.execPath, [SERVER, '--port', String(p)], { stdio: 'ignore' });
      proc.on('exit', resolve);
    });
    check('port in use -> exit 1', code === 1, `exit ${code}`);
  } finally {
    a.proc.kill();
  }

  // ---------- 4. with --static ----------
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wle-'));
  const root = path.join(tmp, 'site');
  fs.mkdirSync(path.join(root, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.html'), '<p>ROOT_INDEX</p>');
  fs.writeFileSync(path.join(root, 'sub', 'a.js'), 'SUB_JS');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'TOP_SECRET');

  const b = await startServer(['--static', root]);
  try {
    const p = b.port;
    let r = await request(p, 'GET', '/');
    check('4a / -> index.html', r.status === 200 && r.body.includes('ROOT_INDEX') && r.headers['content-type'].startsWith('text/html'));
    r = await request(p, 'GET', '/sub/a.js');
    check('4b /sub/a.js', r.status === 200 && r.body === 'SUB_JS' && r.headers['content-type'].startsWith('text/javascript'));
    check('4c missing file -> 404', (await request(p, 'GET', '/missing.txt')).status === 404);
    check('4d /sub (no index) -> 404', (await request(p, 'GET', '/sub')).status === 404);

    for (const evil of [
      '/../secret.txt',
      '/sub/../../secret.txt',
      '/%2e%2e/secret.txt',
      '/..%2fsecret.txt',
      '/..%5csecret.txt',
      '/sub/..%5c..%5csecret.txt',
      '/%2e%2e%2fsecret.txt',
      '/..%252fsecret.txt',
      '/%00',
    ]) {
      r = await request(p, 'GET', evil);
      check(`4e traversal blocked: ${evil} -> ${r.status}`, r.status !== 200 && !r.body.includes('TOP_SECRET'));
    }

    r = await request(p, 'GET', '/_test');
    check('/_test still available with --static', r.status === 200 && r.body.includes('EventSource'));
    r = await request(p, 'GET', '/status');
    check('API still works with --static', r.status === 200);
  } finally {
    b.proc.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // ---------- config file ----------
  const ctmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wle-cfg-'));
  try {
    fs.mkdirSync(path.join(ctmp, 'www'));
    fs.writeFileSync(path.join(ctmp, 'www', 'index.html'), 'CFG_SITE');
    const cfgPath = path.join(ctmp, 'custom.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        port: 1, // overridden by --port 0 from startServer
        static: 'www', // relative to the config file
        allowedOrigins: ['https://pages.example'],
        paths: { events: '/api/sse', done: '/api/finish', status: '/api/state' },
      }),
    );
    const c = await startServer(['--config', cfgPath]);
    try {
      const p = c.port;
      let r = await request(p, 'GET', '/');
      check('config: relative static dir served', r.status === 200 && r.body === 'CFG_SITE');
      const s = await openSse(p, '/api/sse');
      await s.next();
      check('config: custom done path -> 204', (await request(p, 'POST', '/api/finish')).status === 204);
      const ev = await s.next();
      check('config: custom events path receives done', ev.event === 'done', JSON.stringify(ev));
      s.close();
      r = await request(p, 'GET', '/api/state');
      check('config: custom status path', r.status === 200 && JSON.parse(r.body).done === true);
      check('config: unchanged reset path still default', (await request(p, 'POST', '/reset')).status === 204);
      check('config: old /done no longer an endpoint', (await request(p, 'POST', '/done')).status === 405);
      r = await request(p, 'GET', '/_test');
      check('config: test page uses custom paths', r.body.includes('"/api/sse"') && r.body.includes('"/api/finish"'));

      // CORS
      const allowed = { Origin: 'https://pages.example' };
      const other = { Origin: 'https://evil.example' };
      r = await request(p, 'GET', '/api/state', { headers: allowed });
      check('cors: allowed origin gets ACAO on status', r.headers['access-control-allow-origin'] === 'https://pages.example');
      r = await request(p, 'GET', '/api/state', { headers: other });
      check('cors: other origin gets no ACAO', r.status === 200 && !('access-control-allow-origin' in r.headers));
      const sse = await new Promise((resolve, reject) => {
        const req = http.get(
          { host: '127.0.0.1', port: p, path: '/api/sse', headers: allowed },
          (res) => {
            resolve(res.headers);
            req.destroy();
          },
        );
        req.on('error', (e) => e.code === 'ECONNRESET' || reject(e));
      });
      check('cors: allowed origin gets ACAO on events', sse['access-control-allow-origin'] === 'https://pages.example');
      r = await request(p, 'OPTIONS', '/api/sse', {
        headers: { ...allowed, 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Private-Network': 'true' },
      });
      check('cors: preflight from allowed origin -> 204 + private network',
        r.status === 204 && r.headers['access-control-allow-private-network'] === 'true' &&
        r.headers['access-control-allow-origin'] === 'https://pages.example');
      r = await request(p, 'OPTIONS', '/api/sse', { headers: other });
      check('cors: preflight from other origin -> 403', r.status === 403);
      r = await request(p, 'POST', '/api/finish', { headers: allowed });
      check('cors: done endpoint never sends ACAO', !('access-control-allow-origin' in r.headers));
    } finally {
      c.proc.kill();
    }

    const exitCode = (args) =>
      new Promise((resolve) => {
        const proc = spawn(process.execPath, [SERVER, '--port', '0', ...args], { stdio: 'ignore' });
        proc.on('exit', resolve);
      });
    const bad = (name, content) => {
      const f = path.join(ctmp, name);
      fs.writeFileSync(f, content);
      return f;
    };
    check('config: invalid JSON -> exit 1', (await exitCode(['--config', bad('a.json', '{oops')])) === 1);
    check('config: duplicate path -> exit 1', (await exitCode(['--config', bad('b.json', '{"paths":{"done":"/events"}}')])) === 1);
    check('config: path without / -> exit 1', (await exitCode(['--config', bad('c.json', '{"paths":{"done":"done"}}')])) === 1);
    check('config: unknown path key -> exit 1', (await exitCode(['--config', bad('d.json', '{"paths":{"stop":"/stop"}}')])) === 1);
    check('config: origin with trailing slash -> exit 1',
      (await exitCode(['--config', bad('e.json', '{"allowedOrigins":["https://a.example/"]}')])) === 1);
    check('config: missing --config file -> exit 1', (await exitCode(['--config', path.join(ctmp, 'nope.json')])) === 1);
  } finally {
    fs.rmSync(ctmp, { recursive: true, force: true });
  }

  console.log(failures ? `\n${failures} failure(s)` : '\nall passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
