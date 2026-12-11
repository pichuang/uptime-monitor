import { isIP } from 'node:net';
import { connect } from 'node:tls';

const TIMEOUT_MS = 10_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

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

async function readBodyPrefix(body) {
  if (!body) return '';

  const reader = body.getReader();
  const decoder = new TextDecoder();
  let remaining = MAX_BODY_BYTES;
  let text = '';
  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      const prefix = value.subarray(0, remaining);
      text += decoder.decode(prefix, { stream: true });
      remaining -= prefix.byteLength;
    }
    void reader.cancel().catch(() => {});
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

async function attempt(url, fetchImpl, monotonicNow, expect) {
  const start = monotonicNow();
  try {
    const response = await fetchImpl(url.href, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirect: 'manual',
      headers: { 'User-Agent': 'uptime-probe' },
    });
    const responseMs = Math.ceil(monotonicNow() - start);
    const httpStatus = response.status;
    let error = httpStatus >= 400 ? 'http' : null;
    if (expect && httpStatus >= 200 && httpStatus < 300) {
      const text = await readBodyPrefix(response.body);
      if (!expect.every((keyword) => text.includes(keyword))) error = 'content';
    } else {
      void response.body?.cancel().catch(() => {});
    }
    return { httpStatus, responseMs, error };
  } catch (error) {
    return { httpStatus: null, responseMs: null, error: classifyError(error) };
  }
}

export async function inspectTarget(url, {
  fetchImpl, readCertificate, now, monotonicNow, sleep, degradedMs = 3_000, anyResponse = false, expect,
}) {
  async function checkHttp() {
    const first = await attempt(url, fetchImpl, monotonicNow, expect);
    if (first.httpStatus !== null && first.httpStatus < 500 && first.error !== 'content') return first;
    await sleep(3_000);
    return attempt(url, fetchImpl, monotonicNow, expect);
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
  const acceptedClientError = anyResponse && httpStatus >= 400 && httpStatus < 500;
  const error = acceptedClientError ? null : httpError;
  const degraded = (acceptedClientError || (httpStatus >= 200 && httpStatus < 400)) &&
    (responseMs > degradedMs || (certDays !== null && certDays < 14));
  const status = error ? 'down' : degraded ? 'degraded' : 'up';
  return { status, httpStatus, responseMs, error, certDays };
}
