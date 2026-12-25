import http from 'node:http';
import { openDb, migrate } from './db.ts';

const db = openDb();
migrate(db);

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

type ImportRow = {
  id: string;
  status: string;
  file_name: string;
  total_bytes: number;
  bytes_read: number;
  records_read: number;
  success_count: number;
  error_count: number;
  started_at: string;
  finished_at: string | null;
};

const server = http.createServer((req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    const match = req.method === 'GET' ? /^\/api\/imports\/([^/]+)$/.exec(url.pathname) : null;
    if (match) {
      const id = decodeURIComponent(match[1]);
      const row = db.prepare(
        'SELECT id, status, file_name, total_bytes, bytes_read, records_read, success_count, error_count, started_at, finished_at FROM imports WHERE id = ?'
      ).get(id) as ImportRow | undefined;
      if (!row) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Import not found' });
        return;
      }
      sendJson(res, 200, {
        id: row.id,
        status: row.status,
        fileName: row.file_name,
        bytesRead: Number(row.bytes_read),
        totalBytes: Number(row.total_bytes),
        recordsRead: Number(row.records_read),
        successCount: Number(row.success_count),
        errorCount: Number(row.error_count),
        startedAt: row.started_at,
        finishedAt: row.finished_at ?? null,
      });
      return;
    }
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch {
    try {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    } catch { /* response already closed */ }
  }
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});
