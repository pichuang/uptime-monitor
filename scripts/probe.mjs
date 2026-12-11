import { readFile as readText, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { inspectTarget, readCertDays } from './lib/network.mjs';
import { isHistory, updateState } from './lib/state.mjs';

const SITES_PATH = new URL('../config/sites.json', import.meta.url);
const ERROR_CATEGORIES = ['config', 'timeout', 'dns', 'tls', 'connect', 'http', 'content', 'synthetic', 'stale'];
const PROBE_DEADLINE_MS = 25_000;

function escapeCommandValue(value) {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function loadTargets(targets, sourceIds, mask, stdout) {
  let values = targets;
  if (typeof targets === 'string') {
    try {
      values = JSON.parse(targets);
    } catch {
      values = null;
    }
  }

  const targetsById = new Map();
  const secrets = new Set();
  if (!values || typeof values !== 'object' || Array.isArray(values)) return { targetsById, secrets };
  for (const [id, value] of Object.entries(values)) {
    if (sourceIds.has(id)) continue;
    const legacy = typeof value === 'string';
    const target = legacy ? { url: value } : value;
    if (!target || typeof target !== 'object' || Array.isArray(target)) continue;

    const address = Object.hasOwn(target, 'url') ? target.url : undefined;
    const url = typeof address === 'string' && URL.canParse(address) ? new URL(address) : null;
    const hasExpect = Object.hasOwn(target, 'expect');
    const expect = hasExpect ? target.expect : undefined;
    const keywords = Array.isArray(expect)
      ? expect.filter((keyword) => typeof keyword === 'string' && keyword.length > 0) : [];
    if (mask) {
      if (url?.hostname) {
        stdout(`::add-mask::${escapeCommandValue(url.hostname)}`);
        stdout(`::add-mask::${escapeCommandValue(address)}`);
      }
      for (const keyword of keywords) stdout(`::add-mask::${escapeCommandValue(keyword)}`);
    }
    if (!url?.hostname) continue;
    if (!legacy && (url.protocol !== 'https:' ||
      Object.keys(target).some((key) => key !== 'url' && key !== 'expect') ||
      (hasExpect && (keywords.length === 0 || keywords.length !== expect.length)))) continue;
    secrets.add(url.hostname.toLowerCase().replace(/^\[|\]$/g, ''));
    if (url.protocol !== 'https:') continue;
    targetsById.set(id, { url, expect });
    for (const keyword of keywords) {
      secrets.add(keyword.toLowerCase());
      secrets.add(JSON.stringify(keyword).slice(1, -1).toLowerCase());
    }
  }
  return { targetsById, secrets };
}

async function readHistory(path, readFile) {
  if (!path) return { previous: null, warning: 'previous-missing' };
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    return { previous: null, warning: error?.code === 'ENOENT' ? 'previous-missing' : 'previous-read' };
  }
  try {
    const previous = JSON.parse(text);
    if (isHistory(previous)) return { previous, warning: null };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return { previous: null, warning: 'previous-invalid' };
}

async function readBooking(path, readFile, now, signal) {
  const stale = { status: 'unknown', error: 'stale' };
  if (!path) return stale;
  let text;
  try {
    text = await readFile(path, { encoding: 'utf8', signal });
  } catch {
    return stale;
  }
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) return stale;
    throw error;
  }
  if (value?.schema !== 1 || (value.status !== 'up' && value.status !== 'down') ||
    Object.keys(value).length !== 3 || typeof value.checkedAt !== 'string') return stale;

  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(\.\d+)?(?:Z|\+00:00)$/.exec(value.checkedAt);
  if (!match) return stale;
  const timestamp = new Date(value.checkedAt);
  // Date can normalize out-of-range calendar dates instead of rejecting them.
  if (!Number.isFinite(timestamp.getTime()) || timestamp.toISOString().slice(0, 19) !== match[1]) return stale;
  const ageMs = now().getTime() - timestamp.getTime();
  if (ageMs < -5 * 60_000) return stale;

  const lastCheckedAt = match[2] ? timestamp.toISOString() : `${match[1]}Z`;
  if (ageMs > 75 * 60_000) return { ...stale, lastCheckedAt };
  return { status: value.status, error: value.status === 'down' ? 'synthetic' : null, lastCheckedAt };
}

function validSites(sites) {
  return Array.isArray(sites) && sites.every((site) =>
    typeof site?.code === 'string' &&
    (!Object.hasOwn(site, 'degradedMs') || (Number.isInteger(site.degradedMs) && site.degradedMs > 0)) &&
    Array.isArray(site.probes) && site.probes.every((probe) =>
      typeof probe?.id === 'string' && typeof probe.label === 'string' &&
      (!Object.hasOwn(probe, 'anyResponse') || typeof probe.anyResponse === 'boolean') &&
      (!Object.hasOwn(probe, 'source') || probe.source === 'booking')));
}

function summarize(groups, durationMs, stdout) {
  const counts = Object.fromEntries(ERROR_CATEGORIES.map((category) => [category, 0]));
  for (const { code, status, probes } of groups) {
    stdout(`${code} ${status}`);
    for (const { error } of probes) {
      if (error !== null) counts[error]++;
    }
  }
  stdout(`durationMs ${durationMs}`);
  stdout(ERROR_CATEGORIES.map((category) => `${category} ${counts[category]}`).join(' '));
}

export async function main({
  argv = process.argv,
  env = process.env,
  targets = env.TARGETS,
  prevPath = argv[2] ?? env.PREV_STATUS,
  outPath = argv[3] ?? env.OUT_STATUS,
  readFile = readText,
  fetchImpl = globalThis.fetch,
  readCertificate = readCertDays,
  now = () => new Date(),
  monotonicNow = () => performance.now(),
  sleep = delay,
  deadlineMs = PROBE_DEADLINE_MS,
  stdout = console.log,
  stderr = console.error,
} = {}) {
  try {
    if (!outPath) {
      stderr('output-config');
      return 1;
    }
    const start = monotonicNow();
    const { previous, warning } = await readHistory(prevPath, readFile);
    let sites;
    try {
      ({ sites } = JSON.parse(await readFile(SITES_PATH, 'utf8')));
    } catch {
      stderr('sites-config');
      return 1;
    }
    if (!validSites(sites)) {
      stderr('sites-config');
      return 1;
    }

    const sourceIds = new Set(sites.flatMap(({ probes }) => probes.filter(({ source }) => source).map(({ id }) => id)));
    const { targetsById, secrets } = loadTargets(targets, sourceIds, env.GITHUB_ACTIONS === 'true', stdout);
    const controller = new AbortController();
    const { signal } = controller;
    const { promise: deadline, resolve: expire } = Promise.withResolvers();
    const timer = setTimeout(() => {
      expire();
      controller.abort();
    }, deadlineMs);

    let measures;
    try {
      const booking = sourceIds.size ? Promise.race([
        readBooking(env.BOOKING_STATUS, readFile, now, signal),
        deadline.then(() => ({ status: 'unknown', error: 'stale' })),
      ]) : null;
      const dependencies = { fetchImpl, readCertificate, now, monotonicNow, sleep, signal, deadline };
      measures = await Promise.all(sites.map(async ({ code, probes, degradedMs }) => ({
        code,
        probes: await Promise.all(probes.map(async ({ id, label, anyResponse, source }) => {
          if (source === 'booking') return { id, label, responseMs: null, certDays: null, ...await booking };
          const target = targetsById.get(id);
          const result = target
            ? await inspectTarget(target.url, { ...dependencies, degradedMs, anyResponse, expect: target.expect })
            : { status: 'unknown', httpStatus: null, responseMs: null, error: 'config', certDays: null };
          // HTTP status codes are not published.
          const { httpStatus: _httpStatus, ...published } = result;
          return { id, label, ...published };
        })),
      })));
    } finally {
      clearTimeout(timer);
    }

    const generatedAt = now().toISOString();
    const { groups, incidents } = updateState(measures, previous, generatedAt);
    const durationMs = Math.ceil(monotonicNow() - start);
    const snapshot = {
      schema: 1,
      generatedAt,
      intervalMinutes: 5,
      run: { id: env.GITHUB_RUN_ID || 'local', durationMs },
      groups,
      incidents,
    };

    const text = `${JSON.stringify(snapshot, null, 2)}\n`;
    const lowerText = text.toLowerCase();
    if ([...secrets].some((secret) => lowerText.includes(secret))) {
      stderr('leak-check');
      return 1;
    }

    try {
      await writeFile(outPath, text, 'utf8');
    } catch {
      stderr('output-write');
      return 1;
    }
    if (warning) stderr(warning);
    summarize(groups, durationMs, stdout);
    return 0;
  } catch {
    stderr('probe-failed');
    return 1;
  }
}

if (import.meta.main ?? (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  process.exitCode = await main();
}
