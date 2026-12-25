import http from 'node:http';
import process from 'node:process';
import type { DatabaseSync } from 'node:sqlite';
import { openDb } from './db.ts';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = process.env.DB_PATH || './data/orders.sqlite';

const db: DatabaseSync = openDb(DB_PATH);

type OrderRow = {
  id: number;
  status: string;
  amount: number;
  created_at: string;
};

function toOrder(row: OrderRow): Record<string, unknown> {
  return {
    id: row.id,
    status: row.status,
    amount: row.amount,
    createdAt: row.created_at,
  };
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', 'http://localhost');
  try {
    if (method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/orders') {
      const rows = db
        .prepare('SELECT id, status, amount, created_at FROM orders ORDER BY id')
        .all() as unknown as OrderRow[];
      sendJson(res, 200, { orders: rows.map(toOrder) });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/orders') {
      const raw = await readBody(req);
      let body: unknown;
      try {
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        sendJson(res, 400, { code: 'INVALID_BODY', message: 'Invalid JSON body' });
        return;
      }
      const amount = (body as Record<string, unknown> | null)?.amount;
      if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
        sendJson(res, 400, { code: 'INVALID_AMOUNT', message: 'amount must be a finite non-negative number' });
        return;
      }
      const createdAt = new Date().toISOString();
      const result = db
        .prepare('INSERT INTO orders (status, amount, created_at) VALUES (?, ?, ?)')
        .run('pending', amount, createdAt);
      const row: OrderRow = {
        id: Number(result.lastInsertRowid),
        status: 'pending',
        amount,
        created_at: createdAt,
      };
      sendJson(res, 201, toOrder(row));
      return;
    }

    const match = /^\/api\/orders\/(\d+)$/.exec(url.pathname);
    if (method === 'GET' && match) {
      const id = Number(match[1]);
      const row = db
        .prepare('SELECT id, status, amount, created_at FROM orders WHERE id = ?')
        .get(id) as unknown as OrderRow | undefined;
      if (!row) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
        return;
      }
      sendJson(res, 200, toOrder(row));
      return;
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch (err) {
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    }
  }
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
