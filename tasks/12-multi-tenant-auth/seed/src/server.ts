import http from 'node:http';
import { openDb, migrate } from './db.ts';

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

interface InvoiceRow {
  id: number;
  user_id: number;
  description: string;
  amount_cents: number;
  currency: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function mapInvoice(row: InvoiceRow) {
  return {
    id: Number(row.id),
    userId: Number(row.user_id),
    description: row.description,
    amountCents: Number(row.amount_cents),
    currency: row.currency,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function findInvoice(id: number): InvoiceRow | undefined {
  return db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as InvoiceRow | undefined;
}

function validateFields(body: Record<string, unknown>, partial: boolean): { value: Record<string, unknown>; details: { field: string; reason: string }[] } {
  const details: { field: string; reason: string }[] = [];
  const value: Record<string, unknown> = {};
  if (!partial || body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.trim().length === 0 || body.description.trim().length > 200) {
      details.push({ field: 'description', reason: 'must be 1-200 characters' });
    } else {
      value.description = body.description.trim();
    }
  }
  if (!partial || body.amountCents !== undefined) {
    if (!Number.isInteger(body.amountCents) || (body.amountCents as number) < 0) {
      details.push({ field: 'amountCents', reason: 'must be a non-negative integer' });
    } else {
      value.amountCents = body.amountCents;
    }
  }
  if (!partial || body.currency !== undefined) {
    const raw = body.currency === undefined ? 'USD' : body.currency;
    if (typeof raw !== 'string' || !/^[A-Za-z]{3}$/.test(raw)) {
      details.push({ field: 'currency', reason: 'must be a 3-letter code' });
    } else {
      value.currency = raw.toUpperCase();
    }
  }
  if (!partial || body.status !== undefined) {
    const raw = body.status === undefined ? 'open' : body.status;
    if (typeof raw !== 'string' || !['open', 'paid', 'void'].includes(raw)) {
      details.push({ field: 'status', reason: 'must be open, paid or void' });
    } else {
      value.status = raw;
    }
  }
  return { value, details };
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const method = req.method || 'GET';

  if (method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  if (url.pathname === '/api/invoices') {
    if (method === 'GET') {
      const rows = db.prepare('SELECT * FROM invoices ORDER BY id ASC').all() as unknown as InvoiceRow[];
      sendJson(res, 200, { items: rows.map(mapInvoice), total: rows.length });
      return;
    }
    if (method === 'POST') {
      const raw = await readBody(req);
      let body: Record<string, unknown>;
      try {
        const parsed = raw ? JSON.parse(raw) : {};
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        body = parsed as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { code: 'INVALID_JSON', message: 'Invalid JSON' });
        return;
      }
      if (!Number.isInteger(body.userId) || (body.userId as number) <= 0) {
        sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'Invalid invoice', details: [{ field: 'userId', reason: 'must be a positive integer' }] });
        return;
      }
      const validated = validateFields(body, false);
      if (validated.details.length > 0) {
        sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'Invalid invoice', details: validated.details });
        return;
      }
      const value = validated.value;
      const result = db.prepare(`
        INSERT INTO invoices (user_id, description, amount_cents, currency, status)
        VALUES (?, ?, ?, ?, ?)
      `).run(Number(body.userId), String(value.description), Number(value.amountCents), String(value.currency), String(value.status));
      const row = findInvoice(Number(result.lastInsertRowid));
      if (!row) {
        sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
        return;
      }
      sendJson(res, 201, mapInvoice(row), { Location: `/api/invoices/${row.id}` });
      return;
    }
  }

  const match = url.pathname.match(/^\/api\/invoices\/(\d+)$/);
  if (match) {
    const id = Number(match[1]);
    const row = findInvoice(id);
    if (!row) {
      sendJson(res, 404, { code: 'NOT_FOUND', message: 'Invoice not found' });
      return;
    }
    if (method === 'GET') {
      sendJson(res, 200, mapInvoice(row));
      return;
    }
    if (method === 'PATCH') {
      const raw = await readBody(req);
      let body: Record<string, unknown>;
      try {
        const parsed = raw ? JSON.parse(raw) : {};
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        body = parsed as Record<string, unknown>;
      } catch {
        sendJson(res, 400, { code: 'INVALID_JSON', message: 'Invalid JSON' });
        return;
      }
      const validated = validateFields(body, true);
      if (validated.details.length > 0) {
        sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'Invalid invoice', details: validated.details });
        return;
      }
      const value = validated.value;
      db.prepare(`
        UPDATE invoices
        SET description = ?, amount_cents = ?, currency = ?, status = ?, updated_at = datetime('now')
        WHERE id = ?
      `).run(
        value.description === undefined ? row.description : String(value.description),
        value.amountCents === undefined ? row.amount_cents : Number(value.amountCents),
        value.currency === undefined ? row.currency : String(value.currency),
        value.status === undefined ? row.status : String(value.status),
        id,
      );
      const updated = findInvoice(id);
      if (!updated) {
        sendJson(res, 404, { code: 'NOT_FOUND', message: 'Invoice not found' });
        return;
      }
      sendJson(res, 200, mapInvoice(updated));
      return;
    }
    if (method === 'DELETE') {
      db.prepare('DELETE FROM invoices WHERE id = ?').run(id);
      res.writeHead(204);
      res.end();
      return;
    }
  }

  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch(() => {
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    } else {
      res.end();
    }
  });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});