import http from 'node:http';
import { openDb, migrate } from './db.ts';
import { getJob } from './queue.ts';

const db = openDb();
migrate(db);

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  const match = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
  if (req.method === 'GET' && match) {
    const job = getJob(decodeURIComponent(match[1]));
    if (!job) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Job not found' });
      return;
    }
    sendJson(res, 200, job);
    return;
  }
  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});