import http from 'node:http';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { openDb, migrate } from './db.ts';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), 'data');
const dbPath = process.env.DB_PATH ?? path.join(dataDir, 'app.sqlite');

const db = openDb(dbPath);
migrate(db);

const insertEvent = db.prepare('INSERT INTO events (type) VALUES (?)');
const insertHeartbeat = db.prepare('INSERT INTO heartbeats (at) VALUES (?)');

const heartbeatTimer = setInterval(() => {
  try {
    insertHeartbeat.run(new Date().toISOString());
  } catch {
    // The database may already be closed while the process is exiting.
  }
}, 200);

/**
 * Existing cleanup callback: stop the heartbeat timer and close the database.
 * Graceful shutdown must invoke this callback exactly once.
 */
function cleanup(): void {
  clearInterval(heartbeatTimer);
  db.close();
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/events') {
    const rows = db.prepare('SELECT id, type, created_at FROM events ORDER BY id DESC LIMIT 100').all();
    sendJson(res, 200, { events: rows });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/slow') {
    const rawMs = url.searchParams.get('ms');
    const parsedMs = rawMs === null ? 1000 : Number(rawMs);
    const ms = Number.isFinite(parsedMs) ? Math.max(0, Math.min(60000, Math.floor(parsedMs))) : 1000;
    setTimeout(() => {
      try {
        const info = insertEvent.run('slow');
        sendJson(res, 200, { ok: true, ms, id: Number(info.lastInsertRowid) });
      } catch {
        sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
      }
    }, ms);
    return;
  }

  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
});

server.listen(port, host, () => {
  console.log(`server listening on ${host}:${port}`);
});

// Baseline: SIGTERM/SIGINT use the default Node behaviour (immediate exit).
// The cleanup callback above exists but is not wired to any signal handler yet.
void cleanup;
