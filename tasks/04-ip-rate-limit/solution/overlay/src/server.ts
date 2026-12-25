import http from 'node:http';
import net from 'node:net';
import { loadConfig } from './config.ts';
import { FixedWindowRateLimiter } from './rateLimit.ts';

const MAX_BODY_BYTES = 5 * 1024 * 1024;

const config = loadConfig();
const limiter = new FixedWindowRateLimiter({
  max: config.max,
  windowMs: config.windowMs,
  cleanupMs: config.cleanupMs,
});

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

function isLimitedPath(pathname: string): boolean {
  if (pathname === '/healthz' || pathname === '/api/_rate-limit/state') return false;
  return pathname === '/api' || pathname.startsWith('/api/');
}

function resolveClientIp(req: http.IncomingMessage): string {
  const socketIp = req.socket.remoteAddress || 'unknown';
  if (!config.trustProxy) return socketIp;
  const raw = req.headers['x-forwarded-for'];
  const header = Array.isArray(raw) ? raw.join(',') : raw;
  if (typeof header === 'string') {
    for (const part of header.split(',')) {
      const candidate = part.trim();
      if (candidate && net.isIP(candidate) !== 0) return candidate;
    }
  }
  return socketIp;
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const method = req.method || 'GET';

  try {
    if (isLimitedPath(url.pathname)) {
      const result = limiter.check(resolveClientIp(req));
      res.setHeader('X-RateLimit-Limit', String(result.limit));
      res.setHeader('X-RateLimit-Remaining', String(result.remaining));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(result.resetAt / 1000)));
      if (!result.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000))));
        sendJson(res, 429, { code: 'RATE_LIMITED', message: 'Too many requests, try again later' });
        return;
      }
    }

    if (method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/ping') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/echo') {
      const raw = await readBody(req);
      let parsed: unknown;
      try {
        parsed = raw ? JSON.parse(raw) : {};
      } catch {
        sendJson(res, 400, { code: 'INVALID_JSON', message: 'Request body must be valid JSON' });
        return;
      }
      sendJson(res, 200, parsed);
      return;
    }

    if (method === 'GET' && url.pathname === '/api/_rate-limit/state') {
      sendJson(res, 200, {
        trackedIps: limiter.size(),
        max: config.max,
        windowMs: config.windowMs,
        trustProxy: config.trustProxy,
      });
      return;
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch {
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    } else {
      res.destroy();
    }
  }
}

const server = http.createServer((req, res) => {
  void handle(req, res);
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port} (max=${config.max}, windowMs=${config.windowMs}, trustProxy=${config.trustProxy})`);
});