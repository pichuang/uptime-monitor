import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inspectTarget } from '../scripts/lib/network.mjs';
import { main } from '../scripts/probe.mjs';

const secret = 'https://probe.example.com/path';
const endpoint = new URL(secret);
const fixedNow = () => new Date('2026-03-01T16:00:00.000Z');
const entrypoint = new URL('../scripts/probe.mjs', import.meta.url);

function fakeProbe(attempts, certificate = null, options = {}) {
  let time = 0;
  const calls = [];
  const waits = [];
  const dependencies = {
    fetchImpl: async (url, options) => {
      const { status, error, ms, response } = attempts[calls.length];
      calls.push({ url, options });
      time += ms ?? 50;
      if (error !== undefined) throw error;
      return response ?? { status };
    },
    readCertificate: async () => certificate,
    now: fixedNow,
    monotonicNow: () => time,
    sleep: async (ms) => { waits.push(ms); },
  };
  return { calls, waits, result: inspectTarget(endpoint, { ...dependencies, ...options }) };
}

test('HTTP classes, latency boundary and certificate expiry determine status', async (t) => {
  for (const [httpStatus, ms, certDays, status, error, count] of [
    [200, 3_000, 14, 'up', null, 1],
    [204, 50, null, 'up', null, 1],
    [302, 50, null, 'up', null, 1],
    [200, 3_001, null, 'degraded', null, 1],
    [304, 50, 13, 'degraded', null, 1],
    [200, 50, -1, 'degraded', null, 1],
    [404, 50, 13, 'down', 'http', 1],
    [503, 50, null, 'down', 'http', 2],
  ]) {
    await t.test(`${httpStatus}, ${ms} ms, cert ${certDays}: ${status}`, async () => {
      const { calls, waits, result } = fakeProbe(Array(count).fill({ status: httpStatus, ms }), certDays);
      assert.deepEqual(await result, { status, httpStatus, responseMs: ms, error, certDays });
      assert.equal(calls.length, count);
      assert.deepEqual(waits, count === 2 ? [3_000] : []);
      for (const { url, options } of calls) {
        assert.equal(url, secret);
        assert.equal(options.redirect, 'manual');
        assert.equal(options.headers['User-Agent'], 'uptime-probe');
        assert.ok(options.signal instanceof AbortSignal);
      }
    });
  }
});

test('retries network failures and 5xx once; successful retry replaces the failure', async () => {
  for (const failure of [{ status: 500, ms: 9_000 }, { error: new Error(secret) }]) {
    const { calls, waits, result } = fakeProbe([failure, { status: 200, ms: 25 }]);
    assert.deepEqual(await result, {
      status: 'up', httpStatus: 200, responseMs: 25, error: null, certDays: null,
    });
    assert.deepEqual(waits, [3_000]);
    assert.notEqual(calls[0].options.signal, calls[1].options.signal);
  }
});

test('anyResponse accepts 4xx, still checks latency and certificates, and retries 5xx', async () => {
  for (const [httpStatus, ms, certDays, status, error, count] of [
    [403, 5_000, 14, 'up', null, 1],
    [404, 8_000, null, 'up', null, 1],
    [404, 9_000, null, 'degraded', null, 1],
    [404, 50, 13, 'degraded', null, 1],
    [503, 50, null, 'down', 'http', 2],
  ]) {
    const { calls, waits, result } = fakeProbe(Array(count).fill({ status: httpStatus, ms }), certDays, {
      anyResponse: true, degradedMs: 8_000,
    });
    assert.deepEqual(await result, { status, httpStatus, responseMs: ms, error, certDays });
    assert.equal(calls.length, count);
    assert.deepEqual(waits, count === 2 ? [3_000] : []);
  }
});

test('2xx bodies must include every keyword verbatim and use the retry result', async (t) => {
  for (const [name, bodies, expect, anyResponse, status] of [
    ['all keywords match', ['Welcome Fixture'], ['Welcome', 'Fixture'], false, 'up'],
    ['one keyword is missing', ['Welcome', 'Welcome'], ['Welcome', 'Fixture'], false, 'down'],
    ['retry matches', ['Welcome', 'Welcome Fixture'], ['Welcome', 'Fixture'], false, 'degraded'],
    ['letter case differs', ['welcome', 'welcome'], ['Welcome'], false, 'down'],
    ['anyResponse cannot clear a content error', ['', ''], ['Welcome'], true, 'down'],
  ]) {
    await t.test(name, async () => {
      const attempts = bodies.map((body, index) => ({
        response: new Response(body, { status: 201 }),
        ms: index === 1 && status === 'degraded' ? 3_001 : 50,
      }));
      const { calls, waits, result } = fakeProbe(attempts, null, { expect, anyResponse });
      assert.deepEqual(await result, {
        status, httpStatus: 201, responseMs: attempts.at(-1).ms,
        error: status === 'down' ? 'content' : null, certDays: null,
      });
      assert.equal(calls.length, attempts.length);
      assert.deepEqual(waits, attempts.length === 2 ? [3_000] : []);
    });
  }
});

test('probes without expect, redirects and HTTP errors cancel without reading the body', async () => {
  for (const [httpStatus, expect, anyResponse, status, error, count] of [
    [200, undefined, false, 'up', null, 1],
    [302, ['Welcome'], false, 'up', null, 1],
    [404, ['Welcome'], false, 'down', 'http', 1],
    [404, ['Welcome'], true, 'up', null, 1],
    [503, ['Welcome'], false, 'down', 'http', 2],
  ]) {
    let reads = 0;
    let cancellations = 0;
    const attempts = Array.from({ length: count }, () => ({
      response: new Response(new ReadableStream({
        pull(controller) {
          reads++;
          controller.close();
        },
        cancel() { cancellations++; },
      }, { highWaterMark: 0 }), { status: httpStatus }),
    }));
    const { calls, waits, result } = fakeProbe(attempts, null, { expect, anyResponse });
    assert.deepEqual(await result, { status, httpStatus, responseMs: 50, error, certDays: null });
    assert.equal(calls.length, count);
    assert.deepEqual(waits, count === 2 ? [3_000] : []);
    assert.equal(reads, 0);
    assert.equal(cancellations, count);
    assert.ok(calls.every(({ options }) => options.redirect === 'manual'));
  }
});

test('keywords spanning chunks are found and unread chunks are canceled once all match', async () => {
  const chunks = ['one W', 'el', 'come and Fix', 'ture', 'unused'];
  const encoder = new TextEncoder();
  let reads = 0;
  let canceled = false;
  const response = new Response(new ReadableStream({
    pull(controller) {
      if (reads === chunks.length) controller.close();
      else controller.enqueue(encoder.encode(chunks[reads++]));
    },
    cancel() { canceled = true; },
  }, { highWaterMark: 0 }));
  const { calls, result } = fakeProbe([{ response }], null, { expect: ['Welcome', 'Fixture'] });
  assert.deepEqual(await result, {
    status: 'up', httpStatus: 200, responseMs: 50, error: null, certDays: null,
  });
  assert.equal(calls.length, 1);
  assert.equal(reads, 4);
  assert.equal(canceled, true);
});

test('content matching stops and cancels at the first 2 MB of bytes', async () => {
  const encode = (text) => new TextEncoder().encode(text);
  const prefix = encode('\u00e9'.repeat((2 * 1024 * 1024 - 8) / 2));
  const boundary = encode('BoundaryAfterLimit');
  for (const [keyword, status, count] of [['Boundary', 'up', 1], ['AfterLimit', 'down', 2]]) {
    let reads = 0;
    let cancellations = 0;
    const attempts = Array.from({ length: count }, () => {
      const chunks = [prefix, boundary];
      return {
        response: new Response(new ReadableStream({
          pull(controller) {
            reads++;
            if (chunks.length) controller.enqueue(chunks.shift());
            else controller.close();
          },
          cancel() { cancellations++; },
        }, { highWaterMark: 0 })),
      };
    });
    const { calls, result } = fakeProbe(attempts, null, { expect: [keyword] });
    assert.deepEqual(await result, {
      status, httpStatus: 200, responseMs: 50, error: status === 'down' ? 'content' : null, certDays: null,
    });
    assert.equal(calls.length, count);
    assert.equal(reads, 2 * count);
    assert.equal(cancellations, count);
  }
});

test('UTF-8 matching tolerates invalid bytes and joins characters split across chunks', async () => {
  const keyword = '範例關鍵字';
  const bytes = new TextEncoder().encode(keyword);
  const chunks = [Uint8Array.of(0xff, bytes[0]), bytes.subarray(1)];
  let time = 0;
  const response = new Response(new ReadableStream({
    pull(controller) {
      time += 200;
      if (chunks.length) controller.enqueue(chunks.shift());
      else controller.close();
    },
  }, { highWaterMark: 0 }));
  const { calls, result } = fakeProbe([{ response }], null, {
    expect: [keyword], monotonicNow: () => time,
  });
  assert.deepEqual(await result, { status: 'up', httpStatus: 200, responseMs: 0, error: null, certDays: null });
  assert.equal(time, 400);
  assert.equal(calls.length, 1);
});

test('errors while reading the body are classified and retried as network failures', async () => {
  for (const [error, category] of [
    [new DOMException('fixture timeout', 'TimeoutError'), 'timeout'],
    [Object.assign(new Error('fixture disconnect'), { code: 'ECONNRESET' }), 'connect'],
  ]) {
    const attempts = Array.from({ length: 2 }, () => ({
      response: new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('Welcome')); },
        pull(controller) { controller.error(error); },
      }, { highWaterMark: 0 })),
    }));
    const { calls, waits, result } = fakeProbe(attempts, null, { expect: ['Welcome', 'Fixture'] });
    assert.deepEqual(await result, {
      status: 'down', httpStatus: null, responseMs: null, error: category, certDays: null,
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(waits, [3_000]);
  }
});

test('network failures retain their categories even with anyResponse', async (t) => {
  const nested = (code) => new TypeError(secret, { cause: Object.assign(new Error(secret), { code }) });
  for (const [name, error, category] of [
    ['AbortError', new DOMException(secret, 'AbortError'), 'timeout'],
    ['TimeoutError', new DOMException(secret, 'TimeoutError'), 'timeout'],
    ['ENOTFOUND', nested('ENOTFOUND'), 'dns'],
    ['EAI_AGAIN', nested('EAI_AGAIN'), 'dns'],
    ['CERT_HAS_EXPIRED', nested('CERT_HAS_EXPIRED'), 'tls'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', nested('UNABLE_TO_VERIFY_LEAF_SIGNATURE'), 'tls'],
    ['SELF_SIGNED', nested('SELF_SIGNED'), 'tls'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', nested('ERR_TLS_HANDSHAKE_TIMEOUT'), 'tls'],
    ['ERR_SSL_WRONG_VERSION_NUMBER', nested('ERR_SSL_WRONG_VERSION_NUMBER'), 'tls'],
    ['ECONNRESET', nested('ECONNRESET'), 'connect'],
  ]) {
    await t.test(name, async () => {
      for (const anyResponse of [false, true]) {
        const { calls, waits, result } = fakeProbe([{ error }, { error }], null, { anyResponse });
        assert.deepEqual(await result, {
          status: 'down', httpStatus: null, responseMs: null, error: category, certDays: null,
        });
        assert.equal(calls.length, 2);
        assert.deepEqual(waits, [3_000]);
      }
    });
  }
});

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'uptime-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(options) {
  const stdout = [];
  const stderr = [];
  const result = main({
    env: {},
    argv: [],
    fetchImpl: async () => ({ status: 200 }),
    readCertificate: async () => null,
    now: fixedNow,
    monotonicNow: () => 0,
    sleep: async () => {},
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...options,
  });
  return { result, stdout, stderr };
}

async function readSnapshot(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

test('configured exceptions apply only to the intended groups and probes and are not published', async (t) => {
  const outPath = join(await workspace(t), 'status.json');
  for (const [id, httpStatus, ms, status, error] of [
    ['s01-a', 200, 5_000, 'degraded', null],
    ['s05-a', 200, 5_000, 'up', null],
    ['s05-a', 404, 5_000, 'down', 'http'],
    ['s05-o', 404, 5_000, 'up', null],
    ['s05-o', 404, 9_000, 'degraded', null],
  ]) {
    let time = 0;
    const execution = run({
      targets: { [id]: secret },
      outPath,
      monotonicNow: () => time,
      fetchImpl: async () => {
        time += ms;
        return { status: httpStatus };
      },
    });
    assert.equal(await execution.result, 0);
    const { groups } = await readSnapshot(outPath);
    const probes = groups.flatMap((group) => group.probes);
    const probe = probes.find((probe) => probe.id === id);
    assert.deepEqual([probe.status, probe.responseMs, probe.error], [status, ms, error]);
    for (const group of groups) {
      assert.equal(Object.hasOwn(group, 'degradedMs'), false);
    }
    for (const field of ['httpStatus', 'anyResponse', 'degradedMs', 'source']) {
      assert.equal(probes.some((probe) => Object.hasOwn(probe, field)), false);
    }
  }
});

test('invalid optional settings report sites-config instead of probing or publishing', async (t) => {
  const outPath = join(await workspace(t), 'status.json');
  let fetches = 0;
  await writeFile(outPath, 'unchanged');
  for (const [key, values] of [
    ['degradedMs', [0, -1, 0.5, '8000', true, null]],
    ['anyResponse', [0, 'true', null, {}]],
    ['source', ['', 'other', 1, null]],
  ]) {
    for (const value of values) {
      const probe = { id: 's01-a', label: 'A' };
      const site = { code: 'S-01', probes: [probe] };
      (key === 'degradedMs' ? site : probe)[key] = value;
      const execution = run({
        outPath,
        targets: { 's01-a': secret },
        readFile: async () => JSON.stringify({ sites: [site] }),
        fetchImpl: async () => { fetches++; return { status: 200 }; },
      });
      assert.equal(await execution.result, 1);
      assert.deepEqual(execution.stderr, ['sites-config']);
    }
    assert.equal(fetches, 0);
  }
  assert.equal(await readFile(outPath, 'utf8'), 'unchanged');
});

test('missing IDs, non-HTTPS values and non-JSON TARGETS produce unknown without network calls', async (t) => {
  const outPath = join(await workspace(t), 'status.json');
  let fetches = 0;
  let certificates = 0;
  const options = {
    outPath,
    fetchImpl: async () => { fetches++; return { status: 200 }; },
    readCertificate: async () => { certificates++; return null; },
  };
  const partial = JSON.stringify({ 's01-a': secret, 's01-b': 'http://example.com/', 's01-c': 'not a URL' });
  for (const [targets, allowed] of [[partial, 1], ['{"s01-a": invalid}', 0], ['[]', 0]]) {
    fetches = 0;
    certificates = 0;
    assert.equal(await run({ ...options, targets }).result, 0);
    const { groups } = await readSnapshot(outPath);
    assert.deepEqual(groups.map(({ code }) => code), ['S-01', 'S-02', 'S-03', 'S-04', 'S-05']);
    const probes = groups.flatMap(({ probes }) => probes);
    assert.deepEqual(probes.map(({ id, label }) => `${id}:${label}`),
      ['s01-a:A', 's01-b:B', 's01-c:C', 's02-a:A', 's02-b:B', 's02-c:C', 's03-a:A', 's04-a:A',
       's05-a:A', 's05-b:B', 's05-c:C', 's05-d:D', 's05-e:E', 's05-f:F', 's05-g:G', 's05-h:H', 's05-i:I', 's05-j:J', 's05-k:K', 's05-l:L', 's05-m:M', 's05-n:N', 's05-o:O', 's05-p:P', 's05-q:Q', 's05-r:R', 's05-s:S', 's05-t:T']);
    assert.equal(fetches, allowed);
    assert.equal(certificates, allowed);
    for (const probe of probes.slice(allowed)) {
      assert.equal(probe.status, 'unknown');
      assert.equal(probe.error, probe.id === 's02-c' ? 'stale' : 'config');
      assert.equal(probe.lastCheckedAt, null);
      assert.equal('httpStatus' in probe, false);
      assert.equal(probe.responseMs, null);
      assert.equal(probe.certDays, null);
      assert.deepEqual(probe.daily, []);
    }
    assert.equal(groups[0].status, allowed === 1 ? 'up' : 'unknown');
  }
});

test('external synthetic results use only valid and timely booking data', async (t) => {
  const dir = await workspace(t);
  const outPath = join(dir, 'status.json');
  const bookingPath = join(dir, 'booking.json');
  const checkedAt = '2026-03-01T15:00:00Z';
  const fixture = { schema: 1, status: 'up', checkedAt };
  for (const [name, content, status, error, lastCheckedAt] of [
    ['missing file', null, 'unknown', 'stale', null],
    ['up', fixture, 'up', null, checkedAt],
    ['down at 75 minutes', { ...fixture, status: 'down', checkedAt: '2026-03-01T14:45:00Z' },
      'down', 'synthetic', '2026-03-01T14:45:00Z'],
    ['expired by one millisecond', { ...fixture, checkedAt: '2026-03-01T14:44:59.999Z' },
      'unknown', 'stale', '2026-03-01T14:44:59.999Z'],
    ['future by five minutes', { ...fixture, checkedAt: '2026-03-01T16:05:00+00:00' },
      'up', null, '2026-03-01T16:05:00Z'],
    ['future beyond tolerance', { ...fixture, checkedAt: '2026-03-01T16:05:00.001Z' },
      'unknown', 'stale', null],
    ['malformed JSON', '{"schema":', 'unknown', 'stale', null],
    ['wrong schema', { ...fixture, schema: '1' }, 'unknown', 'stale', null],
    ['invalid status', { ...fixture, status: 'degraded' }, 'unknown', 'stale', null],
    ['non-ISO time', { ...fixture, checkedAt: '2026-03-01 15:00:00Z' }, 'unknown', 'stale', null],
    ['non-UTC time', { ...fixture, checkedAt: '2026-03-01T23:00:00+08:00' }, 'unknown', 'stale', null],
    ['impossible date', { ...fixture, checkedAt: '2026-02-29T15:00:00Z' }, 'unknown', 'stale', null],
  ]) {
    await t.test(name, async () => {
      if (content !== null) await writeFile(bookingPath, typeof content === 'string' ? content : JSON.stringify(content));
      const execution = run({ outPath, env: { BOOKING_STATUS: bookingPath } });
      assert.equal(await execution.result, 0);
      const { groups } = await readSnapshot(outPath);
      const group = groups.find(({ code }) => code === 'S-02');
      const probe = group.probes.find(({ id }) => id === 's02-c');
      assert.equal(group.status, status);
      assert.deepEqual(probe, {
        id: 's02-c', label: 'C', status, error, lastCheckedAt, responseMs: null, certDays: null,
        upSince: status === 'up' ? fixedNow().toISOString() : null,
        downSince: status === 'down' ? fixedNow().toISOString() : null,
        availability: Object.fromEntries(['24h', '7d', '30d', '90d'].map((window) =>
          [window, status === 'unknown' ? null : status === 'up' ? 100 : 0])),
        daily: status === 'unknown' ? [] : [{
          date: '2026-03-02', checks: 1, up: Number(status === 'up'), degraded: 0, down: Number(status === 'down'),
        }],
      });
      assert.ok(execution.stdout.some((line) => line.endsWith(
        `synthetic ${Number(error === 'synthetic')} stale ${Number(error === 'stale')}`)));
    });
  }
});

test('booking bypasses TARGETS and counts the same external result on successive runs', async (t) => {
  const dir = await workspace(t);
  const bookingPath = join(dir, 'booking.json');
  const outPath = join(dir, 'status.json');
  const checkedAt = '2026-03-01T15:59:00Z';
  await writeFile(bookingPath, JSON.stringify({ schema: 1, status: 'up', checkedAt }));
  let fetches = 0;
  let certificates = 0;
  const options = {
    outPath,
    env: { BOOKING_STATUS: bookingPath },
    targets: { 's02-c': { url: secret, expect: ['status'] } },
    fetchImpl: async () => { fetches++; return { status: 200 }; },
    readCertificate: async () => { certificates++; return null; },
  };
  assert.equal(await run(options).result, 0);
  const next = join(dir, 'next.json');
  const execution = run({ ...options, prevPath: outPath, outPath: next });
  assert.equal(await execution.result, 0);
  assert.deepEqual(execution.stderr, []);
  const { groups } = await readSnapshot(next);
  const probe = groups.find(({ code }) => code === 'S-02').probes.find(({ id }) => id === 's02-c');
  assert.equal(probe.lastCheckedAt, checkedAt);
  assert.deepEqual(probe.daily, [{ date: '2026-03-02', checks: 2, up: 2, degraded: 0, down: 0 }]);
  assert.equal(fetches, 0);
  assert.equal(certificates, 0);
});

test('malformed TARGETS objects affect only their own probes and make no network calls', async (t) => {
  const outPath = join(await workspace(t), 'status.json');
  const goodUrl = 'https://example.com/fixture-ok';
  const badUrl = 'https://example.com/fixture-invalid';
  const fetches = [];
  const certificates = [];
  const invalid = {
    's05-a': { url: badUrl, expect: ['StAtUs'], unexpected: true },
    's05-b': { expect: ['Welcome'] },
    's05-c': { url: badUrl, expect: [] },
    's05-d': { url: badUrl, expect: ['Welcome', 1] },
    's05-e': { url: badUrl, expect: 'Welcome' },
    's05-f': { url: badUrl, expect: [''] },
    's05-g': { url: 'http://example.com/fixture-invalid' },
    's05-h': { url: 'not a URL' },
    's05-i': { url: 1 },
  };
  const execution = run({
    outPath,
    env: { GITHUB_ACTIONS: 'true' },
    targets: JSON.stringify({ ...invalid, 's01-a': { url: goodUrl, expect: ['Welcome'] } }),
    fetchImpl: async (url) => {
      fetches.push(url);
      return new Response('Welcome');
    },
    readCertificate: async (url) => { certificates.push(url.href); },
  });
  assert.equal(await execution.result, 0);
  assert.ok(execution.stdout.includes('::add-mask::StAtUs'));
  const { groups } = await readSnapshot(outPath);
  const probes = groups.flatMap(({ probes }) => probes);
  assert.deepEqual(fetches, [goodUrl]);
  assert.deepEqual(certificates, [goodUrl]);
  assert.equal(probes.find(({ id }) => id === 's01-a').status, 'up');
  for (const id of Object.keys(invalid)) {
    const { status, error } = probes.find((probe) => probe.id === id);
    assert.deepEqual([status, error], ['unknown', 'config']);
  }
});

test('Actions masks configured values first and starts probes within and across groups concurrently', async (t) => {
  const outPath = join(await workspace(t), 'status.json');
  const urlWithPercent = `${secret}%0A`;
  const seen = [];
  const masks = [
    '::add-mask::probe.example.com', `::add-mask::${secret}%250A`,
    '::add-mask::example.com', '::add-mask::https://example.com/fixture',
    '::add-mask::example.com', '::add-mask::https://example.com/',
  ];
  let release;
  let announce;
  const allStarted = new Promise((resolve) => { announce = resolve; });
  const waiting = new Promise((resolve) => { release = resolve; });
  const execution = run({
    env: { GITHUB_ACTIONS: 'true' },
    targets: { 's01-a': urlWithPercent, 's01-b': 'https://example.com/fixture', 's02-a': 'https://example.com/' },
    outPath,
    stdout: (line) => seen.push(line),
    fetchImpl: async () => {
      seen.push('fetch');
      if (seen.filter((line) => line === 'fetch').length === 3) announce();
      await waiting;
      return { status: 200 };
    },
  });
  let timer;
  try {
    await Promise.race([
      allStarted,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Probe requests did not overlap')), 1_000);
      }),
    ]);
    assert.deepEqual(seen, [...masks, 'fetch', 'fetch', 'fetch']);
  } finally {
    clearTimeout(timer);
    release();
    assert.equal(await execution.result, 0);
  }
});

test('the total deadline publishes completed probes and interrupts unfinished work', { timeout: 1_000 }, async (t) => {
  const dir = await workspace(t);
  const outPath = join(dir, 'status.json');
  const bookingPath = join(dir, 'booking.json');
  const targets = {
    's01-a': 'https://example.com/completed',
    's01-b': 'https://example.com/blocked-fetch',
    's01-c': 'https://example.com/blocked-certificate',
    's03-a': 'https://example.com/waiting-to-retry',
  };
  const fetchSignals = [];
  let certificateSignal;
  let bookingSignal;
  let retryInterrupted = false;
  const never = new Promise(() => {});
  const execution = run({
    targets,
    outPath,
    env: { BOOKING_STATUS: bookingPath },
    deadlineMs: 30,
    fetchImpl: async (url, { signal }) => {
      fetchSignals.push([url, signal]);
      if (url === targets['s01-b']) return never;
      return { status: url === targets['s03-a'] ? 503 : 200 };
    },
    readCertificate: async (url, _now, signal) => {
      if (url.href !== targets['s01-c']) return 30;
      certificateSignal = signal;
      return never;
    },
    readFile: (path, options) => {
      if (path !== bookingPath) return readFile(path, options);
      bookingSignal = options.signal;
      return never;
    },
    sleep: async (_ms, _value, { signal }) => {
      await new Promise((resolve) => {
        signal.addEventListener('abort', () => { retryInterrupted = true; resolve(); }, { once: true });
      });
    },
  });
  assert.equal(await execution.result, 0);
  const { groups } = await readSnapshot(outPath);
  const probes = groups.flatMap(({ probes }) => probes);
  const probe = (id) => probes.find((entry) => entry.id === id);
  assert.equal(probe('s01-a').status, 'up');
  assert.equal(probe('s01-a').certDays, 30);
  assert.equal(probe('s01-c').status, 'up');
  assert.equal(probe('s01-c').certDays, null);
  assert.deepEqual([probe('s02-c').status, probe('s02-c').error], ['unknown', 'stale']);
  for (const id of ['s01-b', 's03-a']) {
    const { status, error, responseMs, certDays } = probe(id);
    assert.deepEqual([status, error, responseMs, certDays], ['down', 'timeout', null, 30]);
  }
  assert.deepEqual(fetchSignals.map(([url]) => url), Object.values(targets));
  assert.ok(fetchSignals.find(([url]) => url === targets['s01-b'])[1].aborted);
  assert.ok(certificateSignal.aborted);
  assert.ok(bookingSignal.aborted);
  assert.equal(retryInterrupted, true);
});

test('bad history is ignored and missing or unwritable output fails with safe diagnostics', async (t) => {
  const dir = await workspace(t);
  const prevPath = join(dir, 'probe.example.com-previous.json');
  const outPath = join(dir, 'status.json');
  const targets = { 's01-a': secret };
  for (const [text, warning] of [
    [null, 'previous-missing'],
    [`invalid history (${secret})`, 'previous-invalid'],
    ['{"schema":1,"groups":[]}', 'previous-invalid'],
  ]) {
    if (text !== null) await writeFile(prevPath, text);
    const execution = run({ outPath, prevPath, targets });
    assert.equal(await execution.result, 0);
    assert.deepEqual(execution.stderr, [warning]);
    assert.equal((await readSnapshot(outPath)).groups[0].probes[0].upSince, fixedNow().toISOString());
  }
  for (const [path, diagnostic] of [[undefined, 'output-config'], [dir, 'output-write']]) {
    const execution = run({ outPath: path, targets });
    assert.equal(await execution.result, 1);
    assert.deepEqual(execution.stdout, []);
    assert.deepEqual(execution.stderr, [diagnostic]);
  }
});

test('leak check runs before writing and reports no values or filenames', async (t) => {
  const outPath = join(await workspace(t), 'status.json');
  await writeFile(outPath, 'unchanged');
  const execution = run({
    outPath,
    targets: { 's01-a': secret },
    env: { GITHUB_RUN_ID: 'PROBE.EXAMPLE.COM' },
  });
  assert.equal(await execution.result, 1);
  assert.deepEqual(execution.stdout, []);
  assert.deepEqual(execution.stderr, ['leak-check']);
  assert.equal(await readFile(outPath, 'utf8'), 'unchanged');
});

test('keyword matches in JSON are blocked case-insensitively before creating output', async (t) => {
  const outPath = join(await workspace(t), 'status.json');
  for (const [keyword, runId] of [['StAtUs', 'local'], ['Fixture"\nValue', 'FIXTURE"\nVALUE']]) {
    const execution = run({
      outPath,
      env: { GITHUB_RUN_ID: runId },
      targets: { 's01-a': { url: 'https://example.com/', expect: [keyword] } },
      fetchImpl: async () => new Response(keyword),
    });
    assert.equal(await execution.result, 1);
    assert.deepEqual(execution.stdout, []);
    assert.deepEqual(execution.stderr, ['leak-check']);
    await assert.rejects(readFile(outPath), { code: 'ENOENT' });
  }
});

test('object targets mask each keyword only in Actions and publish only categories', async (t) => {
  const outPath = join(await workspace(t), 'status.json');
  const url = 'https://example.com/fixture';
  const expect = ['範例關鍵字', '範例%記號\r\n下一行'];
  for (const env of [{}, { GITHUB_ACTIONS: 'true' }]) {
    const execution = run({
      outPath,
      env,
      targets: JSON.stringify({
        's01-a': { url, expect },
        's01-b': { url: `${url}/without-expect` },
        's05-o': { url: `${url}/missing`, expect: [expect[0]] },
      }),
      fetchImpl: async (address) => new Response(address === url ? expect.join(' ') : ''),
    });
    assert.equal(await execution.result, 0);
    const masks = execution.stdout.filter((line) => line.startsWith('::add-mask::'));
    assert.deepEqual(masks.filter((line) => !line.includes('example.com')), env.GITHUB_ACTIONS ? [
      '::add-mask::範例關鍵字', '::add-mask::範例%25記號%0D%0A下一行', '::add-mask::範例關鍵字',
    ] : []);
    if (!env.GITHUB_ACTIONS) assert.deepEqual(masks, []);
    const logs = [...execution.stdout.filter((line) => !line.startsWith('::add-mask::')), ...execution.stderr];
    assert.ok(logs.includes('config 24 timeout 0 dns 0 tls 0 connect 0 http 0 content 1 synthetic 0 stale 1'));
    const text = await readFile(outPath, 'utf8');
    for (const keyword of expect) {
      assert.ok(!logs.some((line) => line.includes(keyword)));
      assert.ok(!text.includes(JSON.stringify(keyword).slice(1, -1)));
    }
    const { groups } = JSON.parse(text);
    const probes = groups.flatMap(({ probes }) => probes);
    assert.equal(probes.find(({ id }) => id === 's01-a').status, 'up');
    assert.equal(probes.find(({ id }) => id === 's01-b').status, 'up');
    const { status, error } = probes.find(({ id }) => id === 's05-o');
    assert.deepEqual([status, error], ['down', 'content']);
  }
});

test('actual stdout, stderr and output are sanitized even if rejected fetches contain secrets', async (t) => {
  const dir = await workspace(t);
  const outPath = join(dir, 'status.json');
  const nextPath = join(dir, 'status-next.json');
  const program = `
    import { main } from ${JSON.stringify(entrypoint.href)};
    const dependencies = {
      fetchImpl: async (url) => {
        if (url.endsWith('/ok')) return { status: 204 };
        throw new TypeError(url, { cause: Object.assign(new Error(url), { code: 'ENOTFOUND' }) });
      },
      readCertificate: async () => null,
      sleep: async () => {},
      monotonicNow: () => 0,
    };
    const first = await main({ ...dependencies, now: () => new Date('2026-03-01T16:00:00.000Z') });
    const second = await main({
      ...dependencies,
      argv: [null, null, process.env.OUT_STATUS, process.env.NEXT_STATUS],
      now: () => new Date('2026-03-01T16:05:00.000Z'),
    });
    process.exitCode = first || second;
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', program], {
    cwd: dir,
    env: {
      TARGETS: JSON.stringify({ 's01-a': secret, 's01-b': `${secret}/ok` }),
      OUT_STATUS: outPath,
      NEXT_STATUS: nextPath,
      GITHUB_RUN_ID: '12345',
    },
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.doesNotMatch(`${child.stdout}\n${child.stderr}`, /example\.com|\/path/);
  assert.equal(child.status, 0);
  assert.equal(child.stderr, 'previous-missing\n');
  assert.match(child.stdout, /S-01 down/);
  assert.match(child.stdout, /config 25 timeout 0 dns 1 tls 0 connect 0 http 0/);

  const [first, second] = await Promise.all([outPath, nextPath].map(async (path) => {
    const text = await readFile(path, 'utf8');
    assert.doesNotMatch(text, /example\.com|\/path/);
    const snapshot = JSON.parse(text);
    assert.equal(text, `${JSON.stringify(snapshot, null, 2)}\n`);
    return snapshot;
  }));
  const [down, up] = second.groups[0].probes;
  assert.equal(second.schema, 1);
  assert.equal(second.intervalMinutes, 5);
  assert.deepEqual(second.run, { id: '12345', durationMs: 0 });
  assert.equal(down.error, 'dns');
  assert.equal(down.downSince, first.generatedAt);
  assert.equal(down.lastCheckedAt, second.generatedAt);
  assert.equal(up.upSince, first.generatedAt);
  assert.deepEqual(down.daily, [{ date: '2026-03-02', checks: 2, up: 0, degraded: 0, down: 2 }]);
  assert.deepEqual(up.daily, [{ date: '2026-03-02', checks: 2, up: 2, degraded: 0, down: 0 }]);
  assert.deepEqual(second.incidents, first.incidents);
});
