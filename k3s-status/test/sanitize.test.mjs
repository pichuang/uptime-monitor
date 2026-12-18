import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseCertificateMetrics } from '../lib/metrics.mjs';
import { sanitizeStatuses } from '../lib/sanitize.mjs';

const now = new Date('2026-01-02T00:00:00.000Z');
const metrics = await readFile(new URL('./fixtures/gatus-metrics.prom', import.meta.url), 'utf8');
const check = (timestamp, success, duration, status) => ({ timestamp, success, duration, status });
const station = (group, name, results) => ({ group, name, results });

function keysMatch(value, schema) {
  if (Array.isArray(schema)) {
    assert.ok(Array.isArray(value));
    for (const item of value) keysMatch(item, schema[0]);
  } else if (schema) {
    assert.deepEqual(Object.keys(value).sort(), Object.keys(schema).sort());
    for (const key of Object.keys(schema)) keysMatch(value[key], schema[key]);
  } else {
    assert.ok(value === null || typeof value !== 'object');
  }
}

test('只輸出遞迴白名單，略過可能識別站點的代號與不合法條目', () => {
  const hostname = 'probe.example.invalid';
  const url = `https://${hostname}/health`;
  const key = 'fake-key-1';
  const result = sanitizeStatuses([
    {
      group: 'S-04', name: 's04-b', key, url,
      results: [{
        ...check(now.toISOString(), true, 10e6, 200),
        hostname, url, errors: [`no response from ${url}`],
        conditionResults: [{ condition: `[BODY] contains ${url}`, success: true }],
      }],
    },
    station('S-01', hostname, []),
    station('S-01', 'probe-internal', []),
    station(hostname, 's01-b', []),
    station('S-01', 's01-c', null),
    null,
  ], now, parseCertificateMetrics(metrics));

  const json = JSON.stringify(result);
  for (const forbidden of [hostname, url, key, 'no response', 'conditionResults', 'hostname', 'errors', '"key"', '"url"',
    'https://secret.example', 'secret.example', 'private-sample-key', 'gatus_results_certificate_expiration_seconds', metrics]) {
    assert.ok(!json.includes(forbidden));
  }
  keysMatch(result, {
    generatedAt: null,
    summary: {
      total: null, normal: null, abnormal: null, avgMs: null, avail24h: null,
      certMinDays: null, certWarn: null, lastUpdated: null,
    },
    stations: [{
      group: null, groupName: null, id: null, label: null, up: null, avail24h: null, certDays: null,
      results: [{ t: null, ok: null, ms: null, code: null }],
    }],
  });
  assert.equal(result.stations.length, 1);
  assert.equal(result.stations[0].certDays, 121);
});

test('只解析有限的憑證秒數，支援科學記號、跳脫標籤及每站最小值', () => {
  const certificates = parseCertificateMetrics(metrics);
  assert.deepEqual(certificates, new Map([
    ['S-04', new Map([['s04-b', 1.0526159075631304e+07], ['s04-c', -1], ['s04-e', 1209600]])],
    ['S-03', new Map([['s04-c', 0]])],
  ]));
});

test('憑證天數向下取整，缺值不納入彙總，恰好 14 天不列為警報', () => {
  const certificates = parseCertificateMetrics(metrics);
  const { summary, stations } = sanitizeStatuses(
    ['b', 'c', 'd', 'e', 'f'].map((suffix) => station('S-04', `s04-${suffix}`, [])), now, certificates,
  );
  assert.deepEqual(stations.map(({ certDays }) => certDays), [121, -1, null, 14, null]);
  assert.equal(summary.certMinDays, -1);
  assert.equal(summary.certWarn, 1);

  const partial = sanitizeStatuses([station('S-04', 's04-b', []), station('S-04', 's04-f', [])], now, certificates);
  assert.equal(partial.summary.certMinDays, 121);
  assert.equal(partial.summary.certWarn, 0);
});

test('依時間整理結果，限制輸出筆數並計算站點與全站 24 小時指標', () => {
  const checks = Array.from({ length: 102 }, (_, i) =>
    check(new Date(now.getTime() - (102 - i) * 1000).toISOString(), i >= 2, 20.6e6, 200));
  const { generatedAt, summary, stations } = sanitizeStatuses([
    station('S-99', 's99-a', []),
    station('S-01', 's01-b', [
      check('2025-12-30T00:00:00Z', true, 5e6, 200),
      check('2026-01-01T00:00:00Z', true, undefined, '200'),
      check('2026-01-01T12:00:00Z', true, -1, 200.5),
      check('2026-01-01T23:59:59.000000900Z', false, 40e6, 0),
      check('2026-01-01T23:59:59.000000100Z', true, 0, 204),
      check('not-a-date', true, 5e6, 200),
      check(now.toISOString(), 'true', 5e6, 200),
    ]),
    station('S-01', 's01-a', checks.toReversed()),
  ], now);

  assert.equal(generatedAt, now.toISOString());
  assert.deepEqual(summary, {
    total: 3, normal: 1, abnormal: 2, avgMs: 31, avail24h: 97.2,
    certMinDays: null, certWarn: 0, lastUpdated: generatedAt,
  });
  assert.deepEqual(stations.map(({ id }) => id), ['s01-a', 's01-b', 's99-a']);
  const [a, b, empty] = stations;
  assert.deepEqual({ ...a, results: undefined }, {
    group: 'S-01', groupName: '飛機', id: 's01-a', label: 'A', up: true, avail24h: 98,
    certDays: null, results: undefined,
  });
  assert.equal(a.results.length, 100);
  assert.equal(a.results[0].t, checks[2].timestamp);
  assert.deepEqual(a.results.at(-1), { t: checks.at(-1).timestamp, ok: true, ms: 21, code: 200 });
  assert.equal(b.up, false);
  assert.equal(b.avail24h, 75);
  assert.deepEqual(b.results.map(({ ok, ms, code }) => [ok, ms, code]), [
    [true, 5, 200], [true, null, null], [true, null, null], [true, 0, 204], [false, 40, null],
  ]);
  assert.deepEqual(empty, {
    group: 'S-99', groupName: null, id: 's99-a', label: 'A', up: false, avail24h: null,
    certDays: null, results: [],
  });
  assert.equal(sanitizeStatuses([], now).summary.avgMs, null);
  assert.equal(sanitizeStatuses([], now).summary.avail24h, null);
  assert.throws(() => sanitizeStatuses({ statuses: [] }, now), TypeError);
});
