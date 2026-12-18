import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import test from 'node:test';
import { createApp } from '../server.mjs';

async function start(t, options) {
  const app = createApp({ fetchImpl: async () => Response.json([]), ...options });
  t.after(() => new Promise((resolve) => app.server.close(resolve)));
  app.server.listen(0, 'localhost');
  await once(app.server, 'listening');
  const { address, port, family } = app.server.address();
  const origin = `http://${family === 'IPv6' ? `[${address}]` : address}:${port}`;
  return { ...app, origin, get: (path, options) => fetch(`${origin}${path}`, options) };
}

function assertSecurityHeaders(response) {
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(response.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  assert.match(response.headers.get('content-security-policy'), /^default-src 'self'; script-src 'self';/);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'; form-action 'none'$/);
}

test('啟動即抓取，健康檢查及有無快照的 JSON 都帶安全標頭', async (t) => {
  let complete;
  const upstream = new Promise((resolve) => { complete = resolve; });
  const app = await start(t, {
    gatusUrl: 'http://gatus.example.invalid',
    fetchImpl: (url, { signal, redirect }) => {
      assert.ok(signal instanceof AbortSignal);
      assert.equal(redirect, 'error');
      if (url.pathname === '/metrics') {
        assert.equal(url.href, 'http://gatus.example.invalid/metrics');
        return new Response('');
      }
      assert.equal(url.href, 'http://gatus.example.invalid/api/v1/endpoints/statuses?page=1&pageSize=100');
      return upstream;
    },
  });
  const health = await app.get('/healthz');
  assert.equal(health.status, 200);
  assert.match(health.headers.get('content-type'), /^text\/plain/);
  assert.equal(await health.text(), 'ok');
  assertSecurityHeaders(health);

  const pending = await app.get('/api/status.json');
  assert.equal(pending.status, 503);
  assert.equal(pending.headers.get('cache-control'), 'max-age=15');
  assert.deepEqual(await pending.json(), { error: 'unavailable' });
  assertSecurityHeaders(pending);

  complete(Response.json([]));
  await app.refresh();
  const ready = await app.get('/api/status.json');
  assert.equal(ready.status, 200);
  assert.equal(ready.headers.get('cache-control'), 'max-age=15');
  assert.equal((await ready.json()).summary.total, 0);
  assertSecurityHeaders(ready);
});

test('靜態路徑拒絕穿越、不存在的檔案及非 GET／HEAD 方法', async (t) => {
  const app = await start(t);
  for (const path of ['/../healthz', '/%2e%2e/healthz', '/%2e%2e/server.mjs', '/a%2f%2e%2e%2fserver.mjs',
    '/%2e%2e%5cserver.mjs', '/%00.js', '/absent.css']) {
    // node:http 不會像 fetch 一樣預先正規化 dot segment。
    const status = await new Promise((resolve, reject) => {
      request(app.origin, { path }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject).end();
    });
    assert.equal(status, 404, path);
  }
  const rejected = await app.get('/', { method: 'POST' });
  assert.equal(rejected.status, 405);
  assert.equal(rejected.headers.get('allow'), 'GET, HEAD');
  assertSecurityHeaders(rejected);
  assert.equal(await (await app.get('/healthz', { method: 'HEAD' })).text(), '');
});

test('上游 HTTP 錯誤、格式錯誤或逾時時保留快照且只記錯誤類別', async (t) => {
  const errors = [];
  let mode = 'success';
  const app = await start(t, {
    timeoutMs: 30,
    now: () => new Date('2026-01-02T00:00:00Z'),
    logError: (message) => errors.push(message),
    fetchImpl: async (url, { signal }) => {
      if (url.pathname === '/metrics') return new Response('');
      if (mode === 'http') return new Response('https://probe.example.invalid', { status: 502 });
      if (mode === 'invalid') return Response.json({ url: 'https://probe.example.invalid' });
      if (mode === 'timeout') {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      }
      return Response.json([{ group: 'S-01', name: 's01-a', results: [] }]);
    },
  });
  await app.refresh();
  const first = await (await app.get('/api/status.json')).json();
  assert.equal(first.summary.total, 1);
  for (mode of ['http', 'invalid', 'timeout']) {
    await app.refresh();
    const response = await app.get('/api/status.json');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), first);
  }
  assert.deepEqual(errors, ['Gatus: HTTP 502', 'Gatus: TypeError', 'Gatus: TimeoutError']);
});

test('憑證資料只公開天數；metrics 失敗時仍更新狀態且清除舊憑證天數', async (t) => {
  const metrics = await readFile(new URL('./fixtures/gatus-metrics.prom', import.meta.url), 'utf8');
  const errors = [];
  let mode = 'ok';
  const app = await start(t, {
    timeoutMs: 30,
    logError: (message) => errors.push(message),
    fetchImpl: async (url, { signal, redirect }) => {
      assert.equal(redirect, 'error');
      if (url.pathname !== '/metrics') {
        return Response.json([{
          group: 'S-04', name: 's04-b',
          results: [{ success: mode === 'ok', timestamp: '2026-01-02T00:00:00Z' }],
        }]);
      }
      if (mode === 'http') return new Response(metrics, { status: 503 });
      if (mode === 'timeout') {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      }
      return new Response(metrics);
    },
  });
  await app.refresh();
  const response = await app.get('/api/status.json');
  assert.equal(response.status, 200);
  const body = await response.text();
  for (const forbidden of ['https://secret.example', 'secret.example', 'private-sample-key',
    'gatus_results_certificate_expiration_seconds', metrics]) {
    assert.ok(!body.includes(forbidden));
  }
  const first = JSON.parse(body);
  assert.equal(first.stations[0].certDays, 121);
  assert.equal(first.summary.certMinDays, 121);
  assert.equal(first.summary.normal, 1);

  for (mode of ['http', 'timeout']) {
    await app.refresh();
    const fallback = await app.get('/api/status.json');
    assert.equal(fallback.status, 200);
    const { summary, stations } = await fallback.json();
    assert.equal(summary.abnormal, 1);
    assert.equal(summary.certMinDays, null);
    assert.equal(summary.certWarn, 0);
    assert.equal(stations[0].certDays, null);
  }
  assert.deepEqual(errors, ['Gatus metrics: HTTP 503', 'Gatus metrics: TimeoutError']);
});

test('不合法的上游網址只記錯誤類別', async (t) => {
  const errors = [];
  const app = await start(t, {
    gatusUrl: 'invalid:fake-key-1',
    logError: (message) => errors.push(message),
  });
  assert.equal((await app.get('/healthz')).status, 200);
  assert.equal((await app.get('/api/status.json')).status, 503);
  assert.deepEqual(errors, ['Gatus metrics: TypeError', 'Gatus: TypeError']);
});
