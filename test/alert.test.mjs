import assert from 'node:assert/strict';
import test from 'node:test';
import { main } from '../scripts/alert.mjs';

const api = 'https://example.com/api';
const token = 'fixture-token';
const generatedAt = '2026-12-11T07:30:00Z';
const issuesPath = '/repos/example/monitor/issues';
const listPath = `${issuesPath}?labels=outage&state=open&per_page=100`;
const labelsPath = '/repos/example/monitor/labels';
const labelPath = `${labelsPath}/outage`;

function snapshot(states) {
  return {
    generatedAt,
    groups: [{
      code: 'S-05',
      probes: Object.entries(states).map(([label, status]) => ({
        id: `s05-${label.toLowerCase()}`,
        label,
        status,
        error: status === 'down' ? 'dns' : null,
        lastCheckedAt: generatedAt,
      })),
    }],
  };
}

function issue(label, number, fields = {}) {
  return { number, body: `<!-- uptime-probe-id: s05-${label.toLowerCase()} -->`, ...fields };
}

async function run({ previous, current, replies = [], env = {}, readPrevious } = {}) {
  const requests = [];
  const reads = [];
  const stderr = [];
  const code = await main({
    env: {
      GITHUB_TOKEN: token,
      GITHUB_API_URL: api,
      GITHUB_REPOSITORY: 'example/monitor',
      PREV_STATUS: 'previous.json',
      NEW_STATUS: 'new.json',
      ...env,
    },
    readFile: async (path) => {
      reads.push(path);
      if (path === 'new.json') return JSON.stringify(current);
      if (path !== 'previous.json') throw new Error('unexpected path');
      if (readPrevious) return readPrevious();
      if (previous !== undefined) return JSON.stringify(previous);
      throw Object.assign(new Error('missing fixture'), { code: 'ENOENT' });
    },
    fetchImpl: async (url, options) => {
      const reply = replies[requests.length];
      requests.push({
        method: options.method,
        path: String(url).slice(api.length),
        body: options.body === undefined ? undefined : JSON.parse(options.body),
        auth: new Headers(options.headers).get('authorization'),
      });
      if (reply instanceof Error) throw reply;
      if (!reply) throw new Error('unexpected request');
      const [status, body, headers] = reply;
      return new Response(body === undefined ? null : JSON.stringify(body), { status, headers });
    },
    stdout: () => {},
    stderr: (line) => stderr.push(line),
  });
  return { code, requests, reads, stderr };
}

function requestPaths(requests) {
  return requests.map(({ method, path }) => `${method} ${path}`);
}

test('a new outage publishes only its public identifiers, error and Taiwan time', async () => {
  const { code, requests, reads, stderr } = await run({
    previous: snapshot({ O: 'up' }),
    current: snapshot({ O: 'down' }),
    replies: [[200, []], [200], [201]],
  });
  assert.equal(code, 0);
  assert.deepEqual([...reads].sort(), ['new.json', 'previous.json']);
  assert.deepEqual(stderr, []);
  assert.deepEqual(requestPaths(requests), [`GET ${listPath}`, `GET ${labelPath}`, `POST ${issuesPath}`]);
  assert.deepEqual(requests[2].body, {
    title: 'S-05·O 中斷',
    body: '探測點：S-05·O 無名\n錯誤類別：dns\n中斷時間：2026-12-11 15:30（台灣時間）\n\n<!-- uptime-probe-id: s05-o -->',
    labels: ['outage'],
  });
  assert.doesNotMatch(JSON.stringify(requests[2].body), /:\/\/|example\.com|fixture-token/);
  assert.equal(requests[2].auth, `Bearer ${token}`);
});

test('an outage caused by missing content publishes the content category', async () => {
  const current = snapshot({ O: 'down' });
  current.groups[0].probes[0].error = 'content';
  const { code, requests, stderr } = await run({
    previous: snapshot({ O: 'up' }),
    current,
    replies: [[200, []], [200], [201]],
  });
  assert.equal(code, 0);
  assert.deepEqual(stderr, []);
  assert.deepEqual(requestPaths(requests), [`GET ${listPath}`, `GET ${labelPath}`, `POST ${issuesPath}`]);
  assert.match(requests[2].body.body, /^錯誤類別：content$/m);
});

test('an external synthetic outage opens an issue with the synthetic category', async () => {
  const current = {
    generatedAt,
    groups: [{
      code: 'S-02',
      probes: [{ id: 's02-c', label: 'C', status: 'down', error: 'synthetic', lastCheckedAt: generatedAt }],
    }],
  };
  const { code, requests, stderr } = await run({ current, replies: [[200, []], [200], [201]] });
  assert.equal(code, 0);
  assert.deepEqual(stderr, []);
  assert.equal(requests[2].body.title, 'S-02·C 中斷');
  assert.match(requests[2].body.body, /^錯誤類別：synthetic$/m);
});

test('open issues are found by marker across pages, regardless of title', async () => {
  const { code, requests, stderr } = await run({
    previous: snapshot({ O: 'up' }),
    current: snapshot({ O: 'down' }),
    replies: [
      [200, [issue('X', 1)], { link: `<${api}${listPath}&page=2>; rel="next"` }],
      [200, [issue('O', 30, { title: '已更名' })]],
    ],
  });
  assert.equal(code, 0);
  assert.deepEqual(stderr, []);
  assert.deepEqual(requestPaths(requests), [`GET ${listPath}`, `GET ${listPath}&page=2`]);
});

test('only recovery from down comments and closes, including recovery to degraded', async () => {
  const { code, requests } = await run({
    previous: snapshot({ A: 'down', B: 'down', C: 'down', D: 'up', E: 'down', F: 'down' }),
    current: snapshot({ A: 'up', B: 'unknown', C: 'degraded', D: 'degraded', E: 'down' }),
    replies: [[200, ['A', 'B', 'C', 'D', 'F'].map((label, i) => issue(label, i + 1))],
      [201], [200], [201], [200]],
  });
  assert.equal(code, 0);
  assert.deepEqual(requestPaths(requests), [
    `GET ${listPath}`, `POST ${issuesPath}/1/comments`, `PATCH ${issuesPath}/1`,
    `POST ${issuesPath}/3/comments`, `PATCH ${issuesPath}/3`,
  ]);
  for (const index of [1, 3]) {
    assert.deepEqual(requests[index].body, { body: '恢復時間：2026-12-11 15:30（台灣時間）' });
    assert.deepEqual(requests[index + 1].body, { state: 'closed' });
  }
});

test('no alert candidates means no API calls', async () => {
  const previous = snapshot({ A: 'up', B: 'down', C: 'down', D: 'down' });
  const current = snapshot({ A: 'degraded', B: 'down', C: 'unknown' });
  current.groups[0].probes.find(({ label }) => label === 'C').error = 'stale';
  for (const snapshots of [{ previous, current }, { current: snapshot({ A: 'up', B: 'unknown' }) }]) {
    const { code, requests, stderr } = await run(snapshots);
    assert.equal(code, 0);
    assert.deepEqual(requests, []);
    assert.deepEqual(stderr, []);
  }
});

test('without previous status, only uncovered down probes open issues; PR markers are ignored', async () => {
  const page = 'https://example.com/status';
  const { code, requests } = await run({
    current: snapshot({ A: 'down', B: 'down', C: 'up', D: 'unknown', E: 'degraded' }),
    replies: [[200, [issue('A', 1), issue('B', 2, { pull_request: {} }), issue('C', 3)]], [200], [201]],
    env: { STATUS_PAGE_URL: page, GITHUB_TOKEN: '', GH_TOKEN: token },
  });
  assert.equal(code, 0);
  assert.deepEqual(requestPaths(requests), [`GET ${listPath}`, `GET ${labelPath}`, `POST ${issuesPath}`]);
  assert.equal(requests[2].body.title, 'S-05·B 中斷');
  assert.match(requests[2].body.body, /^狀態頁：https:\/\/example\.com\/status$/m);
  assert.equal(requests[2].auth, `Bearer ${token}`);
});

test('creates the outage label if absent and accepts only an already-existing 422', async () => {
  for (const [reply, expected] of [
    [[201], 0],
    [[422, { errors: [{ code: 'already_exists' }] }], 0],
    [[422, { errors: [{ code: 'invalid' }] }], 1],
  ]) {
    const { code, requests, stderr } = await run({
      current: snapshot({ O: 'down' }),
      replies: [[200, []], [404], reply, [201]],
    });
    const expectedPaths = [`GET ${listPath}`, `GET ${labelPath}`, `POST ${labelsPath}`];
    if (expected === 0) expectedPaths.push(`POST ${issuesPath}`);
    assert.equal(code, expected);
    assert.deepEqual(stderr, expected === 0 ? [] : ['alert-api']);
    assert.deepEqual(requestPaths(requests), expectedPaths);
    assert.equal(requests[2].body.name, 'outage');
  }
});

test('leak checking rejects domains, URL markers and the token before any mutation', async () => {
  for (const leaked of ['EXAMPLE.COM', 'custom://', token, 'https://example.com/status']) {
    const current = snapshot({ O: 'down' });
    current.groups[0].probes[0].label = leaked;
    const { code, requests, stderr } = await run({
      current,
      env: { STATUS_PAGE_URL: 'https://example.com/status' },
      replies: [[200, []]],
    });
    assert.equal(code, 1);
    assert.deepEqual(stderr, ['alert-leak-check']);
    assert.deepEqual(requestPaths(requests), [`GET ${listPath}`]);
  }
});

test('the status page variable cannot inject an extra line or expose the token', async () => {
  for (const page of [`https://example.com/${token}`, 'https://example.com/\nexample.com']) {
    const { code, requests, stderr } = await run({
      current: snapshot({ O: 'down' }),
      env: { STATUS_PAGE_URL: page },
      replies: [[200, []]],
    });
    assert.equal(code, 1);
    assert.deepEqual(stderr, ['alert-leak-check']);
    assert.deepEqual(requestPaths(requests), [`GET ${listPath}`]);
  }
});

test('file and API failures only report error codes and never write issues', async () => {
  const current = snapshot({ O: 'down' });
  for (const readPrevious of [
    () => 'malformed fixture at example.com',
    () => { throw Object.assign(new Error('example.com'), { code: 'EACCES' }); },
  ]) {
    const { code, requests, stderr } = await run({ current, readPrevious });
    assert.equal(code, 1);
    assert.deepEqual(stderr, ['alert-config']);
    assert.deepEqual(requests, []);
  }
  for (const reply of [[403, { message: token }], new Error(token)]) {
    const { code, requests, stderr } = await run({ current, replies: [reply] });
    assert.equal(code, 1);
    assert.deepEqual(stderr, ['alert-api']);
    assert.deepEqual(requestPaths(requests), [`GET ${listPath}`]);
  }
});
