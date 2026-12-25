import http from 'node:http';
import { openDb, migrate } from './db.ts';
import { createOrder } from './orders.ts';

const db = openDb();
migrate(db);

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/orders') {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
      const userId = String(body.userId ?? '').trim();
      const productId = Number(body.productId);
      const quantity = Number(body.quantity ?? 1);
      if (!userId || !Number.isInteger(productId) || !Number.isInteger(quantity) || quantity < 1) {
        sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'Invalid order payload' });
        return;
      }
      try {
        const order = createOrder(db, { userId, productId, quantity });
        sendJson(res, 201, order);
      } catch (err) {
        const code = err instanceof Error ? err.message : 'INTERNAL_ERROR';
        if (code === 'PRODUCT_NOT_FOUND') sendJson(res, 404, { code, message: 'Product not found' });
        else if (code === 'OUT_OF_STOCK' || code === 'ALREADY_PURCHASED') sendJson(res, 409, { code, message: code });
        else throw err;
      }
      return;
    }
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
  }
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});
