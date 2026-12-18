import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeStatuses } from '../lib/sanitize.mjs';

const now = new Date('2026-01-02T00:00:00.000Z');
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
      group: 'S-01', name: 's01-a', key, url,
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
  ], now);

  const json = JSON.stringify(result);
  for (const forbidden of [hostname, url, key, 'no response', 'conditionResults', 'hostname', 'errors', '"key"', '"url"']) {
    assert.ok(!json.includes(forbidden));
  }
  keysMatch(result, {
    generatedAt: null,
    summary: { total: null, normal: null, abnormal: null, avgMs: null, avail24h: null, lastUpdated: null },
    stations: [{
      group: null, groupName: null, id: null, label: null, up: null, avail24h: null,
      results: [{ t: null, ok: null, ms: null, code: null }],
    }],
  });
  assert.equal(result.stations.length, 1);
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
    total: 3, normal: 1, abnormal: 2, avgMs: 31, avail24h: 97.2, lastUpdated: generatedAt,
  });
  assert.deepEqual(stations.map(({ id }) => id), ['s01-a', 's01-b', 's99-a']);
  const [a, b, empty] = stations;
  assert.deepEqual({ ...a, results: undefined }, {
    group: 'S-01', groupName: '飛機', id: 's01-a', label: 'A', up: true, avail24h: 98, results: undefined,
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
    group: 'S-99', groupName: null, id: 's99-a', label: 'A', up: false, avail24h: null, results: [],
  });
  assert.equal(sanitizeStatuses([], now).summary.avgMs, null);
  assert.equal(sanitizeStatuses([], now).summary.avail24h, null);
  assert.throws(() => sanitizeStatuses({ statuses: [] }, now), TypeError);
});
