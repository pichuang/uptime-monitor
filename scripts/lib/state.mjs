const DAY_MS = 86_400_000;
const TAIWAN_OFFSET_MS = 8 * 60 * 60 * 1_000;
const STATUSES = ['down', 'degraded', 'up', 'unknown'];
const WINDOWS = ['24h', '7d', '30d', '90d'];
const COUNTS = ['checks', 'up', 'degraded', 'down'];
const INCIDENT_FIELDS = ['probeId', 'status', 'startedAt', 'endedAt'];

function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isTimestamp(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

function isNullableTimestamp(value) {
  return value === null || isTimestamp(value);
}

export function isHistory(value) {
  return value?.schema === 1 && Array.isArray(value.groups) && Array.isArray(value.incidents) &&
    value.groups.every((group) => Array.isArray(group?.probes) && group.probes.every((probe) =>
      typeof probe?.id === 'string' && STATUSES.includes(probe.status) &&
      [probe.lastCheckedAt, probe.upSince, probe.downSince].every(isNullableTimestamp) &&
      hasKeys(probe.availability, WINDOWS) && WINDOWS.every((window) => {
        const percent = probe.availability[window];
        return percent === null || (Number.isFinite(percent) && percent >= 0 && percent <= 100);
      }) &&
      Array.isArray(probe.daily) && probe.daily.every((bucket) =>
        hasKeys(bucket, ['date', ...COUNTS]) && typeof bucket.date === 'string' &&
        /^\d{4}-\d\d-\d\d$/.test(bucket.date) &&
        COUNTS.every((key) => Number.isSafeInteger(bucket[key]) && bucket[key] >= 0)))) &&
    value.incidents.every((incident) =>
      hasKeys(incident, INCIDENT_FIELDS) && typeof incident.probeId === 'string' &&
      incident.status === 'down' && isTimestamp(incident.startedAt) && isNullableTimestamp(incident.endedAt));
}

function taiwanDate(timestamp) {
  return new Date(timestamp + TAIWAN_OFFSET_MS).toISOString().slice(0, 10);
}

function percentage(buckets) {
  let checks = 0;
  let available = 0;
  for (const bucket of buckets) {
    checks += bucket.checks;
    available += bucket.up + bucket.degraded;
  }
  return checks === 0 ? null : Math.round(available * 10_000 / checks) / 100;
}

export function availabilityFor(daily, timestamp) {
  const today = taiwanDate(timestamp);
  const yesterday = taiwanDate(timestamp - DAY_MS);
  return {
    // The current and previous Taiwan dates approximate a rolling 24-hour window.
    '24h': percentage(daily.filter(({ date }) => date === today || date === yesterday)),
    '7d': percentage(daily.slice(-7)),
    '30d': percentage(daily.slice(-30)),
    '90d': percentage(daily.slice(-90)),
  };
}

function updateDaily(previous, status, timestamp) {
  const date = taiwanDate(timestamp);
  const current = previous.find((bucket) => bucket.date === date) ??
    { date, checks: 0, up: 0, degraded: 0, down: 0 };
  const daily = previous.filter((bucket) => bucket.date !== date);
  daily.push({ ...current, checks: current.checks + 1, [status]: current[status] + 1 });
  return daily.sort((a, b) => a.date.localeCompare(b.date)).slice(-90);
}

export function groupStatus(probes) {
  return STATUSES.find((status) => probes.some((probe) => probe.status === status)) ?? 'unknown';
}

export function updateState(measuredGroups, previous, checkedAt) {
  const timestamp = Date.parse(checkedAt);
  const pastProbes = new Map((previous?.groups ?? [])
    .flatMap(({ probes }) => probes.map((probe) => [probe.id, probe])));
  const ids = new Set(measuredGroups.flatMap(({ probes }) => probes.map(({ id }) => id)));
  let incidents = (previous?.incidents ?? []).filter(({ probeId }) => ids.has(probeId));

  const groups = measuredGroups.map(({ code, probes }) => {
    const updated = probes.map((probe) => {
      const { id, status } = probe;
      const past = pastProbes.get(id);
      const daily = past?.daily ?? [];
      if (status === 'unknown') {
        return {
          ...probe,
          lastCheckedAt: probe.lastCheckedAt ?? past?.lastCheckedAt ?? null,
          upSince: past?.upSince ?? null,
          downSince: past?.downSince ?? null,
          availability: past?.availability ?? availabilityFor(daily, timestamp),
          daily,
        };
      }

      const down = status === 'down';
      const wasDown = past?.status === 'down';
      if (down && !wasDown) {
        incidents.unshift({ probeId: id, status: 'down', startedAt: checkedAt, endedAt: null });
      } else if (!down && wasDown) {
        incidents = incidents.map((incident) => incident.probeId === id && incident.endedAt === null
          ? { ...incident, endedAt: checkedAt }
          : incident);
      }

      const updatedDaily = updateDaily(daily, status, timestamp);
      return {
        ...probe,
        lastCheckedAt: probe.lastCheckedAt ?? checkedAt,
        upSince: down ? null : wasDown ? checkedAt : (past?.upSince ?? checkedAt),
        downSince: down ? (wasDown ? past.downSince : checkedAt) : null,
        availability: availabilityFor(updatedDaily, timestamp),
        daily: updatedDaily,
      };
    });
    return { code, status: groupStatus(updated), probes: updated };
  });

  incidents.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return { groups, incidents: incidents.slice(0, 20) };
}
