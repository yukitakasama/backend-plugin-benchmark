import http from 'node:http';
import process from 'node:process';
import { getOrderCached, invalidateOrderCache } from './cache.ts';
import { openDb } from './db.ts';
import { logError, logInfo } from './logger.ts';
import { insertOrder, listOrders, toOrder } from './orders.ts';
import { fetchUpstream } from './upstream.ts';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || './data/observability.sqlite';
const UPSTREAM_URL = process.env.UPSTREAM_URL || 'http://127.0.0.1:4001/quote';

const db = openDb(DB_PATH);

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function parseJsonBody(raw: string): unknown {
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function logAccess(
  req: http.IncomingMessage,
  url: URL,
  status: number,
  started: number,
  extra: Record<string, unknown> = {},
): void {
  logInfo('http.request', {
    method: req.method,
    url: req.url,
    route: url.pathname,
    status,
    durationMs: performance.now() - started,
    authorization: req.headers.authorization,
    cookie: req.headers.cookie,
    ...extra,
  });
}

const server = http.createServer(async (req, res) => {
  const started = performance.now();
  const url = new URL(req.url || '/', 'http://localhost');
  const method = req.method || 'GET';
  try {
    if (method === 'GET' && url.pathname === '/healthz') {
      logAccess(req, url, 200, started);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/metrics') {
      logAccess(req, url, 404, started);
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'metrics not implemented' });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/orders') {
      const rows = listOrders(db);
      logAccess(req, url, 200, started);
      sendJson(res, 200, { orders: rows.map(toOrder) });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/orders') {
      const raw = await readBody(req);
      const body = parseJsonBody(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        logAccess(req, url, 400, started, { body: raw });
        sendJson(res, 400, { code: 'INVALID_BODY', message: 'Invalid JSON body' });
        return;
      }
      const record = body as Record<string, unknown>;
      const amountCents = record.amountCents;
      const currency = record.currency;
      if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents < 0 ||
          typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) {
        logAccess(req, url, 400, started, { body: raw });
        sendJson(res, 400, { code: 'INVALID_BODY', message: 'amountCents must be a non-negative integer and currency a 3-letter code' });
        return;
      }
      const row = insertOrder(db, amountCents, currency.toUpperCase());
      invalidateOrderCache();
      logAccess(req, url, 201, started, { body: raw });
      sendJson(res, 201, toOrder(row));
      return;
    }

    if (method === 'GET' && url.pathname === '/api/upstream') {
      const result = await fetchUpstream(UPSTREAM_URL);
      logAccess(req, url, 200, started);
      sendJson(res, 200, { ok: true, status: result.status });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/boom') {
      throw new Error('boom');
    }

    const orderMatch = /^\/api\/orders\/(\d+)$/.exec(url.pathname);
    if (method === 'GET' && orderMatch) {
      const id = Number(orderMatch[1]);
      const row = await getOrderCached(db, id);
      if (!row) {
        logAccess(req, url, 404, started);
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
        return;
      }
      logAccess(req, url, 200, started);
      sendJson(res, 200, toOrder(row));
      return;
    }

    logAccess(req, url, 404, started);
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch (err) {
    logError('request.error', {
      message: err instanceof Error ? err.message : String(err),
      route: url.pathname,
    });
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`listening on http://${HOST}:${PORT}`);
});

function shutdown(): void {
  server.close(() => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
