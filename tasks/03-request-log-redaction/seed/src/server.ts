import http from 'node:http';

const MAX_BODY_BYTES = 5 * 1024 * 1024;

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

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const startedAt = Date.now();
  const url = new URL(req.url || '/', 'http://localhost');
  const method = req.method || 'GET';
  let rawBody = '';
  let status = 500;
  let errorMessage: string | undefined;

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
    errorMessage = err instanceof Error ? err.message : String(err);
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    } else {
      res.destroy();
    }
  } finally {
    console.log(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        method,
        path: url.pathname,
        url: url.pathname + url.search,
        status,
        durationMs: Date.now() - startedAt,
        headers: req.headers,
        body: rawBody,
        ...(errorMessage ? { error: errorMessage } : {}),
      }),
    );
  }
}

const server = http.createServer((req, res) => {
  void handle(req, res);
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level: 'info', message: 'listening', host, port }));
});