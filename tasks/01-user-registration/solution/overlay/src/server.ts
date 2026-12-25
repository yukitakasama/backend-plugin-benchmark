import http from 'node:http';
import { openDb, migrate } from './db.ts';
import { hashPassword } from './password.ts';
import { validateRegistration } from './validation.ts';

const db = openDb();
migrate(db);

function readBody(req: http.IncomingMessage, limit = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        reject(Object.assign(new Error('Payload too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    if (!res.writableEnded) res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string, details?: unknown): void {
  const body: Record<string, unknown> = { code, message };
  if (details !== undefined) body.details = details;
  sendJson(res, status, body);
}

function isUniqueViolation(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint failed/i.test(err.message);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/api/_boom') {
    throw new Error('boom');
  }
  if (req.method === 'POST' && url.pathname === '/api/users') {
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
      return;
    }
    const raw = await readBody(req);
    let body: unknown;
    try {
      body = raw.trim() === '' ? undefined : JSON.parse(raw);
    } catch {
      sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON');
      return;
    }
    const validation = validateRegistration(body);
    if (!validation.ok) {
      sendError(res, 400, 'VALIDATION_ERROR', 'Invalid registration payload', validation.details);
      return;
    }
    const { name, email, password } = validation.value;
    const existing = db.prepare('SELECT id FROM users WHERE email = ? COLLATE NOCASE').get(email);
    if (existing) {
      sendError(res, 409, 'EMAIL_TAKEN', 'Email is already registered');
      return;
    }
    const passwordHash = await hashPassword(password);
    try {
      const result = db.prepare('INSERT INTO users (name, email, password_hash) VALUES (?, ?, ?)').run(name, email, passwordHash);
      const id = Number(result.lastInsertRowid);
      sendJson(res, 201, { id, name, email }, { Location: `/api/users/${id}` });
    } catch (err) {
      if (isUniqueViolation(err)) {
        sendError(res, 409, 'EMAIL_TAKEN', 'Email is already registered');
        return;
      }
      throw err;
    }
    return;
  }
  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error(err);
    if (err && typeof err === 'object' && 'statusCode' in err && (err as { statusCode?: number }).statusCode === 413) {
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
      return;
    }
    sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error');
  });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});