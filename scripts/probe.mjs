import { readFile as readText, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { inspectTarget, readCertDays } from './lib/network.mjs';
import { isHistory, updateState } from './lib/state.mjs';

const SITES_PATH = new URL('../config/sites.json', import.meta.url);
const ERROR_CATEGORIES = ['config', 'timeout', 'dns', 'tls', 'connect', 'http'];

function escapeCommandValue(value) {
  return value.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
}

function loadTargets(targets, mask, stdout) {
  let values = targets;
  if (typeof targets === 'string') {
    try {
      values = JSON.parse(targets);
    } catch {
      values = null;
    }
  }

  const urls = new Map();
  const hosts = new Set();
  if (!values || typeof values !== 'object' || Array.isArray(values)) return { urls, hosts };
  for (const [id, value] of Object.entries(values)) {
    if (typeof value !== 'string' || !URL.canParse(value)) continue;
    const url = new URL(value);
    if (!url.hostname) continue;
    if (mask) {
      stdout(`::add-mask::${escapeCommandValue(url.hostname)}`);
      stdout(`::add-mask::${escapeCommandValue(value)}`);
    }
    hosts.add(url.hostname.toLowerCase().replace(/^\[|\]$/g, ''));
    if (url.protocol === 'https:') urls.set(id, url);
  }
  return { urls, hosts };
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

function validSites(sites) {
  return Array.isArray(sites) && sites.every((site) =>
    typeof site?.code === 'string' &&
    (!Object.hasOwn(site, 'degradedMs') || (Number.isInteger(site.degradedMs) && site.degradedMs > 0)) &&
    Array.isArray(site.probes) && site.probes.every((probe) =>
      typeof probe?.id === 'string' && typeof probe.label === 'string' &&
      (!Object.hasOwn(probe, 'anyResponse') || typeof probe.anyResponse === 'boolean')));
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
  stdout = console.log,
  stderr = console.error,
} = {}) {
  try {
    const { urls, hosts } = loadTargets(targets, env.GITHUB_ACTIONS === 'true', stdout);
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

    const dependencies = { fetchImpl, readCertificate, now, monotonicNow, sleep };
    const measures = await Promise.all(sites.map(async ({ code, probes, degradedMs }) => ({
      code,
      probes: await Promise.all(probes.map(async ({ id, label, anyResponse }) => {
        const url = urls.get(id);
        const result = url ? await inspectTarget(url, { ...dependencies, degradedMs, anyResponse }) : {
          status: 'unknown', httpStatus: null, responseMs: null, error: 'config', certDays: null,
        };
        // The HTTP status code only decides up/down here; it is not published.
        const { httpStatus: _httpStatus, ...published } = result;
        return { id, label, ...published };
      })),
    })));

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
    if ([...hosts].some((host) => lowerText.includes(host))) {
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
