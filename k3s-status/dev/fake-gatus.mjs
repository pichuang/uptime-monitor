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

const server = createServer((req, res) => {
  if (req.method !== 'GET' || req.url.split('?')[0] !== '/api/v1/endpoints/statuses') {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(body);
});
server.listen(port, 'localhost', () => console.log(`fake-gatus: listening on port ${server.address().port}`));
