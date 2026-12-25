import crypto from 'node:crypto';
import http from 'node:http';
import { config } from './config.ts';
import { getCurrentContext, runWithContext, type RequestContext } from './context.ts';
import { initDb } from './db.ts';
import { AppError } from './errors.ts';
import { logError, logInfo } from './logger.ts';
import {
  createOrder,
  fulfillOrder,
  getOrder,
  payOrder,
  type OrderView,
} from './order-service.ts';

initDb();

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function fromCallback<T>(
  invoke: (cb: (err: Error | null, value?: T) => void) => void,
): Promise<T> {
  return new Promise((resolve, reject) => {
    invoke((err, value) => {
      if (err) reject(err);
      else resolve(value as T);
    });
  });
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function contextFromRequest(req: http.IncomingMessage): RequestContext {
  return {
    requestId: headerValue(req.headers['x-request-id']) || crypto.randomUUID(),
    tenantId: headerValue(req.headers['x-tenant-id']) || 'public',
    userId: headerValue(req.headers['x-user-id']) || 'anonymous',
  };
}

function mapError(err: unknown): { status: number; body: Record<string, unknown> } {
  if (err instanceof AppError) {
    const body: Record<string, unknown> = { code: err.code, message: err.message };
    if (err.details !== undefined) body.details = err.details;
    if (err.status >= 500) {
      // Baseline leaks internal message and stack for server errors.
      body.message = err.message;
      body.stack = (err as Error).stack;
    }
    return { status: err.status, body };
  }
  const error = err instanceof Error ? err : new Error(String(err));
  return {
    status: 500,
    body: { code: 'INTERNAL_ERROR', message: error.message, stack: error.stack },
  };
}

const server = http.createServer((req, res) => {
  const started = performance.now();
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', 'http://localhost');
  const context = contextFromRequest(req);
  res.setHeader('x-request-id', context.requestId);

  if (method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  const respond = (status: number, body: unknown): void => {
    logInfo('http.request', {
      method,
      route: url.pathname,
      status,
      durationMs: performance.now() - started,
    });
    sendJson(res, status, body);
  };

  const task = runWithContext(context, async () => {
    try {
      if (method === 'GET' && url.pathname === '/api/context') {
        await new Promise<void>((resolve) => setTimeout(resolve, 10));
        const current = getCurrentContext();
        logInfo('context.echo', { route: '/api/context' });
        respond(200, {
          requestId: current.requestId,
          tenantId: current.tenantId,
          userId: current.userId,
          route: '/api/context',
        });
        return;
      }

      if (method === 'GET' && url.pathname === '/api/_boom') {
        throw new Error('boom');
      }

      if (method === 'POST' && url.pathname === '/api/orders') {
        const raw = await readBody(req);
        let body: Record<string, unknown>;
        try {
          const parsed = raw.trim() ? JSON.parse(raw) : {};
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('body must be an object');
          }
          body = parsed as Record<string, unknown>;
        } catch {
          throw new AppError('Invalid JSON body', 'VALIDATION_ERROR', 400);
        }
        const order = await fromCallback<OrderView>((cb) =>
          createOrder(
            {
              customerEmail: body.customerEmail as string,
              amountCents: body.amountCents as number,
              currency: body.currency as string,
            },
            cb,
          ),
        );
        respond(201, order);
        return;
      }

      let match = url.pathname.match(/^\/api\/orders\/(\d+)$/);
      if (method === 'GET' && match) {
        const orderId = Number(match[1]);
        const order = await fromCallback<OrderView>((cb) => getOrder(orderId, cb));
        respond(200, order);
        return;
      }

      match = url.pathname.match(/^\/api\/orders\/(\d+)\/pay$/);
      if (method === 'POST' && match) {
        const orderId = Number(match[1]);
        const order = await fromCallback<OrderView>((cb) => payOrder(orderId, cb));
        respond(200, order);
        return;
      }

      match = url.pathname.match(/^\/api\/orders\/(\d+)\/fulfill$/);
      if (method === 'POST' && match) {
        const orderId = Number(match[1]);
        const order = await fromCallback<OrderView>((cb) => fulfillOrder(orderId, cb));
        respond(200, order);
        return;
      }

      respond(404, { code: 'NOT_FOUND', message: 'Not found' });
    } catch (err) {
      const mapped = mapError(err);
      respond(mapped.status, mapped.body);
      if (mapped.status >= 500) {
        logError('request.error', {
          route: url.pathname,
          code: mapped.body.code,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  });

  void Promise.resolve(task).catch((err: unknown) => {
    const mapped = mapError(err);
    respond(mapped.status, mapped.body);
  });
});

let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => process.exit(0));
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 500);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

server.listen(config.port, config.host, () => {
  console.log(`listening on http://${config.host}:${config.port}`);
});
