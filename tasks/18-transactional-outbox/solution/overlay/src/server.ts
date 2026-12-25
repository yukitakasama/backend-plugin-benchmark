import crypto from 'node:crypto';
import http from 'node:http';
import { openDb, migrate } from './db.ts';

interface OrderRow {
  id: number;
  status: string;
  version: number;
  total_cents: number;
  created_at: string;
  updated_at: string;
}

type TransitionResult =
  | { kind: 'ok'; order: OrderRow }
  | { kind: 'not-found' }
  | { kind: 'invalid-state'; order: OrderRow };

const db = openDb();
migrate(db);

function nowIso(): string {
  return new Date().toISOString();
}

function orderJson(row: OrderRow) {
  return {
    id: row.id,
    status: row.status,
    version: row.version,
    totalCents: row.total_cents,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function getOrder(id: number): OrderRow | undefined {
  return db.prepare('SELECT id, status, version, total_cents, created_at, updated_at FROM orders WHERE id = ?').get(id) as unknown as OrderRow | undefined;
}

function withTransaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    throw err;
  }
}

function insertOutbox(eventType: string, orderId: number, version: number, status: string, occurredAt: string): string {
  const eventId = crypto.randomUUID();
  const payloadJson = JSON.stringify({ orderId, status, version });
  db.prepare(`
    INSERT INTO outbox (event_id, event_type, order_id, version, payload_json, occurred_at, status, attempts, available_at, last_error, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)
  `).run(eventId, eventType, orderId, version, payloadJson, occurredAt, occurredAt, occurredAt, occurredAt);
  return eventId;
}

function transitionPay(id: number): TransitionResult {
  return withTransaction(() => {
    const row = getOrder(id);
    if (!row) return { kind: 'not-found' };
    if (row.status === 'paid' || row.status === 'fulfilled') return { kind: 'ok', order: row };
    const now = nowIso();
    db.prepare("UPDATE orders SET status = 'paid', version = 1, updated_at = ? WHERE id = ?").run(now, id);
    insertOutbox('order.paid', id, 1, 'paid', now);
    return { kind: 'ok', order: getOrder(id) as OrderRow };
  });
}

function transitionFulfill(id: number): TransitionResult {
  return withTransaction(() => {
    const row = getOrder(id);
    if (!row) return { kind: 'not-found' };
    if (row.status === 'fulfilled') return { kind: 'ok', order: row };
    if (row.status !== 'paid') return { kind: 'invalid-state', order: row };
    const now = nowIso();
    db.prepare("UPDATE orders SET status = 'fulfilled', version = 2, updated_at = ? WHERE id = ?").run(now, id);
    insertOutbox('order.fulfilled', id, 2, 'fulfilled', now);
    return { kind: 'ok', order: getOrder(id) as OrderRow };
  });
}

const orderIdPattern = /^\/api\/orders\/(\d+)$/;
const payPattern = /^\/api\/orders\/(\d+)\/pay$/;
const fulfillPattern = /^\/api\/orders\/(\d+)\/fulfill$/;

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/orders') {
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req);
      body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    } catch {
      sendJson(res, 400, { code: 'INVALID_JSON', message: 'Invalid JSON body' });
      return;
    }
    const totalCents = body.totalCents;
    if (typeof totalCents !== 'number' || !Number.isInteger(totalCents) || totalCents <= 0) {
      sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'totalCents must be a positive integer' });
      return;
    }
    const now = nowIso();
    const result = db.prepare("INSERT INTO orders (status, version, total_cents, created_at, updated_at) VALUES ('pending', 0, ?, ?, ?)").run(totalCents, now, now);
    const id = Number(result.lastInsertRowid);
    const row = getOrder(id);
    if (!row) throw new Error('inserted order not found');
    sendJson(res, 201, orderJson(row));
    return;
  }
  const orderMatch = orderIdPattern.exec(url.pathname);
  if (req.method === 'GET' && orderMatch) {
    const row = getOrder(Number(orderMatch[1]));
    if (!row) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
      return;
    }
    sendJson(res, 200, orderJson(row));
    return;
  }
  const payMatch = payPattern.exec(url.pathname);
  if (req.method === 'POST' && payMatch) {
    const outcome = transitionPay(Number(payMatch[1]));
    if (outcome.kind === 'not-found') {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
      return;
    }
    sendJson(res, 200, orderJson(outcome.order));
    return;
  }
  const fulfillMatch = fulfillPattern.exec(url.pathname);
  if (req.method === 'POST' && fulfillMatch) {
    const outcome = transitionFulfill(Number(fulfillMatch[1]));
    if (outcome.kind === 'not-found') {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
      return;
    }
    if (outcome.kind === 'invalid-state') {
      sendJson(res, 409, { code: 'INVALID_STATE', message: 'Order must be paid before fulfillment' });
      return;
    }
    sendJson(res, 200, orderJson(outcome.order));
    return;
  }
  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
  });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});
