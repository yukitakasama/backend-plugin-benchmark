import http from 'node:http';
import { openDb, migrate } from './db.ts';
import { decodeCursor, encodeCursor, type EventCursor } from './cursor.ts';

const MAX_BODY_BYTES = 5 * 1024 * 1024;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const db = openDb();
migrate(db);

interface EventRow {
  id: number;
  type: string;
  payload: string;
  created_at: string;
}

interface EventItem {
  id: number;
  type: string;
  payload: unknown;
  created_at: string;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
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

function normalizeEventInput(input: unknown): { type: string; payloadJson: string; createdAt: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_EVENT');
  const obj = input as Record<string, unknown>;
  const type = obj.type;
  if (typeof type !== 'string' || type.trim() === '') throw new Error('INVALID_EVENT');
  const payloadValue = obj.payload === undefined ? null : obj.payload;
  let payloadJson: string | undefined;
  try {
    payloadJson = JSON.stringify(payloadValue);
  } catch {
    throw new Error('INVALID_EVENT');
  }
  if (payloadJson === undefined) payloadJson = 'null';
  let createdAt: string;
  if (obj.createdAt === undefined) {
    createdAt = new Date().toISOString();
  } else if (typeof obj.createdAt === 'string' && !Number.isNaN(Date.parse(obj.createdAt))) {
    createdAt = new Date(obj.createdAt).toISOString();
  } else {
    throw new Error('INVALID_EVENT');
  }
  return { type, payloadJson, createdAt };
}

function toEvent(row: EventRow): EventItem {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = null;
  }
  return { id: Number(row.id), type: String(row.type), payload, created_at: String(row.created_at) };
}

function insertOne(input: unknown): EventItem {
  const normalized = normalizeEventInput(input);
  const result = db
    .prepare('INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)')
    .run(normalized.type, normalized.payloadJson, normalized.createdAt);
  const id = Number(result.lastInsertRowid);
  const row = db.prepare('SELECT id, type, payload, created_at FROM events WHERE id = ?').get(id) as unknown as EventRow;
  return toEvent(row);
}

function insertMany(events: unknown[]): number {
  const stmt = db.prepare('INSERT INTO events (type, payload, created_at) VALUES (?, ?, ?)');
  const normalized = events.map((event) => normalizeEventInput(event));
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const event of normalized) {
      stmt.run(event.type, event.payloadJson, event.createdAt);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore rollback failure */
    }
    throw err;
  }
  return normalized.length;
}

function parseLimit(url: URL): number | null {
  if (!url.searchParams.has('limit')) return DEFAULT_LIMIT;
  const raw = url.searchParams.get('limit');
  if (raw === null || !/^[0-9]+$/.test(raw)) return null;
  const limit = Number(raw);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) return null;
  return limit;
}

function parseCursor(url: URL): EventCursor | null | 'invalid' {
  if (!url.searchParams.has('cursor')) return null;
  const raw = url.searchParams.get('cursor');
  if (raw === null) return 'invalid';
  return decodeCursor(raw) ?? 'invalid';
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const method = req.method || 'GET';

  try {
    if (method === 'GET' && url.pathname === '/healthz') {
      sendJson(res, 200, { status: 'ok' });
      return;
    }

    if (method === 'GET' && url.pathname === '/api/events') {
      const limit = parseLimit(url);
      if (limit === null) {
        sendJson(res, 400, { code: 'INVALID_LIMIT', message: 'limit must be an integer between 1 and 100' });
        return;
      }
      const cursor = parseCursor(url);
      if (cursor === 'invalid') {
        sendJson(res, 400, { code: 'INVALID_CURSOR', message: 'Invalid cursor' });
        return;
      }
      const rows: EventRow[] = cursor
        ? (db
            .prepare(
              'SELECT id, type, payload, created_at FROM events WHERE (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?',
            )
            .all(cursor.createdAt, cursor.createdAt, cursor.id, limit + 1) as unknown as EventRow[])
        : (db
            .prepare('SELECT id, type, payload, created_at FROM events ORDER BY created_at DESC, id DESC LIMIT ?')
            .all(limit + 1) as unknown as EventRow[]);
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(toEvent);
      const lastRow = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && lastRow
        ? encodeCursor({ createdAt: String(lastRow.created_at), id: Number(lastRow.id) })
        : null;
      sendJson(res, 200, { items, nextCursor });
      return;
    }

    if (method === 'POST' && url.pathname === '/api/events') {
      const raw = await readBody(req);
      let input: unknown;
      try {
        input = raw ? JSON.parse(raw) : undefined;
      } catch {
        sendJson(res, 400, { code: 'INVALID_JSON', message: 'Request body must be valid JSON' });
        return;
      }
      try {
        const item = insertOne(input);
        sendJson(res, 201, item);
      } catch (err) {
        if (err instanceof Error && err.message === 'INVALID_EVENT') {
          sendJson(res, 400, { code: 'INVALID_EVENT', message: 'type is required and createdAt must be a valid ISO date' });
          return;
        }
        throw err;
      }
      return;
    }

    if (method === 'POST' && url.pathname === '/api/_seed-events') {
      const raw = await readBody(req);
      let input: unknown;
      try {
        input = raw ? JSON.parse(raw) : undefined;
      } catch {
        sendJson(res, 400, { code: 'INVALID_JSON', message: 'Request body must be valid JSON' });
        return;
      }
      const obj = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
      if (!obj || !Array.isArray(obj.events)) {
        sendJson(res, 400, { code: 'INVALID_EVENT', message: 'events array is required' });
        return;
      }
      try {
        const inserted = insertMany(obj.events);
        sendJson(res, 201, { inserted });
      } catch (err) {
        if (err instanceof Error && err.message === 'INVALID_EVENT') {
          sendJson(res, 400, { code: 'INVALID_EVENT', message: 'Invalid event in events array' });
          return;
        }
        throw err;
      }
      return;
    }

    if (method === 'DELETE' && url.pathname === '/api/_seed-events') {
      const result = db.prepare('DELETE FROM events').run();
      sendJson(res, 200, { deleted: Number(result.changes) });
      return;
    }

    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
  } catch (err) {
    if (err instanceof Error && err.message === 'BODY_TOO_LARGE') {
      if (!res.headersSent) sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' });
      else res.destroy();
      return;
    }
    if (!res.headersSent) {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    } else {
      res.destroy();
    }
  }
}

const server = http.createServer((req, res) => {
  void handle(req, res);
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});