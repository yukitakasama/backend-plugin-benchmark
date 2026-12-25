import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  startServer,
  request,
  waitFor,
  sleep,
  getTmpDir,
  removeDir,
  WORKDIR,
} from '../../../harness/lib/bench.mjs';

export { sleep, getTmpDir, removeDir, WORKDIR, request };

export async function withServer(options, fn) {
  const server = await startServer(options);
  try {
    return await fn(server);
  } finally {
    await server.stop();
    await server.cleanupData();
  }
}

export function ctxHeaders(tenantId, userId, requestId) {
  return {
    'x-tenant-id': tenantId,
    'x-user-id': userId,
    'x-request-id': requestId,
  };
}

export function parseLogs(text) {
  const logs = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && typeof parsed.msg === 'string') logs.push(parsed);
    } catch {
      // ignore non-JSON or partial lines
    }
  }
  return logs;
}

export function serverLogs(server) {
  return parseLogs(`${server.stdout}\n${server.stderr}`);
}

export async function waitForLogs(server, predicate, options = {}) {
  const { timeoutMs = 8000, message = 'log condition not met' } = options;
  return waitFor(
    () => {
      const logs = serverLogs(server);
      if (predicate(logs)) return logs;
      return false;
    },
    { timeoutMs, intervalMs: 25, message },
  );
}

export function readRows(dbPath, sql, params = []) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

export function readOrderRow(dbPath, id) {
  return readRows(
    dbPath,
    'SELECT id, tenant_id, user_id, customer_email, status, amount_cents, currency, created_at, updated_at FROM orders WHERE id = ?',
    [id],
  )[0];
}

export function readAuditRows(dbPath, action) {
  if (action) {
    return readRows(
      dbPath,
      'SELECT id, tenant_id, user_id, request_id, action, order_id, created_at FROM audit_events WHERE action = ? ORDER BY id',
      [action],
    );
  }
  return readRows(
    dbPath,
    'SELECT id, tenant_id, user_id, request_id, action, order_id, created_at FROM audit_events ORDER BY id',
  );
}

export function startMock(handler) {
  const sockets = new Set();
  const requests = [];
  let currentHandler =
    handler ||
    ((req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
  const server = http.createServer((req, res) => {
    const entry = { method: req.method, url: req.url, headers: req.headers, at: Date.now() };
    requests.push(entry);
    try {
      currentHandler(req, res);
    } catch (err) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(String(err));
    }
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        server,
        requests,
        setHandler(fn) {
          currentHandler = fn;
        },
        async close() {
          for (const socket of sockets) socket.destroy();
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

export function tempFilePath(dir, name) {
  return path.join(dir, name);
}
