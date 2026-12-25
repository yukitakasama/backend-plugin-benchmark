import http from 'node:http';
import { openDb, migrate } from './db.ts';

interface OrderRow {
  id: number;
  status: string;
  version: number;
  total_cents: number;
  created_at: string;
  updated_at: string;
}

const db = openDb();
migrate(db);

function nowIso(): string {
  return new Date().toISOString();
}

function orderJson(row: OrderRow) {
  return {
    id: row.id,
    status: row.status,
    version: row.version,
    totalCents: row.total_cents,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function getOrder(id: number): OrderRow | undefined {
  return db.prepare('SELECT id, status, version, total_cents, created_at, updated_at FROM orders WHERE id = ?').get(id) as OrderRow | undefined;
}

const orderIdPattern = /^\/api\/orders\/(\d+)$/;
const payPattern = /^\/api\/orders\/(\d+)\/pay$/;

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/orders') {
    let body: Record<string, unknown>;
    try {
      const raw = await readBody(req);
      body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    } catch {
      sendJson(res, 400, { code: 'INVALID_JSON', message: 'Invalid JSON body' });
      return;
    }
    const totalCents = body.totalCents;
    if (typeof totalCents !== 'number' || !Number.isInteger(totalCents) || totalCents <= 0) {
      sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'totalCents must be a positive integer' });
      return;
    }
    const now = nowIso();
    const result = db.prepare("INSERT INTO orders (status, version, total_cents, created_at, updated_at) VALUES ('pending', 0, ?, ?, ?)").run(totalCents, now, now);
    const id = Number(result.lastInsertRowid);
    const row = getOrder(id);
    if (!row) throw new Error('inserted order not found');
    sendJson(res, 201, orderJson(row));
    return;
  }
  const orderMatch = orderIdPattern.exec(url.pathname);
  if (req.method === 'GET' && orderMatch) {
    const row = getOrder(Number(orderMatch[1]));
    if (!row) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
      return;
    }
    sendJson(res, 200, orderJson(row));
    return;
  }
  const payMatch = payPattern.exec(url.pathname);
  if (req.method === 'POST' && payMatch) {
    const id = Number(payMatch[1]);
    const row = getOrder(id);
    if (!row) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
      return;
    }
    db.prepare("UPDATE orders SET status = 'paid', version = 1, updated_at = ? WHERE id = ?").run(nowIso(), id);
    const updated = getOrder(id);
    sendJson(res, 200, orderJson(updated as OrderRow));
    return;
  }
  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err instanceof Error ? err.stack || err.message : String(err));
    if (!res.headersSent) sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    else res.end();
  });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});
