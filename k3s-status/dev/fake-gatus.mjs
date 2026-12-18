import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

const port = Number(process.argv[2] ?? process.env.PORT ?? 9081);
const fixture = JSON.parse(await readFile(new URL('../test/fixtures/gatus-statuses.json', import.meta.url), 'utf8'));
const latest = Math.max(...fixture.flatMap(({ results }) => results.map(({ timestamp }) => Date.parse(timestamp))));
const shift = Date.now() - latest;

// 平移虛構的時間戳，讓每次啟動的 24 小時統計都有範例資料。
for (const { results } of fixture) {
  for (const result of results) {
    result.timestamp = new Date(Date.parse(result.timestamp) + shift).toISOString();
  }
}
const body = JSON.stringify(fixture);
const certDays = [-1, 9, 14, 29, 30, 46, 121];
const metrics = [
  '# TYPE gatus_results_certificate_expiration_seconds gauge',
  ...fixture.slice(0, -1).map(({ group, name }, index) => {
    const seconds = (certDays[index] ?? 60) * 86400;
    return `gatus_results_certificate_expiration_seconds{group=${JSON.stringify(group)},name=${JSON.stringify(name)},key="fake-certificate-key",url="https://secret.example",type="HTTP"} ${seconds}`;
  }),
].join('\n') + '\n';

const server = createServer((req, res) => {
  const path = req.url.split('?')[0];
  if (req.method === 'GET') {
    if (path === '/api/v1/endpoints/statuses') {
      return res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(body);
    }
    if (path === '/metrics') {
      return res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' }).end(metrics);
    }
  }
  res.writeHead(404).end();
});
server.listen(port, 'localhost', () => console.log(`fake-gatus: listening on port ${server.address().port}`));
