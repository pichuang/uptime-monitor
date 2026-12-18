const GROUP_NAMES = new Map([
  ['S-01', '飛機'],
  ['S-02', '順流'],
  ['S-03', '大銘'],
  ['S-04', '黑空'],
]);

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_SECONDS = DAY_MS / 1000;
const ISO_TIMESTAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.(\d{1,9}))?(?:Z|[+-]\d\d:\d\d)$/;

function parseResult(result) {
  if (typeof result?.success !== 'boolean' || typeof result.timestamp !== 'string') return null;
  const timestamp = ISO_TIMESTAMP.exec(result.timestamp);
  if (!timestamp) return null;
  const time = Date.parse(result.timestamp);
  if (!Number.isFinite(time)) return null;

  const { success, duration, status } = result;
  return {
    time,
    subMs: Number((timestamp[1] ?? '').padEnd(9, '0').slice(3)),
    value: {
      t: new Date(time).toISOString(),
      ok: success,
      ms: Number.isFinite(duration) && duration >= 0 ? Math.round(duration / 1e6) : null,
      code: Number.isInteger(status) && status > 0 ? status : null,
    },
  };
}

function availability(ok, count) {
  return count ? Math.round(ok * 1000 / count) / 10 : null;
}

export function sanitizeStatuses(payload, now = new Date(), certificates) {
  if (!Array.isArray(payload)) throw new TypeError('Expected an array of statuses');

  const generatedAt = now.toISOString();
  const end = now.getTime();
  const start = end - DAY_MS;
  const stations = [];
  let normal = 0;
  let latestMsTotal = 0;
  let latestMsCount = 0;
  let recentChecks = 0;
  let recentSuccesses = 0;
  let certMinDays = null;
  let certWarn = 0;

  for (const entry of payload) {
    const { group, name: id, results } = entry ?? {};
    if (typeof group !== 'string' || !/^S-[0-9]{2}$/.test(group) ||
        typeof id !== 'string' || !/^s[0-9]{2}-[a-z0-9]$/.test(id) || !Array.isArray(results)) {
      continue;
    }

    const checks = results.map(parseResult).filter(Boolean)
      .sort((a, b) => a.time - b.time || a.subMs - b.subMs);
    const recent = checks.filter(({ time }) => time >= start && time <= end);
    const successes = recent.filter(({ value }) => value.ok).length;
    const latest = checks.at(-1)?.value;
    const up = latest?.ok ?? false;
    if (up) normal++;
    if (latest?.ms != null) {
      latestMsTotal += latest.ms;
      latestMsCount++;
    }
    recentChecks += recent.length;
    recentSuccesses += successes;

    const seconds = certificates?.get(group)?.get(id);
    const certDays = Number.isFinite(seconds) ? Math.floor(seconds / DAY_SECONDS) : null;
    if (certDays !== null) {
      certMinDays = Math.min(certMinDays ?? Infinity, certDays);
      if (certDays < 14) certWarn++;
    }

    stations.push({
      group,
      groupName: GROUP_NAMES.get(group) ?? null,
      id,
      label: id.at(-1).toUpperCase(),
      up,
      avail24h: availability(successes, recent.length),
      certDays,
      results: checks.slice(-100).map(({ value }) => value),
    });
  }

  stations.sort((a, b) => a.group.localeCompare(b.group) || a.id.localeCompare(b.id));
  return {
    generatedAt,
    summary: {
      total: stations.length,
      normal,
      // 沒有結果與最後一筆失敗都算異常。
      abnormal: stations.length - normal,
      avgMs: latestMsCount ? Math.round(latestMsTotal / latestMsCount) : null,
      avail24h: availability(recentSuccesses, recentChecks),
      certMinDays,
      certWarn,
      lastUpdated: generatedAt,
    },
    stations,
  };
}
