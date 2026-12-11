import { isIP } from 'node:net';
import { connect } from 'node:tls';

const TIMEOUT_MS = 10_000;

function classifyError(error) {
  const causes = [error, error?.cause];
  if (causes.some((cause) => cause?.name === 'AbortError' || cause?.name === 'TimeoutError')) {
    return 'timeout';
  }
  for (const { code } of causes.filter(Boolean)) {
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns';
    if (typeof code === 'string' && /CERT|UNABLE_TO_VERIFY|SELF_SIGNED|^ERR_TLS_|^ERR_SSL/.test(code)) {
      return 'tls';
    }
  }
  return 'connect';
}

export function readCertDays(url, now) {
  if (url.protocol !== 'https:') return null;

  const host = url.hostname.replace(/^\[|\]$/g, '');
  return new Promise((resolve) => {
    const socket = connect({
      host,
      port: url.port ? Number(url.port) : 443,
      servername: isIP(host) ? undefined : host,
      rejectUnauthorized: false,
      timeout: TIMEOUT_MS,
    });
    const finish = (days) => {
      socket.destroy();
      resolve(days);
    };

    socket.once('secureConnect', () => {
      const expiresAt = Date.parse(socket.getPeerCertificate()?.valid_to);
      finish(Number.isFinite(expiresAt) ? Math.floor((expiresAt - now().getTime()) / 86_400_000) : null);
    });
    socket.once('error', () => finish(null));
    socket.once('timeout', () => finish(null));
    socket.once('close', () => resolve(null));
  });
}

async function attempt(url, fetchImpl, monotonicNow) {
  const start = monotonicNow();
  let response;
  try {
    response = await fetchImpl(url.href, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual',
      headers: { 'User-Agent': 'uptime-probe' },
    });
  } catch (error) {
    return { httpStatus: null, responseMs: null, error: classifyError(error) };
  }

  const responseMs = Math.ceil(monotonicNow() - start);
  const httpStatus = response.status;
  // Only headers are measured; a body that has already closed needs no further cleanup.
  void response.body?.cancel().catch(() => {});
  return { httpStatus, responseMs, error: httpStatus >= 400 ? 'http' : null };
}

export async function inspectTarget(url, {
  fetchImpl, readCertificate, now, monotonicNow, sleep, degradedMs = 3_000, anyResponse = false,
}) {
  async function checkHttp() {
    const first = await attempt(url, fetchImpl, monotonicNow);
    if (first.httpStatus !== null && first.httpStatus < 500) return first;
    await sleep(3_000);
    return attempt(url, fetchImpl, monotonicNow);
  }

  async function checkCert() {
    try {
      const days = await readCertificate(url, now);
      return Number.isFinite(days) ? days : null;
    } catch {
      return null;
    }
  }

  const [http, certDays] = await Promise.all([checkHttp(), checkCert()]);
  const { httpStatus, responseMs, error: httpError } = http;
  const acceptedResponse = anyResponse && httpStatus !== null && httpStatus < 500;
  const error = acceptedResponse ? null : httpError;
  const degraded = (acceptedResponse || (httpStatus >= 200 && httpStatus < 400)) &&
    (responseMs > degradedMs || (certDays !== null && certDays < 14));
  const status = error ? 'down' : degraded ? 'degraded' : 'up';
  return { status, httpStatus, responseMs, error, certDays };
}
