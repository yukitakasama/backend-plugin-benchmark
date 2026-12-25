import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { redact } from './redact.ts';
import { writeLog } from './logger.ts';

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new Error('BODY_TOO_LARGE');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isJsonContentType(req: http.IncomingMessage): boolean {
  const raw = req.headers['content-type'];
  if (typeof raw !== 'string') return false;
  const normalized = raw.toLowerCase().split(';')[0].trim();
  return normalized === 'application/json' || normalized.endsWith('+json');
}

function resolveRequestId(req: http.IncomingMessage): string {
  const raw = req.headers['x-request-id'];
  const candidate = Array.isArray(raw) ? raw[0] : raw;
  if (typeof candidate === 'string' && REQUEST_ID_PATTERN.test(candidate)) return candidate;
  return randomUUID();
}

function queryToObject(url: URL): Record<string, string | string[]> | null {
  const out: Record<string, string | string[]> = {};
  let found = false;
  for (const [key, value] of url.searchParams) {
    found = true;
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (Array.isArray(existing)) existing.push(value);
    else out[key] = [existing, value];
  }
  return found ? out : null;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const startedAt = performance.now();
  const url = new URL(req.url || '/', 'http://localhost');
  const method = req.method || 'GET';
  const requestId = resolveRequestId(req);
  res.setHeader('X-Request-Id', requestId);

  let rawBody = '';
  let status = 500;
  let errorName: string | undefined;
  let logged = false;

  const logOnce = (): void => {
    if (logged) return;
    logged = true;
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
    const query = queryToObject(url);
    let body: unknown = undefined;
    if (rawBody.length > 0 && isJsonContentType(req)) {
      try {
        body = redact(JSON.parse(rawBody));
      } catch {
        body = undefined;
      }
    }
    const entry: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level: res.statusCode >= 500 ? 'error' : 'info',
      requestId,
      method,
      path: url.pathname,
      status: res.statusCode,
      durationMs,
    };
    if (query) entry.query = redact(query);
    if (body !== undefined) entry.body = body;
    if (errorName) entry.error = { name: errorName };
    writeLog(entry);
  };
  res.on('finish', logOnce);

  try {
    rawBody = await readBody(req);

    if (method === 'GET' && url.pathname === '/healthz') {
      status = 200;
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/search') {
      status = 200;
      sendJson(res, 200, { ok: true, q: url.searchParams.get('q') ?? '' });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/echo') {
      let parsed: unknown;
      try {
        parsed = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        status = 400;
        sendJson(res, 400, { code: 'INVALID_JSON', message: 'Request body must be valid JSON' });
        return;
      }
      status = 200;
      sendJson(res, 200, parsed);
      return;
    }

    if (method === 'GET') {
      const match = /^\/api\/delay\/(\d+)\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
      if (match) {
        const ms = Math.min(5000, Number(match[1]));
        await sleep(Number.isFinite(ms) ? ms : 0);
        status = 200;
        sendJson(res, 200, { label: match[2] });
        return;
      }
    }

    if (method === 'POST' && url.pathname === '/api/_boom') {
      throw new Error('boom');
    }

    status = 404;
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch (err) {
    status = 500;
    errorName = err instanceof Error ? err.name : 'Error';
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    } else {
      res.destroy();
    }
  } finally {
    status = res.statusCode;
    logOnce();
  }
}

const server = http.createServer((req, res) => {
  void handle(req, res);
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  writeLog({ timestamp: new Date().toISOString(), level: 'info', message: 'listening', host, port });
});
