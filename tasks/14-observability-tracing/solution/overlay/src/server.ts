import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import process from 'node:process';
import { getOrderCached, invalidateOrderCache } from './cache.ts';
import { openDb } from './db.ts';
import {
  contextStorage,
  logError,
  logInfo,
  type RequestContext,
} from './logger.ts';
import { incCounter, observeHistogram, renderMetrics } from './metrics.ts';
import { insertOrder, listOrders, toOrder } from './orders.ts';
import { fetchUpstream } from './upstream.ts';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || './data/observability.sqlite';
const UPSTREAM_URL = process.env.UPSTREAM_URL || 'http://127.0.0.1:4001/quote';

const RAW_SAMPLE_RATE = Number(process.env.LOG_SAMPLE_RATE ?? '1');
const SAMPLE_RATE = Number.isFinite(RAW_SAMPLE_RATE)
  ? Math.min(1, Math.max(0, RAW_SAMPLE_RATE))
  : 1;

const db = openDb(DB_PATH);

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

function generateTraceId(): string {
  return randomBytes(16).toString('hex');
}

function generateSpanId(): string {
  return randomBytes(8).toString('hex');
}

function parseInboundTraceparent(header: string | string[] | undefined): RequestContext | null {
  if (typeof header !== 'string') return null;
  const match = TRACEPARENT_RE.exec(header.trim().toLowerCase());
  if (!match) return null;
  const traceId = match[1] as string;
  const parentSpanId = match[2] as string;
  const flags = match[3] as string;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null;
  return { traceId, spanId: generateSpanId(), parentSpanId, flags };
}

function startRequestContext(req: http.IncomingMessage): RequestContext {
  const inbound = parseInboundTraceparent(req.headers.traceparent);
  if (inbound) return inbound;
  return { traceId: generateTraceId(), spanId: generateSpanId() };
}

function shouldSampleAccess(traceId: string): boolean {
  if (SAMPLE_RATE <= 0) return false;
  if (SAMPLE_RATE >= 1) return true;
  const digest = createHash('sha256').update(traceId).digest();
  const bucket = digest.readUInt32BE(0) / 0x100000000;
  return bucket < SAMPLE_RATE;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  setStatus: (status: number) => void,
): void {
  setStatus(status);
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendText(
  res: http.ServerResponse,
  status: number,
  body: string,
  setStatus: (status: number) => void,
): void {
  setStatus(status);
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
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

function routeTemplate(pathname: string): string {
  if (pathname === '/healthz') return '/healthz';
  if (pathname === '/metrics') return '/metrics';
  if (pathname === '/api/orders') return '/api/orders';
  if (/^\/api\/orders\/\d+$/.test(pathname)) return '/api/orders/:id';
  if (pathname === '/api/upstream') return '/api/upstream';
  if (pathname === '/api/boom') return '/api/boom';
  return 'unmatched';
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: RequestContext,
): Promise<void> {
  const started = performance.now();
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', 'http://localhost');
  const route = routeTemplate(url.pathname);
  let status = 500;
  const setStatus = (value: number): void => {
    status = value;
  };

  res.setHeader('x-trace-id', ctx.traceId);

  try {
    if (method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true }, setStatus);
      return;
    }

    if (method === 'GET' && url.pathname === '/metrics') {
      const body = renderMetrics();
      sendText(res, 200, body, setStatus);
      return;
    }

    if (method === 'GET' && url.pathname === '/api/orders') {
      const rows = listOrders(db);
      sendJson(res, 200, { orders: rows.map(toOrder) }, setStatus);
      return;
    }

    if (method === 'POST' && url.pathname === '/api/orders') {
      const raw = await readBody(req);
      const body = parseJsonBody(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { code: 'INVALID_BODY', message: 'Invalid JSON body' }, setStatus);
        return;
      }
      const record = body as Record<string, unknown>;
      const amountCents = record.amountCents;
      const currency = record.currency;
      if (typeof amountCents !== 'number' || !Number.isInteger(amountCents) || amountCents < 0 ||
          typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) {
        sendJson(res, 400, {
          code: 'INVALID_BODY',
          message: 'amountCents must be a non-negative integer and currency a 3-letter code',
        }, setStatus);
        return;
      }
      const row = insertOrder(db, amountCents, currency.toUpperCase());
      invalidateOrderCache();
      sendJson(res, 201, toOrder(row), setStatus);
      return;
    }

    if (method === 'GET' && url.pathname === '/api/upstream') {
      const result = await fetchUpstream(UPSTREAM_URL);
      sendJson(res, 200, { ok: true, status: result.status }, setStatus);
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
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' }, setStatus);
        return;
      }
      sendJson(res, 200, toOrder(row), setStatus);
      return;
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' }, setStatus);
  } catch (err) {
    logError('request.error', {
      message: err instanceof Error ? err.message : String(err),
      route,
    });
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' }, setStatus);
    }
  } finally {
    const durationSeconds = (performance.now() - started) / 1000;
    const labels = { method, route, status: String(status) };
    incCounter('http_requests_total', labels);
    observeHistogram('http_request_duration_seconds', labels, durationSeconds);
    if (shouldSampleAccess(ctx.traceId)) {
      logInfo('http.request', {
        method,
        route,
        status,
        durationMs: durationSeconds * 1000,
      });
    }
  }
}

const server = http.createServer((req, res) => {
  const ctx = startRequestContext(req);
  contextStorage.run(ctx, () => {
    handleRequest(req, res, ctx).catch((err) => {
      logError('request.error', {
        message: err instanceof Error ? err.message : String(err),
        route: routeTemplate(new URL(req.url || '/', 'http://localhost').pathname),
      });
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(JSON.stringify({ code: 'INTERNAL_ERROR', message: 'Internal server error' }));
      }
    });
  });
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
