import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { getRevenueAnalytics } from './analytics.ts';
import { authenticate } from './auth.ts';
import { migrate, openDb } from './db.ts';
import { HttpError } from './errors.ts';
import {
  createPendingOrder,
  getOrderRow,
  orderToJson,
  payOrder,
  refundOrder,
} from './orders.ts';
import { DAY_MS, parseIsoInstant, type GroupBy } from './time.ts';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? '127.0.0.1';
const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res: ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { error: { code, message } });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        done = true;
        reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'request body is too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (!done) reject(err);
    });
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const contentType = req.headers['content-type'] ?? '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'content-type must be application/json');
  }
  const raw = await readBody(req);
  if (raw.trim().length === 0) {
    throw new HttpError(400, 'INVALID_JSON', 'request body must be valid JSON');
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new HttpError(400, 'INVALID_JSON', 'request body must be valid JSON');
  }
}

function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseOrderId(raw: string): number {
  const orderId = Number(raw);
  if (!Number.isSafeInteger(orderId) || orderId <= 0) {
    throw new HttpError(404, 'ORDER_NOT_FOUND', 'order not found');
  }
  return orderId;
}

const db = openDb();
migrate(db);

const server = createServer((req, res) => {
  void handle(req, res).catch((err: unknown) => {
    if (err instanceof HttpError) {
      sendError(res, err.status, err.code, err.message);
      return;
    }
    console.error(err);
    if (!res.headersSent) {
      sendError(res, 500, 'INTERNAL_ERROR', 'internal server error');
    } else {
      res.destroy();
    }
  });
});

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (method === 'GET' && path === '/healthz') {
    sendJson(res, 200, { ok: true });
    return;
  }

  const tenantId = authenticate(db, req);
  if (tenantId === null) {
    sendError(res, 401, 'UNAUTHENTICATED', 'missing or unknown X-Tenant-Id');
    return;
  }

  if (method === 'POST' && path === '/api/orders') {
    const body = asObject(await readJson(req));
    const userId = body?.userId;
    const totalCents = body?.totalCents;
    if (
      typeof userId !== 'string' ||
      userId.trim().length === 0 ||
      userId.length > 128 ||
      typeof totalCents !== 'number' ||
      !Number.isSafeInteger(totalCents) ||
      totalCents < 0
    ) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'userId and integer totalCents >= 0 are required');
    }
    const user = db
      .prepare('SELECT id FROM users WHERE tenant_id = ? AND id = ?')
      .get(tenantId, userId.trim()) as { id: string } | undefined;
    if (!user) {
      throw new HttpError(404, 'USER_NOT_FOUND', 'user not found in this tenant');
    }
    const row = createPendingOrder(db, tenantId, user.id, totalCents);
    sendJson(res, 201, orderToJson(row));
    return;
  }

  const orderIdMatch = /^\/api\/orders\/([0-9]+)$/.exec(path);
  if (method === 'GET' && orderIdMatch) {
    const orderId = parseOrderId(orderIdMatch[1]);
    const row = getOrderRow(db, tenantId, orderId);
    if (!row) throw new HttpError(404, 'ORDER_NOT_FOUND', 'order not found');
    sendJson(res, 200, orderToJson(row));
    return;
  }

  const payMatch = /^\/api\/orders\/([0-9]+)\/pay$/.exec(path);
  if (method === 'POST' && payMatch) {
    const orderId = parseOrderId(payMatch[1]);
    req.resume();
    const row = payOrder(db, tenantId, orderId);
    sendJson(res, 200, orderToJson(row));
    return;
  }

  const refundMatch = /^\/api\/orders\/([0-9]+)\/refund$/.exec(path);
  if (method === 'POST' && refundMatch) {
    const orderId = parseOrderId(refundMatch[1]);
    const body = asObject(await readJson(req));
    const refundId = body?.refundId;
    const amountCents = body?.amountCents;
    if (
      typeof refundId !== 'string' ||
      refundId.trim().length === 0 ||
      refundId.length > 128 ||
      typeof amountCents !== 'number' ||
      !Number.isSafeInteger(amountCents) ||
      amountCents <= 0
    ) {
      throw new HttpError(400, 'VALIDATION_ERROR', 'refundId and positive integer amountCents are required');
    }
    const result = refundOrder(db, tenantId, orderId, refundId, amountCents);
    sendJson(res, 200, result);
    return;
  }

  if (method === 'GET' && path === '/api/analytics/revenue') {
    const fromRaw = url.searchParams.get('from');
    const toRaw = url.searchParams.get('to');
    if (fromRaw === null || toRaw === null) {
      throw new HttpError(400, 'INVALID_RANGE', 'from and to are required ISO-8601 instants');
    }
    const fromMs = parseIsoInstant(fromRaw);
    const toMs = parseIsoInstant(toRaw);
    if (fromMs === null || toMs === null || toMs <= fromMs) {
      throw new HttpError(400, 'INVALID_RANGE', 'from and to must be valid and to must be greater than from');
    }
    if (toMs - fromMs > 366 * DAY_MS) {
      throw new HttpError(400, 'RANGE_TOO_LONG', 'the interval must not exceed 366 days');
    }

    const groupByRaw = url.searchParams.get('groupBy');
    if (groupByRaw !== 'day' && groupByRaw !== 'week' && groupByRaw !== 'month') {
      throw new HttpError(400, 'INVALID_GROUP_BY', 'groupBy must be day, week or month');
    }
    const groupBy: GroupBy = groupByRaw;

    const topLimitRaw = url.searchParams.get('topUsersLimit');
    let topUsersLimit = 10;
    if (topLimitRaw !== null) {
      if (!/^[0-9]+$/.test(topLimitRaw)) {
        throw new HttpError(400, 'INVALID_TOP_USERS_LIMIT', 'topUsersLimit must be an integer from 1 to 100');
      }
      topUsersLimit = Number(topLimitRaw);
      if (topUsersLimit < 1 || topUsersLimit > 100) {
        throw new HttpError(400, 'INVALID_TOP_USERS_LIMIT', 'topUsersLimit must be an integer from 1 to 100');
      }
    }

    sendJson(res, 200, getRevenueAnalytics(db, tenantId, { fromMs, toMs, groupBy, topUsersLimit }));
    return;
  }

  sendError(res, 404, 'NOT_FOUND', 'route not found');
}

server.listen(PORT, HOST, () => {
  console.log(`task-19 solution listening on http://${HOST}:${PORT}`);
});
