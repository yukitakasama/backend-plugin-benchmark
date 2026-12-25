import http from 'node:http';
import { openDb, migrate } from './db.ts';

const db = openDb();
migrate(db);

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

const SORT_SQL: Record<string, string> = {
  price_asc: 'price_cents ASC, id ASC',
  price_desc: 'price_cents DESC, id ASC',
  name_asc: 'name ASC, id ASC',
  name_desc: 'name DESC, id ASC',
};

interface SearchParams {
  q?: string;
  category?: string;
  minPrice?: number;
  maxPrice?: number;
  page: number;
  pageSize: number;
  sort: string;
}

interface ProductRow {
  id: number;
  name: string;
  category: string;
  priceCents: number;
}

function optionalParam(url: URL, key: string): string | undefined {
  const raw = url.searchParams.get(key);
  return raw === null || raw === '' ? undefined : raw;
}

function parseNonNegativeInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function parseBoundedInt(raw: string, min: number, max: number): number | null {
  const value = parseNonNegativeInt(raw);
  if (value === null || value < min || value > max) return null;
  return value;
}

function parseSearch(url: URL): SearchParams | null {
  const q = optionalParam(url, 'q');
  if (q !== undefined && q.length > 100) return null;
  const category = optionalParam(url, 'category');

  const rawMin = optionalParam(url, 'minPrice');
  const rawMax = optionalParam(url, 'maxPrice');
  let minPrice: number | undefined;
  if (rawMin !== undefined) {
    const parsed = parseNonNegativeInt(rawMin);
    if (parsed === null) return null;
    minPrice = parsed;
  }
  let maxPrice: number | undefined;
  if (rawMax !== undefined) {
    const parsed = parseNonNegativeInt(rawMax);
    if (parsed === null) return null;
    maxPrice = parsed;
  }
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) return null;

  const rawPage = optionalParam(url, 'page');
  const rawPageSize = optionalParam(url, 'pageSize');
  const page = rawPage === undefined ? 1 : parseBoundedInt(rawPage, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = rawPageSize === undefined ? 20 : parseBoundedInt(rawPageSize, 1, 100);
  if (page === null || pageSize === null) return null;

  const rawSort = optionalParam(url, 'sort');
  const sort = rawSort === undefined ? 'name_asc' : rawSort;
  if (!Object.hasOwn(SORT_SQL, sort)) return null;

  return {
    q,
    category,
    minPrice,
    maxPrice,
    page,
    pageSize,
    sort,
  };
}

function search(url: URL): { status: number; body: unknown } {
  const params = parseSearch(url);
  if (!params) {
    return { status: 400, body: { code: 'INVALID_QUERY', message: 'Invalid search parameters' } };
  }
  const conditions: string[] = [];
  const bind: Array<string | number> = [];
  if (params.q !== undefined) {
    const escaped = params.q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    conditions.push("name LIKE ? ESCAPE '\\'");
    bind.push(`%${escaped}%`);
  }
  if (params.category !== undefined) {
    conditions.push('category = ?');
    bind.push(params.category);
  }
  if (params.minPrice !== undefined) {
    conditions.push('price_cents >= ?');
    bind.push(params.minPrice);
  }
  if (params.maxPrice !== undefined) {
    conditions.push('price_cents <= ?');
    bind.push(params.maxPrice);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const orderBy = SORT_SQL[params.sort];
  const offset = Math.min(Number.MAX_SAFE_INTEGER, (params.page - 1) * params.pageSize);
  const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM products ${where}`).get(...bind) as { total: number };
  const rows = db.prepare(
    `SELECT id, name, category, price_cents AS priceCents FROM products ${where} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
  ).all(...bind, params.pageSize, offset) as unknown as ProductRow[];
  return {
    status: 200,
    body: { items: rows, total: totalRow.total, page: params.page, pageSize: params.pageSize },
  };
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
