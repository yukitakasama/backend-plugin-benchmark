import http from 'node:http';

const MAX_BODY_BYTES = 5 * 1024 * 1024;

function envPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

const max = envPositiveInt('RATE_LIMIT_MAX', 60);
const windowMs = envPositiveInt('RATE_LIMIT_WINDOW_MS', 60000);
const cleanupMs = envPositiveInt('RATE_LIMIT_CLEANUP_MS', 60000);
const trustProxy = process.env.TRUST_PROXY === '1';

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

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const method = req.method || 'GET';

  try {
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
      sendJson(res, 200, { trackedIps: 0, max, windowMs, trustProxy });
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
  console.log(`listening on http://${host}:${port} (max=${max}, windowMs=${windowMs}, cleanupMs=${cleanupMs}, trustProxy=${trustProxy})`);
});