import http from 'node:http';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { openDb, migrate } from './db.ts';

const db = openDb();
migrate(db);

const nowIso = () => new Date().toISOString();
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || 'dev-secret';
const TOLERANCE_SECONDS = 300;

class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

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

type WebhookEventRow = {
  event_id: string;
  event_type: string;
  order_id: number | null;
  payload: string;
  outcome: string;
  received_at: string;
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

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k])).join(',') + '}';
  }
  return JSON.stringify(value ?? null);
}

function withImmediateTransaction<T>(fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
    throw err;
  }
}

function parseBody<T>(raw: Buffer): T {
  const text = raw.toString('utf8');
  if (!text.trim()) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'Request body is not valid JSON');
  }
}

function verifySignature(raw: Buffer, header: string | string[] | undefined): void {
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided) throw new HttpError(400, 'INVALID_SIGNATURE', 'Missing X-Signature');
  const expected = createHmac('sha256', WEBHOOK_SECRET).update(raw).digest('hex');
  const given = provided.trim().toLowerCase();
  const expectedBuf = Buffer.from(expected, 'utf8');
  const givenBuf = Buffer.from(given, 'utf8');
  if (expectedBuf.length !== givenBuf.length || !timingSafeEqual(expectedBuf, givenBuf)) {
    throw new HttpError(400, 'INVALID_SIGNATURE', 'Invalid signature');
  }
}

function verifyTimestamp(header: string | string[] | undefined): void {
  const provided = Array.isArray(header) ? header[0] : header;
  if (!provided || !/^\d+$/.test(provided.trim())) {
    throw new HttpError(400, 'STALE_TIMESTAMP', 'Missing or invalid X-Timestamp');
  }
  const ts = Number(provided.trim());
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - ts) > TOLERANCE_SECONDS) {
    throw new HttpError(400, 'STALE_TIMESTAMP', 'Timestamp is outside the allowed window');
  }
}

function recordWebhookEvent(eventId: string, eventType: string, orderId: number | null, payload: string, outcome: string): void {
  db.prepare(
    'INSERT INTO webhook_events (event_id, event_type, order_id, payload, outcome, received_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(eventId, eventType, orderId, payload, outcome, nowIso());
}

function outboxForPayment(eventId: string, order: OrderRow, event: Record<string, unknown>): void {
  db.prepare(
    'INSERT INTO outbox (event_id, event_type, payload, created_at) VALUES (?, ?, ?, ?)'
  ).run(eventId, 'order.paid', JSON.stringify({
    orderId: order.id,
    fromStatus: 'pending',
    toStatus: 'paid',
    version: order.version,
    eventId,
    eventType: event.eventType,
    occurredAt: event.occurredAt,
  }), nowIso());
}

function transitionOrder(order: OrderRow, toStatus: string, reason: string, internalEventType: string): OrderRow {
  const fromStatus = order.status;
  const ts = nowIso();
  const info = db.prepare(
    'UPDATE orders SET status = ?, version = version + 1, updated_at = ? WHERE id = ? AND status = ?'
  ).run(toStatus, ts, order.id, fromStatus);
  if (Number(info.changes) !== 1) {
    throw new HttpError(409, 'INVALID_TRANSITION', `Order cannot move from ${fromStatus} to ${toStatus}`);
  }
  db.prepare(
    'INSERT INTO order_status_history (order_id, from_status, to_status, reason, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(order.id, fromStatus, toStatus, reason, ts);
  db.prepare(
    'INSERT INTO outbox (event_id, event_type, payload, created_at) VALUES (?, ?, ?, ?)'
  ).run(randomUUID(), internalEventType, JSON.stringify({
    orderId: order.id,
    fromStatus,
    toStatus,
    version: order.version + 1,
  }), ts);
  return getOrder(order.id) as OrderRow;
}

function handleFulfill(id: number): OrderRow {
  return withImmediateTransaction(() => {
    const order = getOrder(id);
    if (!order) throw new HttpError(404, 'NOT_FOUND', 'Order not found');
    if (order.status !== 'paid') {
      throw new HttpError(409, 'INVALID_TRANSITION', `Order cannot move from ${order.status} to fulfilled`);
    }
    return transitionOrder(order, 'fulfilled', 'fulfill', 'order.fulfilled');
  });
}

function handleCancel(id: number, reason: string): OrderRow {
  return withImmediateTransaction(() => {
    const order = getOrder(id);
    if (!order) throw new HttpError(404, 'NOT_FOUND', 'Order not found');
    if (order.status === 'cancelled') return order;
    if (order.status !== 'pending' && order.status !== 'paid') {
      throw new HttpError(409, 'INVALID_TRANSITION', `Order cannot move from ${order.status} to cancelled`);
    }
    return transitionOrder(order, 'cancelled', reason, 'order.cancelled');
  });
}

function handlePaymentWebhook(raw: Buffer, headers: http.IncomingHttpHeaders): { status: number; body: unknown } {
  verifySignature(raw, headers['x-signature']);
  verifyTimestamp(headers['x-timestamp']);
  const body = parseBody<Record<string, unknown>>(raw);
  const eventId = body.eventId;
  const eventType = body.eventType;
  const orderId = typeof body.orderId === 'string' ? Number(body.orderId) : body.orderId;
  const amountCents = body.amountCents;
  const currency = body.currency;
  if (typeof eventId !== 'string' || !eventId) throw new HttpError(400, 'VALIDATION_ERROR', 'eventId is required');
  if (eventType !== 'payment.succeeded') throw new HttpError(400, 'VALIDATION_ERROR', 'Unsupported eventType');
  if (typeof orderId !== 'number' || !Number.isInteger(orderId)) throw new HttpError(400, 'VALIDATION_ERROR', 'orderId must be an integer');
  if (typeof amountCents !== 'number' || !Number.isInteger(amountCents)) throw new HttpError(400, 'VALIDATION_ERROR', 'amountCents must be an integer');
  if (typeof currency !== 'string' || !currency) throw new HttpError(400, 'VALIDATION_ERROR', 'currency is required');
  const payload = canonicalJson(body);

  return withImmediateTransaction(() => {
    const existing = db.prepare('SELECT * FROM webhook_events WHERE event_id = ?').get(eventId) as WebhookEventRow | undefined;
    if (existing) {
      if (existing.payload !== payload) {
        throw new HttpError(409, 'EVENT_ID_REUSE', 'eventId was already used with a different payload');
      }
      if (existing.outcome === 'amount_mismatch') {
        throw new HttpError(409, 'AMOUNT_MISMATCH', 'Order amount or currency does not match');
      }
      if (existing.outcome === 'invalid_transition') {
        throw new HttpError(409, 'INVALID_TRANSITION', 'Order cannot accept this payment');
      }
      return { status: 200, body: { ok: true, duplicate: true } };
    }
    const order = getOrder(orderId);
    if (!order) throw new HttpError(404, 'NOT_FOUND', 'Order not found');
    if (order.amount_cents !== amountCents || order.currency !== currency) {
      recordWebhookEvent(eventId, eventType, orderId, payload, 'amount_mismatch');
      return { status: 409, body: { code: 'AMOUNT_MISMATCH', message: 'Order amount or currency does not match' } };
    }
    if (order.status === 'cancelled') {
      recordWebhookEvent(eventId, eventType, orderId, payload, 'invalid_transition');
      return { status: 409, body: { code: 'INVALID_TRANSITION', message: 'Cancelled order cannot accept payment' } };
    }
    if (order.status === 'paid' || order.status === 'fulfilled') {
      recordWebhookEvent(eventId, eventType, orderId, payload, 'processed');
      return { status: 200, body: { ok: true, order: toOrderJson(order) } };
    }
    const ts = nowIso();
    const info = db.prepare(
      'UPDATE orders SET status = ?, version = version + 1, updated_at = ? WHERE id = ? AND status = ?'
    ).run('paid', ts, order.id, 'pending');
    if (Number(info.changes) !== 1) {
      throw new HttpError(409, 'INVALID_TRANSITION', 'Order state changed concurrently');
    }
    const updated = getOrder(order.id) as OrderRow;
    db.prepare(
      'INSERT INTO order_status_history (order_id, from_status, to_status, reason, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(order.id, 'pending', 'paid', 'payment.succeeded', ts);
    outboxForPayment(eventId, updated, body);
    recordWebhookEvent(eventId, eventType, order.id, payload, 'processed');
    return { status: 200, body: { ok: true, order: toOrderJson(updated) } };
  });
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
      const raw = await readRawBody(req);
      const body = parseBody<Record<string, unknown>>(raw);
      const amountCents = body.amountCents;
      const currency = body.currency;
      if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents < 0 || typeof currency !== 'string' || !currency) {
        throw new HttpError(400, 'VALIDATION_ERROR', 'amountCents and currency are required');
      }
      const ts = nowIso();
      const info = db.prepare(
        'INSERT INTO orders (status, amount_cents, currency, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run('pending', amountCents, currency, 0, ts, ts);
      const row = getOrder(Number(info.lastInsertRowid)) as OrderRow;
      sendJson(res, 201, toOrderJson(row));
      return;
    }
    const fulfillMatch = req.method === 'POST' && url.pathname.match(/^\/api\/orders\/(\d+)\/fulfill$/);
    if (fulfillMatch) {
      sendJson(res, 200, toOrderJson(handleFulfill(Number(fulfillMatch[1]))));
      return;
    }
    const cancelMatch = req.method === 'POST' && url.pathname.match(/^\/api\/orders\/(\d+)\/cancel$/);
    if (cancelMatch) {
      const raw = await readRawBody(req);
      const body = parseBody<Record<string, unknown>>(raw);
      const reason = typeof body.reason === 'string' && body.reason ? body.reason : 'cancel';
      sendJson(res, 200, toOrderJson(handleCancel(Number(cancelMatch[1]), reason)));
      return;
    }
    const orderMatch = req.method === 'GET' && url.pathname.match(/^\/api\/orders\/(\d+)$/);
    if (orderMatch) {
      const row = getOrder(Number(orderMatch[1]));
      if (!row) throw new HttpError(404, 'NOT_FOUND', 'Order not found');
      sendJson(res, 200, toOrderJson(row));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/webhooks/payment') {
      const raw = await readRawBody(req);
      const result = handlePaymentWebhook(raw, req.headers);
      sendJson(res, result.status, result.body);
      return;
    }
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch (err) {
    if (err instanceof HttpError) {
      sendJson(res, err.status, { code: err.code, message: err.message });
      return;
    }
    sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
  }
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});