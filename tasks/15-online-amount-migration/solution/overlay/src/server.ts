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
  amount: number | null;
  amount_cents: number | null;
  created_at: string;
};

type LegacyOrderRow = {
  id: number;
  status: string;
  amount: number;
  created_at: string;
};

function hasAmountCentsColumn(): boolean {
  const columns = db.prepare("PRAGMA table_info('orders')").all() as unknown as { name: string }[];
  return columns.some((column) => column.name === 'amount_cents');
}

function toOrder(row: OrderRow): Record<string, unknown> {
  const cents = row.amount_cents;
  const amount = cents !== null && cents !== undefined ? cents / 100 : row.amount;
  const order: Record<string, unknown> = {
    id: row.id,
    status: row.status,
    amount,
    createdAt: row.created_at,
  };
  if (cents !== null && cents !== undefined) order.amountCents = cents;
  else if (row.amount !== null && row.amount !== undefined) order.amountCents = Math.round(row.amount * 100);
  return order;
}

function toLegacyOrder(row: LegacyOrderRow): Record<string, unknown> {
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

const ORDER_COLUMNS = 'id, status, amount, amount_cents, created_at';

const server = http.createServer(async (req, res) => {
  const method = req.method || 'GET';
  const url = new URL(req.url || '/', 'http://localhost');
  try {
    if (method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/orders') {
      if (hasAmountCentsColumn()) {
        const rows = db
          .prepare(`SELECT ${ORDER_COLUMNS} FROM orders ORDER BY id`)
          .all() as unknown as OrderRow[];
        sendJson(res, 200, { orders: rows.map(toOrder) });
      } else {
        const rows = db
          .prepare('SELECT id, status, amount, created_at FROM orders ORDER BY id')
          .all() as unknown as LegacyOrderRow[];
        sendJson(res, 200, { orders: rows.map(toLegacyOrder) });
      }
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
      if (hasAmountCentsColumn()) {
        const cents = Math.round(amount * 100);
        const result = db
          .prepare('INSERT INTO orders (status, amount, amount_cents, created_at) VALUES (?, ?, ?, ?)')
          .run('pending', amount, cents, createdAt);
        sendJson(res, 201, {
          id: Number(result.lastInsertRowid),
          status: 'pending',
          amount: cents / 100,
          amountCents: cents,
          createdAt,
        });
      } else {
        const result = db
          .prepare('INSERT INTO orders (status, amount, created_at) VALUES (?, ?, ?)')
          .run('pending', amount, createdAt);
        sendJson(res, 201, {
          id: Number(result.lastInsertRowid),
          status: 'pending',
          amount,
          createdAt,
        });
      }
      return;
    }

    const match = /^\/api\/orders\/(\d+)$/.exec(url.pathname);
    if (method === 'GET' && match) {
      const id = Number(match[1]);
      if (hasAmountCentsColumn()) {
        const row = db
          .prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = ?`)
          .get(id) as unknown as OrderRow | undefined;
        if (!row) {
          sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
          return;
        }
        sendJson(res, 200, toOrder(row));
      } else {
        const row = db
          .prepare('SELECT id, status, amount, created_at FROM orders WHERE id = ?')
          .get(id) as unknown as LegacyOrderRow | undefined;
        if (!row) {
          sendJson(res, 404, { code: 'NOT_FOUND', message: 'Order not found' });
          return;
        }
        sendJson(res, 200, toLegacyOrder(row));
      }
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
