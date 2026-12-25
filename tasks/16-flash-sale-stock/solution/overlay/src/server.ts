import http from 'node:http';
import { openDb, migrate } from './db.ts';
import { createFlashSaleOrder, createOrder, payOrder } from './orders.ts';

const db = openDb();
migrate(db);

function parseTtlMs(): number {
  const raw = process.env.RESERVATION_TTL_MS;
  if (raw === undefined || raw === '') return 900000;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 900000;
}

const reservationTtlMs = parseTtlMs();

function readBody(req: http.IncomingMessage, limit = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { code, message });
}

function headerValue(req: http.IncomingMessage, name: string): string {
  const value = req.headers[name];
  if (Array.isArray(value)) return value[0] ?? '';
  return value === undefined ? '' : String(value);
}

function parseJsonBody(raw: string): { ok: true; value: unknown } | { ok: false } {
  if (raw.trim() === '') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');

  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  const flashMatch = url.pathname.match(/^\/api\/flash-sale\/(\d+)\/orders$/);
  if (req.method === 'POST' && flashMatch) {
    const userId = headerValue(req, 'x-user-id').trim();
    const idempotencyKey = headerValue(req, 'x-idempotency-key').trim();
    if (!userId || !idempotencyKey) {
      sendError(res, 400, 'VALIDATION_ERROR', 'X-User-Id and X-Idempotency-Key headers are required');
      return;
    }
    const raw = await readBody(req);
    const parsed = parseJsonBody(raw);
    if (!parsed.ok) {
      sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON');
      return;
    }
    const productId = Number(flashMatch[1]);
    const result = createFlashSaleOrder(db, {
      userId,
      productId,
      idempotencyKey,
      body: parsed.value,
      ttlMs: reservationTtlMs,
    });
    if (result.ok) {
      const headers: Record<string, string> = result.replayed ? { 'Idempotency-Replayed': 'true' } : {};
      sendJson(res, result.status, result.order, headers);
    } else {
      sendError(res, result.status, result.code, result.message);
    }
    return;
  }

  const payMatch = url.pathname.match(/^\/api\/orders\/(\d+)\/pay$/);
  if (req.method === 'POST' && payMatch) {
    const userId = headerValue(req, 'x-user-id').trim();
    if (!userId) {
      sendError(res, 400, 'VALIDATION_ERROR', 'X-User-Id header is required');
      return;
    }
    const result = payOrder(db, { userId, orderId: Number(payMatch[1]) });
    if (result.ok) {
      sendJson(res, result.status, result.order);
    } else {
      sendError(res, result.status, result.code, result.message);
    }
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/orders') {
    const raw = await readBody(req);
    const parsed = parseJsonBody(raw);
    if (!parsed.ok) {
      sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON');
      return;
    }
    const body = parsed.value as Record<string, unknown>;
    const userId = String(body.userId ?? '').trim();
    const productId = Number(body.productId);
    const quantity = Number(body.quantity ?? 1);
    if (!userId || !Number.isInteger(productId) || !Number.isInteger(quantity) || quantity < 1) {
      sendError(res, 400, 'VALIDATION_ERROR', 'Invalid order payload');
      return;
    }
    try {
      const order = createOrder(db, { userId, productId, quantity, ttlMs: reservationTtlMs });
      sendJson(res, 201, order);
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INTERNAL_ERROR';
      if (code === 'PRODUCT_NOT_FOUND') sendError(res, 404, code, 'Product not found');
      else if (code === 'OUT_OF_STOCK' || code === 'ALREADY_PURCHASED') sendError(res, 409, code, code);
      else throw err;
    }
    return;
  }

  sendError(res, 404, 'NOT_FOUND', 'Not found');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
    else if (!res.writableEnded) res.end();
  });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});
