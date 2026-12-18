import { createServer } from 'node:http';
import { realpathSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseCertificateMetrics } from './lib/metrics.mjs';
import { sanitizeStatuses } from './lib/sanitize.mjs';

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));
const STATUS_PATH = '/api/v1/endpoints/statuses?page=1&pageSize=100';
const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
]);
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

function send(req, res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function requestPath(url) {
  // 檢查原始路徑再解碼，避免 URL 正規化先消去 dot segment。
  const path = decodeURIComponent(url.split('?')[0]);
  if (!path.startsWith('/') || /[\\\0]/.test(path) ||
      path.split('/').some((part) => part === '.' || part === '..')) return null;
  return path;
}

async function serveStatic(req, res, path) {
  const asset = path === '/' ? '/index.html' : path;
  const type = MIME_TYPES.get(extname(asset));
  if (!type) return send(req, res, 404, 'not found');
  try {
    const root = await realpath(PUBLIC_DIR);
    const file = await realpath(join(root, asset));
    if (!file.startsWith(`${root}${sep}`) || !(await stat(file)).isFile()) {
      return send(req, res, 404, 'not found');
    }
    return send(req, res, 200, await readFile(file), type);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return send(req, res, 404, 'not found');
    return send(req, res, 500, 'internal error');
  }
}

export function createApp({
  gatusUrl = process.env.GATUS_URL ?? 'http://gatus:8080',
  fetchImpl = fetch,
  now = () => new Date(),
  pollMs = 30_000,
  timeoutMs = 10_000,
  logError = console.error,
} = {}) {
  let snapshot;
  let inFlight;
  let timer;

  async function fetchGatus(path, read, source = 'Gatus') {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetchImpl(new URL(path, gatusUrl), { signal, redirect: 'error' });
      if (!response.ok) {
        await response.body?.cancel();
        logError(`${source}: HTTP ${response.status}`);
        return;
      }
      return await read(response);
    } catch (error) {
      const category = signal.aborted ? 'TimeoutError'
        : error instanceof SyntaxError ? 'SyntaxError'
        : error instanceof TypeError ? 'TypeError' : 'Error';
      logError(`${source}: ${category}`);
    }
  }

  async function poll() {
    const metrics = fetchGatus('/metrics', async (response) =>
      parseCertificateMetrics(await response.text()), 'Gatus metrics');
    const statuses = fetchGatus(STATUS_PATH, async (response) => {
      const payload = await response.json();
      const certificates = await metrics;
      return JSON.stringify(sanitizeStatuses(payload, now(), certificates));
    });
    const [next] = await Promise.all([statuses, metrics]);
    if (next !== undefined) snapshot = next;
  }

  function refresh() {
    return inFlight ??= poll().finally(() => { inFlight = undefined; });
  }

  const server = createServer((req, res) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      return send(req, res, 405, 'method not allowed');
    }
    let path;
    try {
      path = requestPath(req.url);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
    }
    if (!path) return send(req, res, 404, 'not found');
    if (path === '/healthz') return send(req, res, 200, 'ok');
    if (path === '/api/status.json') {
      res.setHeader('Cache-Control', 'max-age=15');
      return send(req, res, snapshot === undefined ? 503 : 200,
        snapshot ?? '{"error":"unavailable"}', 'application/json; charset=utf-8');
    }
    return serveStatic(req, res, path);
  });

  server.on('listening', () => {
    void refresh();
    timer = setInterval(refresh, pollMs);
  });
  server.on('close', () => clearInterval(timer));

  return { server, refresh };
}

// ConfigMap 掛載的檔案是 symlink，要比對實際路徑才能判斷是否為主程式
const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isMain) {
  const port = Number(process.env.PORT ?? 8080);
  const { server } = createApp();
  server.listen(port, () => console.log(`status-eva: listening on port ${server.address().port}`));
}
