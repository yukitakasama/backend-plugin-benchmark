import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { openDb, migrate } from './db.ts';

const db = openDb();
migrate(db);

const nowIso = () => new Date().toISOString();

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

type OrderRow = {
  id: number;
  status: string;
  amount_cents: number;
  currency: string;
  version: number;
  created_at: string;
  updated_at: string;
};

function toOrderJson(row: OrderRow) {
  return {
    id: row.id,
    status: row.status,
    amountCents: row.amount_cents,
    currency: row.currency,
    version: row.version,
    createdAt: row.created_at,
  };
}

function getOrder(id: number): OrderRow | undefined {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow | undefined;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/orders') {
      const rows = db.prepare('SELECT * FROM orders ORDER BY id').all() as OrderRow[];
      sendJson(res, 200, { orders: rows.map(toOrderJson) });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/orders') {
      const raw = (await readRawBody(req)).toString('utf8');
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const amountCents = body.amountCents;
      const currency = body.currency;
      if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents < 0 || typeof currency !== 'string' || !currency) {
        sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'amountCents and currency are required' });
        return;
      }
      const ts = nowIso();
      const info = db.prepare(
        'INSERT INTO orders (status, amount_cents, currency, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('pending', amountCents, currency, 0, ts, ts);
      const row = getOrder(Number(info.lastInsertRowid));
      sendJson(res, 201, toOrderJson(row as OrderRow));
      return;
    }
    const fulfillMatch = req.method === 'POST' && url.pathname.match(/^\/api\/orders\/(\d+)\/fulfill$/);
    if (fulfillMatch) {
      const id = Number(fulfillMatch[1]);
      const existing = getOrder(id);
      if (!existing) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
        return;
      }
      db.prepare('UPDATE orders SET status = ?, version = version + 1, updated_at = ? WHERE id = ?').run('fulfilled', nowIso(), id);
      sendJson(res, 200, toOrderJson(getOrder(id) as OrderRow));
      return;
    }
    const cancelMatch = req.method === 'POST' && url.pathname.match(/^\/api\/orders\/(\d+)\/cancel$/);
    if (cancelMatch) {
      const id = Number(cancelMatch[1]);
      const existing = getOrder(id);
      if (!existing) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
        return;
      }
      db.prepare('UPDATE orders SET status = ?, version = version + 1, updated_at = ? WHERE id = ?').run('cancelled', nowIso(), id);
      sendJson(res, 200, toOrderJson(getOrder(id) as OrderRow));
      return;
    }
    const orderMatch = req.method === 'GET' && url.pathname.match(/^\/api\/orders\/(\d+)$/);
    if (orderMatch) {
      const row = getOrder(Number(orderMatch[1]));
      if (!row) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
        return;
      }
      sendJson(res, 200, toOrderJson(row));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/webhooks/payment') {
      const raw = (await readRawBody(req)).toString('utf8');
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const orderId = Number(body.orderId);
      const existing = getOrder(orderId);
      if (!existing) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
        return;
      }
      const eventId = String(body.eventId ?? randomUUID());
      db.prepare(
        'INSERT INTO webhook_events (event_id, event_type, order_id, payload, outcome, received_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(eventId, String(body.eventType ?? ''), orderId, raw, 'processed', nowIso());
      db.prepare('UPDATE orders SET status = ?, version = version + 1, updated_at = ? WHERE id = ?').run('paid', nowIso(), orderId);
      sendJson(res, 200, { ok: true, order: toOrderJson(getOrder(orderId) as OrderRow) });
      return;
    }
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
  }
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});