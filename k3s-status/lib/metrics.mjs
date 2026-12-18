const CERT_SAMPLE = /^gatus_results_certificate_expiration_seconds\{(.*)\}[ \t]+([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)(?:[ \t]+[+-]?\d+)?[ \t]*$/;

export function parseCertificateMetrics(text) {
  const certificates = new Map();
  const label = /[ \t]*([a-zA-Z_]\w*)[ \t]*=[ \t]*"((?:[^"\\]|\\["\\n])*)"[ \t]*(?:,[ \t]*|$)/y;

  for (const line of text.split(/\r?\n/)) {
    const sample = CERT_SAMPLE.exec(line);
    if (!sample) continue;
    const [, labels, value] = sample;
    const seconds = Number(value);
    if (!Number.isFinite(seconds)) continue;

    let group;
    let name;
    label.lastIndex = 0;
    while (label.lastIndex < labels.length) {
      const match = label.exec(labels);
      if (!match) break;
      const [, key, raw] = match;
      if (key !== 'group' && key !== 'name') continue;
      const decoded = raw.replace(/\\(["\\n])/g, (_, char) => char === 'n' ? '\n' : char);
      if (key === 'group') group = decoded;
      else name = decoded;
    }
    if (label.lastIndex !== labels.length || group === undefined || name === undefined) continue;

    if (!certificates.has(group)) certificates.set(group, new Map());
    const stations = certificates.get(group);
    stations.set(name, Math.min(stations.get(name) ?? Infinity, seconds));
  }
  return certificates;
}
