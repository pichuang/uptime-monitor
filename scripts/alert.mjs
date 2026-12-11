import { readFile as readText } from 'node:fs/promises';
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';

const LABEL = 'outage';
const GROUP_NAMES = new Map([
  ['S-01', '飛機'], ['S-02', '順流'], ['S-03', '大銘'], ['S-04', '黑空'], ['S-05', '無名'],
]);
const STATUSES = new Set(['down', 'degraded', 'up', 'unknown']);
const ERRORS = new Set(['dns', 'tls', 'timeout', 'connect', 'http', 'content', 'synthetic']);
const ISSUE_MARKER = /^<!-- uptime-probe-id: (s\d{2}-[a-z]) -->$/m;
const TAIPEI_TIME = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

class AlertError extends Error {}

function findAlertCandidates(previous, current) {
  const previousStatuses = new Map((previous?.groups ?? [])
    .flatMap(({ probes }) => probes.map(({ id, status }) => [id, status])));
  const open = [];
  const close = [];
  for (const { code, probes } of current.groups) {
    for (const probe of probes) {
      const wasDown = previousStatuses.get(probe.id) === 'down';
      if (probe.status === 'down' && !wasDown) {
        open.push({ code, probe });
      } else if (wasDown && (probe.status === 'up' || probe.status === 'degraded')) {
        close.push(probe);
      }
    }
  }
  return { open, close };
}

function reconcileIssues({ open, close }, openIssues) {
  const issuesByProbe = new Map();
  for (const issue of openIssues) {
    if (Object.hasOwn(issue, 'pull_request')) continue;
    const marker = issue.body?.match(ISSUE_MARKER);
    if (marker && !issuesByProbe.has(marker[1])) issuesByProbe.set(marker[1], issue.number);
  }
  return {
    open: open.filter(({ probe }) => !issuesByProbe.has(probe.id)),
    close: close.flatMap((probe) => {
      const issue = issuesByProbe.get(probe.id);
      return issue === undefined ? [] : [{ issue, probe }];
    }),
  };
}

export function planAlerts(previous, current, openIssues) {
  return reconcileIssues(findAlertCandidates(previous, current), openIssues);
}

async function readSnapshot(path, readFile, optional = false) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (optional && error?.code === 'ENOENT') return null;
    throw new AlertError('alert-config');
  }
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch {
    throw new AlertError('alert-config');
  }
  if (!Array.isArray(snapshot?.groups) || !snapshot.groups.every((group) =>
    Array.isArray(group?.probes) && group.probes.every((probe) =>
      typeof probe?.id === 'string' && STATUSES.has(probe.status)))) {
    throw new AlertError('alert-config');
  }
  const ids = snapshot.groups.flatMap(({ probes }) => probes.map(({ id }) => id));
  if (new Set(ids).size !== ids.length) throw new AlertError('alert-config');
  return snapshot;
}

function githubApi(fetchImpl, apiUrl, repository, token) {
  const base = `${apiUrl.href.replace(/\/$/, '')}/repos/${repository}`;
  return async (method, path, body, allowed = []) => {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new AlertError('alert-api');
    }
    if (!response.ok && !allowed.includes(response.status)) throw new AlertError('alert-api');
    return response;
  };
}

async function apiJson(response) {
  try {
    return await response.json();
  } catch {
    throw new AlertError('alert-api');
  }
}

async function listOpenIssues(request) {
  const path = `/issues?labels=${LABEL}&state=open&per_page=100`;
  const issues = [];
  for (let page = 1; ; page++) {
    const response = await request('GET', page === 1 ? path : `${path}&page=${page}`);
    const items = await apiJson(response);
    if (!Array.isArray(items) || items.some((issue) =>
      !Number.isSafeInteger(issue?.number) || issue.number < 1 ||
      (issue.body != null && typeof issue.body !== 'string'))) {
      throw new AlertError('alert-api');
    }
    issues.push(...items);
    // Keep requests on the configured API even when using the pagination header.
    if (!/<[^>]+>;\s*rel="next"/.test(response.headers.get('link') ?? '')) return issues;
  }
}

async function ensureLabel(request) {
  const label = await request('GET', `/labels/${LABEL}`, undefined, [404]);
  if (label.status !== 404) return;
  const created = await request('POST', '/labels', { name: LABEL, color: 'b60205' }, [422]);
  if (created.status === 422) {
    const { errors } = (await apiJson(created)) ?? {};
    if (!Array.isArray(errors) || !errors.some((error) => error?.code === 'already_exists')) {
      throw new AlertError('alert-api');
    }
  }
}

function timeInTaiwan(timestamp) {
  const time = typeof timestamp === 'string' ? Date.parse(timestamp) : NaN;
  if (!Number.isFinite(time)) throw new AlertError('alert-config');
  return `${TAIPEI_TIME.format(time)}（台灣時間）`;
}

function checkText(text, token) {
  if (text.includes('://') || /[a-z0-9-]+\.[a-z]{2,}/i.test(text) || text.includes(token)) {
    throw new AlertError('alert-leak-check');
  }
}

function statusPageLine(value, token) {
  if (!value) return [];
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !/^https?:\/\//i.test(value) || url.username || url.password ||
    isIP(url.hostname.replace(/^\[|\]$/g, '')) || /[\s\p{C}<>\[\]\\]/u.test(value) || value.includes(token)) {
    throw new AlertError('alert-leak-check');
  }
  return [`狀態頁：${value}`];
}

function issuePayload({ code, probe }, generatedAt, pageUrl, token) {
  const name = GROUP_NAMES.get(code);
  const probeCode = `${code}·${probe.label}`;
  const title = `${probeCode} 中斷`;
  const details = [
    `探測點：${probeCode}${name ? ` ${name}` : ''}`,
    `錯誤類別：${probe.error}`,
    `中斷時間：${timeInTaiwan(probe.downSince ?? probe.lastCheckedAt ?? generatedAt)}`,
  ];
  const marker = `<!-- uptime-probe-id: ${probe.id} -->`;
  checkText([title, ...details, marker].join('\n'), token);
  if (!/^S-\d{2}$/.test(code) || !/^[A-Z]$/.test(probe.label) ||
    probe.id !== `${code.toLowerCase().replace('-', '')}-${probe.label.toLowerCase()}` ||
    !ERRORS.has(probe.error)) {
    throw new AlertError('alert-config');
  }
  const body = [...details, ...statusPageLine(pageUrl, token), '', marker].join('\n');
  return { title, body, labels: [LABEL] };
}

export async function main({
  env = process.env,
  fetchImpl = globalThis.fetch,
  readFile = readText,
  stdout = console.log,
  stderr = console.error,
} = {}) {
  try {
    const token = env.GITHUB_TOKEN || env.GH_TOKEN;
    const repo = env.GITHUB_REPOSITORY;
    const apiUrl = env.GITHUB_API_URL && URL.canParse(env.GITHUB_API_URL) ? new URL(env.GITHUB_API_URL) : null;
    if (!token || !repo || !/^[\w-]+\/[\w.-]+$/.test(repo) || !env.NEW_STATUS ||
      !apiUrl || apiUrl.protocol !== 'https:' || apiUrl.username || apiUrl.password ||
      apiUrl.search || apiUrl.hash) {
      throw new AlertError('alert-config');
    }

    const [current, previous] = await Promise.all([
      readSnapshot(env.NEW_STATUS, readFile),
      env.PREV_STATUS ? readSnapshot(env.PREV_STATUS, readFile, true) : null,
    ]);
    const candidates = findAlertCandidates(previous, current);
    if (candidates.open.length === 0 && candidates.close.length === 0) {
      stdout('opened 0 closed 0');
      return 0;
    }
    const request = githubApi(fetchImpl, apiUrl, repo, token);
    const { open, close } = reconcileIssues(candidates, await listOpenIssues(request));
    const issues = open.map((action) => issuePayload(action, current.generatedAt, env.STATUS_PAGE_URL, token));
    const recoveries = close.map(({ issue, probe }) => {
      const body = `恢復時間：${timeInTaiwan(probe.lastCheckedAt ?? current.generatedAt)}`;
      checkText(body, token);
      return { issue, body };
    });

    if (issues.length > 0) await ensureLabel(request);
    for (const issue of issues) await request('POST', '/issues', issue);
    for (const { issue, body } of recoveries) {
      await request('POST', `/issues/${issue}/comments`, { body });
      await request('PATCH', `/issues/${issue}`, { state: 'closed' });
    }
    stdout(`opened ${issues.length} closed ${recoveries.length}`);
    return 0;
  } catch (error) {
    stderr(error instanceof AlertError ? error.message : 'alert-failed');
    return 1;
  }
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  process.exitCode = await main();
}
