import http from 'node:http';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { openDb, migrate } from './db.ts';

const host = process.env.HOST ?? '127.0.0.1';
const port = Number(process.env.PORT ?? 3000);
const dataDir = process.env.DATA_DIR ?? path.join(process.cwd(), 'data');
const dbPath = process.env.DB_PATH ?? path.join(dataDir, 'app.sqlite');
const shutdownTimeoutMs = (() => {
  const raw = process.env.SHUTDOWN_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 5000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 5000;
})();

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
 * Graceful shutdown invokes this callback exactly once.
 */
function cleanup(): void {
  clearInterval(heartbeatTimer);
  db.close();
}

let shuttingDown = false;
let exiting = false;
let cleaned = false;
let inFlight = 0;
let shutdownTimer: NodeJS.Timeout | undefined;

function cleanupOnce(): void {
  if (cleaned) return;
  cleaned = true;
  cleanup();
}

function exitNow(code: number): void {
  if (exiting) return;
  exiting = true;
  if (shutdownTimer !== undefined) {
    clearTimeout(shutdownTimer);
    shutdownTimer = undefined;
  }
  try {
    server.close();
  } catch {
    // Listener may already be closed.
  }
  try {
    server.closeAllConnections();
  } catch {
    // Older runtimes may not expose this helper.
  }
  try {
    cleanupOnce();
  } catch {
    // Cleanup must not prevent the process from exiting.
  }
  process.exit(code);
}

function maybeFinish(): void {
  if (!shuttingDown || exiting || inFlight > 0) return;
  if (shutdownTimer !== undefined) {
    clearTimeout(shutdownTimer);
    shutdownTimer = undefined;
  }
  exitNow(0);
}

function handleSignal(): void {
  if (exiting) return;
  if (shuttingDown) {
    // A second signal while draining forces an immediate exit but still cleans up once.
    exitNow(1);
    return;
  }
  shuttingDown = true;
  try {
    server.closeIdleConnections();
  } catch {
    // Older runtimes may not expose this helper.
  }
  if (inFlight === 0) {
    exitNow(0);
    return;
  }
  shutdownTimer = setTimeout(() => {
    exitNow(1);
  }, shutdownTimeoutMs);
}

process.on('SIGTERM', handleSignal);
process.on('SIGINT', handleSignal);

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
    ...headers,
  });
  res.end(data);
}

const server = http.createServer((req, res) => {
  inFlight += 1;
  let done = false;
  const markDone = (): void => {
    if (done) return;
    done = true;
    inFlight -= 1;
    if (shuttingDown) maybeFinish();
  };
  res.on('finish', markDone);
  res.on('close', markDone);

  if (shuttingDown) {
    sendJson(res, 503, { code: 'SHUTTING_DOWN' }, { connection: 'close' });
    return;
  }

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
      if (res.writableEnded || res.destroyed) return;
      try {
        const info = insertEvent.run('slow');
        sendJson(res, 200, { ok: true, ms, id: Number(info.lastInsertRowid) });
      } catch {
        if (!res.headersSent) {
          sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
        }
      }
    }, ms);
    return;
  }

  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
});

server.listen(port, host, () => {
  console.log(`server listening on ${host}:${port}`);
});
