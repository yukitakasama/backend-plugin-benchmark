import http from 'node:http';
import { openDb, migrate } from './db.ts';

const db = openDb();
migrate(db);

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

function parsePagination(url: URL): { page: number; pageSize: number } | null {
  const rawPage = url.searchParams.get('page');
  const rawPageSize = url.searchParams.get('pageSize');
  let page = 1;
  let pageSize = 20;
  if (rawPage !== null && rawPage !== '') {
    if (!/^\d+$/.test(rawPage)) return null;
    page = Number(rawPage);
    if (page < 1) return null;
  }
  if (rawPageSize !== null && rawPageSize !== '') {
    if (!/^\d+$/.test(rawPageSize)) return null;
    pageSize = Number(rawPageSize);
    if (pageSize < 1 || pageSize > 100) return null;
  }
  return { page, pageSize };
}

function isValidIsoUtc(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) && !Number.isNaN(Date.parse(value));
}

interface OrderListRow {
  id: number;
  customerId: number | null;
  customerName: string | null;
  status: string;
  totalCents: number;
  createdAt: string;
  itemCount: number;
}

function listOrders(url: URL): { status: number; body: unknown } {
  const pagination = parsePagination(url);
  if (!pagination) {
    return { status: 400, body: { code: 'INVALID_PAGINATION', message: 'page must be >= 1 and pageSize must be 1-100' } };
  }
  const rawFrom = url.searchParams.get('from');
  const rawTo = url.searchParams.get('to');
  const from = rawFrom === null || rawFrom === '' ? undefined : rawFrom;
  const to = rawTo === null || rawTo === '' ? undefined : rawTo;
  if ((from !== undefined && !isValidIsoUtc(from)) || (to !== undefined && !isValidIsoUtc(to))) {
    return { status: 400, body: { code: 'INVALID_FILTER', message: 'from and to must be ISO8601 UTC timestamps' } };
  }
  const status = url.searchParams.get('status') || undefined;

  const conditions: string[] = [];
  const params: Array<string | number> = [];
  if (status) {
    conditions.push('orders.status = ?');
    params.push(status);
  }
  if (from) {
    conditions.push('orders.created_at >= ?');
    params.push(from);
  }
  if (to) {
    conditions.push('orders.created_at < ?');
    params.push(to);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const offset = Math.min(Number.MAX_SAFE_INTEGER, (pagination.page - 1) * pagination.pageSize);
  const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM orders ${where}`).get(...params) as { total: number };
  const rows = db.prepare(
    `SELECT orders.id,
            orders.customer_id AS customerId,
            customers.name AS customerName,
            orders.status,
            orders.total_cents AS totalCents,
            orders.created_at AS createdAt,
            (SELECT COUNT(*) FROM order_items WHERE order_items.order_id = orders.id) AS itemCount
     FROM orders
     LEFT JOIN customers ON customers.id = orders.customer_id
     ${where}
     ORDER BY orders.created_at DESC, orders.id DESC
     LIMIT ? OFFSET ?`,
  ).all(...params, pagination.pageSize, offset) as unknown as OrderListRow[];

  const items = rows.map((row) => ({
    id: row.id,
    customerId: row.customerId,
    customerName: row.customerName,
    status: row.status,
    totalCents: row.totalCents,
    createdAt: row.createdAt,
    itemCount: row.itemCount,
  }));

  return {
    status: 200,
    body: { items, total: totalRow.total, page: pagination.page, pageSize: pagination.pageSize },
  };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/orders') {
    const result = listOrders(url);
    sendJson(res, result.status, result.body);
    return;
  }
  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(() => {
    if (res.headersSent) {
      res.end();
    } else {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    }
  });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});