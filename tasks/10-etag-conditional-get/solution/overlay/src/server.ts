import http from 'node:http';
import { createHash } from 'node:crypto';
import { openDb, migrate } from './db.ts';

const db = openDb();
migrate(db);

interface ProductRow {
  id: number;
  name: string;
  priceCents: number;
  visibility: string;
}

interface ProductRecord extends ProductRow {
  version: number;
}

function sendJson(req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  });
  if (req.method === 'HEAD') res.end();
  else res.end(payload);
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

function parseProductId(raw: string): number | null {
  if (!/^[1-9]\d*$/.test(raw)) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) ? id : null;
}

function selectProduct(id: number): ProductRow | undefined {
  return db.prepare('SELECT id, name, price_cents AS priceCents, visibility FROM products WHERE id = ?').get(id) as unknown as ProductRow | undefined;
}

function selectProductRecord(id: number): ProductRecord | undefined {
  return db.prepare('SELECT id, name, price_cents AS priceCents, visibility, version FROM products WHERE id = ?').get(id) as unknown as ProductRecord | undefined;
}

function strongEtag(payload: string): string {
  return `"${createHash('sha256').update(payload).digest('hex')}"`;
}

function stripWeak(tag: string): string {
  return tag.startsWith('W/') ? tag.slice(2) : tag;
}

// If-None-Match 使用弱比较：忽略 W/ 前缀；支持逗号分隔多值、* 与前后空白。
function ifNoneMatchMatches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const raw = Array.isArray(header) ? header.join(',') : header;
  const opaque = stripWeak(etag);
  for (const part of raw.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token === '*') return true;
    if (stripWeak(token) === opaque) return true;
  }
  return false;
}

function cacheControlFor(visibility: string): string {
  return visibility === 'public' ? 'public, max-age=60' : 'private, no-store';
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/healthz') {
    sendJson(req, res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/_boom') {
    sendJson(req, res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    return;
  }
  const match = /^\/api\/products\/([^/]+)$/.exec(url.pathname);
  if (match) {
    const id = parseProductId(match[1]);
    if (id === null) {
      sendJson(req, res, 400, { code: 'INVALID_ID', message: 'Product id must be a positive integer' });
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      const record = selectProductRecord(id);
      if (!record) {
        sendJson(req, res, 404, { code: 'NOT_FOUND', message: 'Product not found' });
        return;
      }
      const product: ProductRow = { id: record.id, name: record.name, priceCents: record.priceCents, visibility: record.visibility };
      const payload = JSON.stringify(product);
      // 版本号也纳入 ETag：即使 PUT 只更新了 version/updated_at（内容字段未变），资源已被写操作更新，ETag 仍须变化。
      const etag = strongEtag(`${payload}\n${record.version}`);
      const cacheControl = cacheControlFor(product.visibility);
      if (ifNoneMatchMatches(req.headers['if-none-match'], etag)) {
        res.writeHead(304, { etag, 'cache-control': cacheControl });
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(payload),
        etag,
        'cache-control': cacheControl,
      });
      if (req.method === 'HEAD') res.end();
      else res.end(payload);
      return;
    }
    if (req.method === 'PUT') {
      const raw = await readBody(req);
      let payload: unknown;
      try {
        payload = raw ? JSON.parse(raw) : {};
      } catch {
        sendJson(req, res, 400, { code: 'INVALID_JSON', message: 'Invalid JSON body' });
        return;
      }
      if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
        sendJson(req, res, 400, { code: 'VALIDATION_ERROR', message: 'Body must be a JSON object' });
        return;
      }
      const body = payload as Record<string, unknown>;
      const assignments: string[] = [];
      const params: Array<string | number> = [];
      if ('name' in body) {
        if (typeof body.name !== 'string' || body.name.trim().length === 0) {
          sendJson(req, res, 400, { code: 'VALIDATION_ERROR', message: 'name must be a non-empty string' });
          return;
        }
        assignments.push('name = ?');
        params.push(body.name);
      }
      if ('priceCents' in body) {
        if (typeof body.priceCents !== 'number' || !Number.isInteger(body.priceCents) || body.priceCents < 0) {
          sendJson(req, res, 400, { code: 'VALIDATION_ERROR', message: 'priceCents must be a non-negative integer' });
          return;
        }
        assignments.push('price_cents = ?');
        params.push(body.priceCents);
      }
      if ('visibility' in body) {
        if (body.visibility !== 'public' && body.visibility !== 'private') {
          sendJson(req, res, 400, { code: 'VALIDATION_ERROR', message: 'visibility must be public or private' });
          return;
        }
        assignments.push('visibility = ?');
        params.push(body.visibility);
      }
      if (assignments.length === 0) {
        sendJson(req, res, 400, { code: 'VALIDATION_ERROR', message: 'At least one of name, priceCents, visibility is required' });
        return;
      }
      if (!selectProduct(id)) {
        sendJson(req, res, 404, { code: 'NOT_FOUND', message: 'Product not found' });
        return;
      }
      assignments.push('version = version + 1', "updated_at = datetime('now')");
      db.prepare(`UPDATE products SET ${assignments.join(', ')} WHERE id = ?`).run(...params, id);
      const updated = selectProduct(id);
      sendJson(req, res, 200, updated);
      return;
    }
    sendJson(req, res, 405, { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' });
    return;
  }
  sendJson(req, res, 404, { code: 'NOT_FOUND', message: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    if (res.headersSent) {
      res.end();
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`request error: ${message}`);
    sendJson(req, res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
  });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});
