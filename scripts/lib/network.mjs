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

export function readCertDays(url, now, signal) {
  if (url.protocol !== 'https:' || signal?.aborted) return null;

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
      signal?.removeEventListener('abort', cancel);
      socket.destroy();
      resolve(days);
    };
    const cancel = () => finish(null);

    signal?.addEventListener('abort', cancel, { once: true });
    socket.once('secureConnect', () => {
      const expiresAt = Date.parse(socket.getPeerCertificate()?.valid_to);
      finish(Number.isFinite(expiresAt) ? Math.floor((expiresAt - now().getTime()) / 86_400_000) : null);
    });
    socket.once('error', cancel);
    socket.once('timeout', cancel);
    socket.once('close', cancel);
  });
}

async function matchesBody(body, expect) {
  if (!body) return false;

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const pending = new Set(expect);
  const overlap = expect.reduce((length, keyword) => Math.max(length, keyword.length), 1) - 1;
  let remaining = MAX_BODY_BYTES;
  let tail = '';
  function match(text) {
    for (const keyword of pending) {
      if (text.includes(keyword)) pending.delete(keyword);
    }
    return pending.size === 0;
  }

  try {
    while (remaining > 0) {
      const { done, value } = await reader.read();
      if (done) return match(tail + decoder.decode());
      const prefix = value.subarray(0, remaining);
      remaining -= prefix.byteLength;
      const text = tail + decoder.decode(prefix, { stream: true });
      if (match(text)) break;
      tail = overlap > 0 ? text.slice(-overlap) : '';
    }
    void reader.cancel().catch(() => {});
    return pending.size === 0 || match(tail + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

async function attempt(url, fetchImpl, monotonicNow, expect, signal) {
  const start = monotonicNow();
  try {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const response = await fetchImpl(url.href, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'manual',
      headers: { 'User-Agent': 'uptime-probe' },
    });
    const responseMs = Math.ceil(monotonicNow() - start);
    const httpStatus = response.status;
    let error = httpStatus >= 400 ? 'http' : null;
    if (expect && httpStatus >= 200 && httpStatus < 300) {
      if (!await matchesBody(response.body, expect)) error = 'content';
    } else {
      void response.body?.cancel().catch(() => {});
    }
    return { httpStatus, responseMs, error };
  } catch (error) {
    return { httpStatus: null, responseMs: null, error: classifyError(error) };
  }
}

export async function inspectTarget(url, {
  fetchImpl, readCertificate, now, monotonicNow, sleep, signal, deadline, degradedMs = 3_000, anyResponse = false, expect,
}) {
  async function checkHttp() {
    const first = await attempt(url, fetchImpl, monotonicNow, expect, signal);
    if (first.httpStatus !== null && first.httpStatus < 500 && first.error !== 'content') return first;
    signal?.throwIfAborted();
    await sleep(3_000, undefined, { signal });
    signal?.throwIfAborted();
    return attempt(url, fetchImpl, monotonicNow, expect, signal);
  }

  async function checkCert() {
    try {
      const days = await readCertificate(url, now, signal);
      return Number.isFinite(days) ? days : null;
    } catch {
      return null;
    }
  }

  const httpCheck = checkHttp();
  const certCheck = checkCert();
  const [http, certDays] = await Promise.all(deadline ? [
    Promise.race([httpCheck, deadline.then(() => ({ httpStatus: null, responseMs: null, error: 'timeout' }))]),
    Promise.race([certCheck, deadline.then(() => null)]),
  ] : [httpCheck, certCheck]);
  const { httpStatus, responseMs, error: httpError } = http;
  const acceptedClientError = anyResponse && httpStatus >= 400 && httpStatus < 500;
  const error = acceptedClientError ? null : httpError;
  const degraded = (acceptedClientError || (httpStatus >= 200 && httpStatus < 400)) &&
    (responseMs > degradedMs || (certDays !== null && certDays < 14));
  const status = error ? 'down' : degraded ? 'degraded' : 'up';
  return { status, httpStatus, responseMs, error, certDays };
}
