import http from 'node:http';
import { openDb, migrate } from './db.ts';

const db = openDb();
migrate(db);

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

// 基线实现：直接拼接用户输入，且没有参数校验。
function search(url: URL): { status: number; body: unknown } {
  const q = url.searchParams.get('q') || '';
  const category = url.searchParams.get('category') || '';
  const minPrice = url.searchParams.get('minPrice');
  const maxPrice = url.searchParams.get('maxPrice');
  const page = Number(url.searchParams.get('page') || '1');
  const pageSize = Number(url.searchParams.get('pageSize') || '20');
  const sort = url.searchParams.get('sort') || 'name_asc';
  const conditions: string[] = [];
  if (q) conditions.push(`name LIKE '%${q}%' COLLATE NOCASE`);
  if (category) conditions.push(`category = '${category}'`);
  if (minPrice) conditions.push(`price_cents >= ${minPrice}`);
  if (maxPrice) conditions.push(`price_cents <= ${maxPrice}`);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderMap: Record<string, string> = {
    price_asc: 'price_cents ASC, id ASC',
    price_desc: 'price_cents DESC, id ASC',
    name_asc: 'name ASC, id ASC',
    name_desc: 'name DESC, id ASC',
  };
  const orderBy = orderMap[sort] || 'name ASC, id ASC';
  const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM products ${where}`).get() as { total: number };
  const items = db.prepare(
    `SELECT id, name, category, price_cents AS priceCents FROM products ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
  ).all(pageSize, (page - 1) * pageSize);
  return { status: 200, body: { items, total: totalRow.total, page, pageSize } };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/search') {
    const result = search(url);
    sendJson(res, result.status, result.body);
    return;
  }
  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    // 基线只做兜底 500，具体错误原因不返回给客户端。
    const message = error instanceof Error ? error.message : String(error);
    console.error(`search error: ${message}`);
    sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
  });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});
