import assert from 'node:assert/strict';
import test from 'node:test';
import { availabilityFor, groupStatus, updateState } from '../scripts/lib/state.mjs';

const DAY_MS = 86_400_000;
const START = Date.parse('2026-03-01T04:00:00.000Z');
const iso = (offsetMs) => new Date(START + offsetMs).toISOString();
const emptyAvailability = { '24h': null, '7d': null, '30d': null, '90d': null };

function check(checkedAt, status, previous, second = 'unknown') {
  const probes = [status, second].map((status, i) => ({
    id: i === 0 ? 's01-a' : 's01-b',
    status,
    httpStatus: status === 'unknown' ? null : status === 'down' ? 503 : 200,
    responseMs: status === 'unknown' ? null : 50,
    error: status === 'unknown' ? 'config' : status === 'down' ? 'http' : null,
  }));
  return updateState([{ code: 'S-01', probes }], previous, checkedAt);
}

function firstProbe(state) {
  return state.groups[0].probes[0];
}

test('group takes the worst known status, or unknown if none is known', () => {
  for (const [statuses, expected] of [
    [['unknown', 'up'], 'up'],
    [['up', 'unknown', 'degraded'], 'degraded'],
    [['unknown', 'degraded', 'up', 'down'], 'down'],
    [['unknown', 'unknown'], 'unknown'],
  ]) {
    assert.equal(groupStatus(statuses.map((status) => ({ status }))), expected);
  }
});

test('up and degraded keep uptime until down; recovery restarts uptime and closes its incidents only', () => {
  const up = check(iso(0), 'up', null, 'down');
  const degraded = check(iso(1), 'degraded', up, 'down');
  assert.equal(firstProbe(degraded).upSince, iso(0));
  assert.equal(firstProbe(degraded).downSince, null);

  const down = check(iso(2), 'down', degraded, 'down');
  const stillDown = check(iso(3), 'down', down, 'down');
  assert.equal(firstProbe(stillDown).upSince, null);
  assert.equal(firstProbe(stillDown).downSince, iso(2));
  assert.deepEqual(stillDown.incidents, [
    { probeId: 's01-a', status: 'down', startedAt: iso(2), endedAt: null },
    { probeId: 's01-b', status: 'down', startedAt: iso(0), endedAt: null },
  ]);
  assert.equal(stillDown.groups[0].probes[1].downSince, iso(0));

  const recovered = check(iso(4), 'degraded', stillDown, 'down');
  const stable = check(iso(5), 'up', recovered, 'down');
  assert.equal(firstProbe(stable).upSince, iso(4));
  assert.equal(firstProbe(stable).downSince, null);
  assert.equal(firstProbe(stable).lastCheckedAt, iso(5));
  assert.deepEqual(stable.incidents, [
    { probeId: 's01-a', status: 'down', startedAt: iso(2), endedAt: iso(4) },
    { probeId: 's01-b', status: 'down', startedAt: iso(0), endedAt: null },
  ]);
  assert.equal(stillDown.incidents[0].endedAt, null);
});

test('unknown leaves history untouched, including an open incident, and is not a recorded check', () => {
  const unknown = check(iso(0), 'unknown');
  assert.deepEqual(firstProbe(unknown), {
    id: 's01-a', status: 'unknown', httpStatus: null, responseMs: null, error: 'config',
    lastCheckedAt: null, upSince: null, downSince: null, availability: emptyAvailability, daily: [],
  });
  const up = check(iso(1), 'up', unknown);
  assert.equal(firstProbe(up).upSince, iso(1));
  const unknownAfterUp = check(iso(DAY_MS), 'unknown', up);
  assert.equal(firstProbe(unknownAfterUp).upSince, iso(1));
  assert.equal(firstProbe(unknownAfterUp).lastCheckedAt, iso(1));
  assert.deepEqual(firstProbe(unknownAfterUp).availability, firstProbe(up).availability);

  const down = check(iso(2 * DAY_MS), 'down', unknownAfterUp);
  const unknownAfterDown = check(iso(5 * DAY_MS), 'unknown', down);
  assert.equal(firstProbe(unknownAfterDown).downSince, iso(2 * DAY_MS));
  assert.equal(firstProbe(unknownAfterDown).lastCheckedAt, iso(2 * DAY_MS));
  assert.deepEqual(firstProbe(unknownAfterDown).availability, firstProbe(down).availability);
  assert.deepEqual(firstProbe(unknownAfterDown).daily, firstProbe(down).daily);
  assert.deepEqual(unknownAfterDown.incidents, down.incidents);
});

test('daily rolls over at 16:00 UTC, not at midnight UTC, and counts degraded as available', () => {
  const before = check('2026-03-01T15:59:59.999Z', 'up');
  const after = check('2026-03-01T16:00:00.000Z', 'degraded', before);
  const midnight = check('2026-03-02T00:00:00.000Z', 'down', after);
  assert.deepEqual(firstProbe(midnight).daily, [
    { date: '2026-03-01', checks: 1, up: 1, degraded: 0, down: 0 },
    { date: '2026-03-02', checks: 2, up: 0, degraded: 1, down: 1 },
  ]);
  assert.deepEqual(firstProbe(midnight).availability, { '24h': 66.67, '7d': 66.67, '30d': 66.67, '90d': 66.67 });
});

test('daily stays sorted and retains only the latest 90 date buckets', () => {
  let state;
  for (let day = 0; day < 92; day++) {
    state = check(iso(day * DAY_MS), 'up', state);
  }
  assert.deepEqual(firstProbe(state).daily.map(({ date }) => date),
    Array.from({ length: 90 }, (_, i) => iso((i + 2) * DAY_MS).slice(0, 10)));
});

test('availability uses both Taiwan dates for 24h and distinct bucket counts for longer windows', () => {
  const availableDays = new Map([[1, 'degraded'], [2, 'up'], [7, 'up'], [30, 'degraded']]);
  const daily = Array.from({ length: 90 }, (_, i) => {
    const age = 89 - i;
    const status = availableDays.get(age) ?? 'down';
    return {
      date: iso(-age * DAY_MS).slice(0, 10),
      checks: 1,
      up: Number(status === 'up'),
      degraded: Number(status === 'degraded'),
      down: Number(status === 'down'),
    };
  });
  assert.deepEqual(availabilityFor(daily, START), { '24h': 50, '7d': 28.57, '30d': 10, '90d': 4.44 });
  assert.deepEqual(availabilityFor(daily.slice(-3, -2), START), { '24h': null, '7d': 100, '30d': 100, '90d': 100 });
  assert.deepEqual(availabilityFor([{ ...daily.at(-1), checks: 0, down: 0 }], START), emptyAvailability);
});

test('incidents retain the newest 20 records, newest first', () => {
  let state;
  for (let i = 0; i <= 42; i++) {
    state = check(iso(i), i % 2 === 0 ? 'down' : 'up', state);
  }
  assert.deepEqual(state.incidents, Array.from({ length: 20 }, (_, i) => ({
    probeId: 's01-a', status: 'down', startedAt: iso(42 - i * 2), endedAt: i === 0 ? null : iso(43 - i * 2),
  })));
});
