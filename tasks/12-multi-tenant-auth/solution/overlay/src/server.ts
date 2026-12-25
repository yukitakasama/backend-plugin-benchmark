import crypto from 'node:crypto';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from './db.ts';
import { verifyPassword } from './password.ts';

const db: DatabaseSync = openDb();
migrate(db);

const ACCESS_TOKEN_TTL_SECONDS = 900;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

type Role = 'owner' | 'admin' | 'member';

interface AuthedUser {
  id: number;
  tenant_id: number;
  role: Role;
  email: string;
  name: string;
}

interface InvoiceRow {
  id: number;
  tenant_id: number;
  user_id: number;
  description: string;
  amount_cents: number;
  currency: string;
  status: string;
  created_at: string;
  updated_at: string;
}

interface RefreshRow {
  id: number;
  user_id: number;
  tenant_id: number;
  family_id: string;
  token_hash: string;
  expires_at: number;
  revoked_at: number | null;
  used_at: number | null;
  replaced_by: string | null;
  created_at: number;
}

type RotateResult =
  | { ok: true; user: AuthedUser; accessToken: string; refreshToken: string }
  | { ok: false };

function readBody(req: http.IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => {
      data += chunk;
      if (Buffer.byteLength(data) > maxBytes) {
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage, res: http.ServerResponse): Promise<Record<string, unknown> | null> {
  let raw = '';
  try {
    raw = await readBody(req);
  } catch {
    sendJson(res, 400, { code: 'INVALID_JSON', message: 'Invalid JSON' });
    return null;
  }
  if (raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    sendJson(res, 400, { code: 'INVALID_JSON', message: 'Invalid JSON' });
    return null;
  }
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function signAccessToken(user: AuthedUser): string {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(JSON.stringify({
    sub: String(user.id),
    tenantId: user.tenant_id,
    role: user.role,
    iat: now,
    exp: now + ACCESS_TOKEN_TTL_SECONDS,
    jti: crypto.randomUUID(),
  }));
  const signingInput = header + '.' + payload;
  const signature = crypto.createHmac('sha256', JWT_SECRET).update(signingInput).digest('base64url');
  return signingInput + '.' + signature;
}

function verifyAccessToken(token: string): { userId: number } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as { alg?: unknown };
    if (header.alg !== 'HS256') return null;
    const signingInput = parts[0] + '.' + parts[1];
    const expected = crypto.createHmac('sha256', JWT_SECRET).update(signingInput).digest();
    const actual = Buffer.from(parts[2], 'base64url');
    if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { sub?: unknown; exp?: unknown };
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
    if (payload.exp * 1000 <= Date.now()) return null;
    const userId = Number(payload.sub);
    if (!Number.isInteger(userId) || userId <= 0) return null;
    return { userId };
  } catch {
    return null;
  }
}

function hashRefreshToken(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function generateRefreshToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function toAuthedUser(row: Record<string, unknown>): AuthedUser {
  const role = row.role === 'owner' || row.role === 'admin' ? row.role : 'member';
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    role,
    email: String(row.email),
    name: String(row.name),
  };
}

function publicUser(user: AuthedUser) {
  return { id: user.id, tenantId: user.tenant_id, role: user.role, email: user.email, name: user.name };
}

function clientIp(req: http.IncomingMessage): string | null {
  return req.socket.remoteAddress || null;
}

function writeAudit(entry: {
  tenantId?: number | null;
  actorUserId?: number | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  metadata?: string | null;
  ip?: string | null;
}): void {
  try {
    db.prepare('INSERT INTO audit_logs (tenant_id, actor_user_id, action, target_type, target_id, metadata, ip) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      entry.tenantId ?? null,
      entry.actorUserId ?? null,
      entry.action,
      entry.targetType ?? null,
      entry.targetId ?? null,
      entry.metadata ?? null,
      entry.ip ?? null,
    );
  } catch {
    // Audit failures must not break request handling.
  }
}

function insertRefreshToken(userId: number, tenantId: number, familyId: string, now: number): string {
  const raw = generateRefreshToken();
  db.prepare('INSERT INTO refresh_tokens (user_id, tenant_id, family_id, token_hash, expires_at, revoked_at, used_at, replaced_by, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?)').run(
    userId,
    tenantId,
    familyId,
    hashRefreshToken(raw),
    now + REFRESH_TOKEN_TTL_MS,
    now,
  );
  return raw;
}

function issueTokenPair(user: AuthedUser, now: number): { accessToken: string; refreshToken: string; familyId: string } {
  const familyId = crypto.randomUUID();
  const refreshToken = insertRefreshToken(user.id, user.tenant_id, familyId, now);
  return { accessToken: signAccessToken(user), refreshToken, familyId };
}

function requireAuth(req: http.IncomingMessage, res: http.ServerResponse): AuthedUser | null {
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer\s+(.+)$/i.exec(header.trim()) : null;
  if (!match) {
    sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'Authentication required' });
    return null;
  }
  const verified = verifyAccessToken(match[1].trim());
  if (!verified) {
    sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'Authentication required' });
    return null;
  }
  const row = db.prepare('SELECT id, tenant_id, role, email, name FROM users WHERE id = ?').get(verified.userId) as Record<string, unknown> | undefined;
  if (!row) {
    sendJson(res, 401, { code: 'UNAUTHORIZED', message: 'Authentication required' });
    return null;
  }
  return toAuthedUser(row);
}

function mapInvoice(row: InvoiceRow) {
  return {
    id: Number(row.id),
    tenantId: Number(row.tenant_id),
    userId: Number(row.user_id),
    description: row.description,
    amountCents: Number(row.amount_cents),
    currency: row.currency,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateInvoiceFields(body: Record<string, unknown>, partial: boolean): { value: Record<string, unknown>; details: { field: string; reason: string }[] } {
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

function findInvoiceScoped(id: number, tenantId: number): InvoiceRow | undefined {
  return db.prepare('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?').get(id, tenantId) as unknown as InvoiceRow | undefined;
}

function invoiceTenantIfOther(id: number, tenantId: number): number | null {
  const row = db.prepare('SELECT tenant_id FROM invoices WHERE id = ? AND tenant_id <> ?').get(id, tenantId) as Record<string, unknown> | undefined;
  return row ? Number(row.tenant_id) : null;
}

function loadInvoiceForAccess(req: http.IncomingMessage, res: http.ServerResponse, user: AuthedUser, id: number): InvoiceRow | null {
  const row = findInvoiceScoped(id, user.tenant_id);
  if (!row) {
    const otherTenant = invoiceTenantIfOther(id, user.tenant_id);
    if (otherTenant !== null) {
      writeAudit({
        tenantId: user.tenant_id,
        actorUserId: user.id,
        action: 'cross_tenant_denied',
        targetType: 'invoice',
        targetId: String(id),
        metadata: JSON.stringify({ invoiceTenantId: otherTenant }),
        ip: clientIp(req),
      });
    }
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Invoice not found' });
    return null;
  }
  if (user.role === 'member' && Number(row.user_id) !== user.id) {
    sendJson(res, 403, { code: 'FORBIDDEN', message: 'Forbidden' });
    return null;
  }
  return row;
}

function queryPositiveInt(value: string | null, fallback: number, max = Number.MAX_SAFE_INTEGER): number {
  if (value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return Math.min(n, max);
}

function rotateRefreshToken(raw: string): RotateResult {
  const hash = hashRefreshToken(raw);
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT * FROM refresh_tokens WHERE token_hash = ?').get(hash) as unknown as RefreshRow | undefined;
    if (!row) {
      db.exec('COMMIT');
      return { ok: false };
    }
    if (row.revoked_at !== null || row.used_at !== null) {
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(now, row.family_id);
      writeAudit({
        tenantId: Number(row.tenant_id),
        actorUserId: Number(row.user_id),
        action: 'refresh_reuse',
        targetType: 'refresh_family',
        targetId: row.family_id,
        metadata: JSON.stringify({ familyId: row.family_id }),
      });
      db.exec('COMMIT');
      return { ok: false };
    }
    if (Number(row.expires_at) <= now) {
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, row.id);
      db.exec('COMMIT');
      return { ok: false };
    }
    const userRow = db.prepare('SELECT id, tenant_id, role, email, name FROM users WHERE id = ?').get(row.user_id) as Record<string, unknown> | undefined;
    if (!userRow) {
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(now, row.family_id);
      db.exec('COMMIT');
      return { ok: false };
    }
    const newRaw = generateRefreshToken();
    const newHash = hashRefreshToken(newRaw);
    const updated = db.prepare('UPDATE refresh_tokens SET used_at = ?, revoked_at = ?, replaced_by = ? WHERE id = ? AND revoked_at IS NULL AND used_at IS NULL').run(now, now, newHash, row.id);
    if (updated.changes !== 1) {
      db.exec('ROLLBACK');
      return { ok: false };
    }
    db.prepare('INSERT INTO refresh_tokens (user_id, tenant_id, family_id, token_hash, expires_at, revoked_at, used_at, replaced_by, created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?)').run(
      Number(row.user_id),
      Number(row.tenant_id),
      row.family_id,
      newHash,
      now + REFRESH_TOKEN_TTL_MS,
      now,
    );
    db.exec('COMMIT');
    const user = toAuthedUser(userRow);
    return { ok: true, user, accessToken: signAccessToken(user), refreshToken: newRaw };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

async function handleLogin(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readJsonBody(req, res);
  if (!body) return;
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password) {
    writeAudit({ action: 'login_failed', targetType: 'email', targetId: email || null, ip: clientIp(req) });
    sendJson(res, 401, { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    return;
  }
  const row = db.prepare('SELECT id, tenant_id, role, email, name, password_hash FROM users WHERE email = ? COLLATE NOCASE').get(email) as Record<string, unknown> | undefined;
  let valid = false;
  if (row) {
    try {
      valid = await verifyPassword(password, String(row.password_hash));
    } catch {
      valid = false;
    }
  }
  if (!row || !valid) {
    writeAudit({
      tenantId: row ? Number(row.tenant_id) : null,
      actorUserId: row ? Number(row.id) : null,
      action: 'login_failed',
      targetType: 'email',
      targetId: email,
      ip: clientIp(req),
    });
    sendJson(res, 401, { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' });
    return;
  }
  const user = toAuthedUser(row);
  const tokens = issueTokenPair(user, Date.now());
  sendJson(res, 200, {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    tokenType: 'Bearer',
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    user: publicUser(user),
  });
}

async function handleRefresh(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const body = await readJsonBody(req, res);
  if (!body) return;
  const raw = typeof body.refreshToken === 'string' ? body.refreshToken : '';
  if (!raw) {
    sendJson(res, 401, { code: 'INVALID_REFRESH_TOKEN', message: 'Invalid refresh token' });
    return;
  }
  const result = rotateRefreshToken(raw);
  if (!result.ok) {
    sendJson(res, 401, { code: 'INVALID_REFRESH_TOKEN', message: 'Invalid refresh token' });
    return;
  }
  sendJson(res, 200, {
    accessToken: result.accessToken,
    refreshToken: result.refreshToken,
    tokenType: 'Bearer',
    expiresIn: ACCESS_TOKEN_TTL_SECONDS,
    user: publicUser(result.user),
  });
}

async function handleLogout(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const user = requireAuth(req, res);
  if (!user) return;
  const body = await readJsonBody(req, res);
  if (!body) return;
  const raw = typeof body.refreshToken === 'string' ? body.refreshToken : '';
  if (raw) {
    const row = db.prepare('SELECT id, user_id FROM refresh_tokens WHERE token_hash = ?').get(hashRefreshToken(raw)) as Record<string, unknown> | undefined;
    if (row && Number(row.user_id) === user.id) {
      db.prepare('UPDATE refresh_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(Date.now(), Number(row.id));
    }
  }
  res.writeHead(204);
  res.end();
}

async function handleCreateInvoice(req: http.IncomingMessage, res: http.ServerResponse, user: AuthedUser): Promise<void> {
  const body = await readJsonBody(req, res);
  if (!body) return;
  const validated = validateInvoiceFields(body, false);
  if (validated.details.length > 0) {
    sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'Invalid invoice', details: validated.details });
    return;
  }
  const value = validated.value;
  const result = db.prepare('INSERT INTO invoices (tenant_id, user_id, description, amount_cents, currency, status) VALUES (?, ?, ?, ?, ?, ?)').run(
    user.tenant_id,
    user.id,
    String(value.description),
    Number(value.amountCents),
    String(value.currency),
    String(value.status),
  );
  const row = findInvoiceScoped(Number(result.lastInsertRowid), user.tenant_id);
  if (!row) {
    sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    return;
  }
  sendJson(res, 201, mapInvoice(row), { Location: '/api/invoices/' + row.id });
}

async function handleListInvoices(req: http.IncomingMessage, res: http.ServerResponse, user: AuthedUser, url: URL): Promise<void> {
  const page = queryPositiveInt(url.searchParams.get('page'), 1);
  const limit = queryPositiveInt(url.searchParams.get('limit'), 20, 100);
  const offset = (page - 1) * limit;
  let where = 'tenant_id = ?';
  const params: number[] = [user.tenant_id];
  if (user.role === 'member') {
    where += ' AND user_id = ?';
    params.push(user.id);
  }
  const totalRow = db.prepare('SELECT COUNT(*) AS c FROM invoices WHERE ' + where).get(...params) as Record<string, unknown>;
  const rows = db.prepare('SELECT * FROM invoices WHERE ' + where + ' ORDER BY id ASC LIMIT ? OFFSET ?').all(...params, limit, offset) as unknown as InvoiceRow[];
  sendJson(res, 200, { items: rows.map(mapInvoice), page, limit, total: Number(totalRow.c) });
}

async function handleGetInvoice(req: http.IncomingMessage, res: http.ServerResponse, user: AuthedUser, id: number): Promise<void> {
  const row = loadInvoiceForAccess(req, res, user, id);
  if (!row) return;
  sendJson(res, 200, mapInvoice(row));
}

async function handlePatchInvoice(req: http.IncomingMessage, res: http.ServerResponse, user: AuthedUser, id: number): Promise<void> {
  const row = loadInvoiceForAccess(req, res, user, id);
  if (!row) return;
  const body = await readJsonBody(req, res);
  if (!body) return;
  const validated = validateInvoiceFields(body, true);
  if (validated.details.length > 0) {
    sendJson(res, 400, { code: 'VALIDATION_ERROR', message: 'Invalid invoice', details: validated.details });
    return;
  }
  const value = validated.value;
  db.prepare('UPDATE invoices SET description = ?, amount_cents = ?, currency = ?, status = ?, updated_at = datetime(\'now\') WHERE id = ? AND tenant_id = ?').run(
    value.description === undefined ? row.description : String(value.description),
    value.amountCents === undefined ? row.amount_cents : Number(value.amountCents),
    value.currency === undefined ? row.currency : String(value.currency),
    value.status === undefined ? row.status : String(value.status),
    id,
    user.tenant_id,
  );
  const updated = findInvoiceScoped(id, user.tenant_id);
  if (!updated) {
    sendJson(res, 404, { code: 'NOT_FOUND', message: 'Invoice not found' });
    return;
  }
  sendJson(res, 200, mapInvoice(updated));
}

async function handleDeleteInvoice(req: http.IncomingMessage, res: http.ServerResponse, user: AuthedUser, id: number): Promise<void> {
  const row = loadInvoiceForAccess(req, res, user, id);
  if (!row) return;
  db.prepare('DELETE FROM invoices WHERE id = ? AND tenant_id = ?').run(id, user.tenant_id);
  res.writeHead(204);
  res.end();
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const method = req.method || 'GET';

  if (method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (method === 'POST' && url.pathname === '/api/auth/login') {
    await handleLogin(req, res);
    return;
  }
  if (method === 'POST' && url.pathname === '/api/auth/refresh') {
    await handleRefresh(req, res);
    return;
  }
  if (method === 'POST' && url.pathname === '/api/auth/logout') {
    await handleLogout(req, res);
    return;
  }
  if (url.pathname === '/api/invoices') {
    const user = requireAuth(req, res);
    if (!user) return;
    if (method === 'GET') {
      await handleListInvoices(req, res, user, url);
      return;
    }
    if (method === 'POST') {
      await handleCreateInvoice(req, res, user);
      return;
    }
  }
  const match = /^\/api\/invoices\/(\d+)$/.exec(url.pathname);
  if (match) {
    const id = Number(match[1]);
    const user = requireAuth(req, res);
    if (!user) return;
    if (method === 'GET') {
      await handleGetInvoice(req, res, user, id);
      return;
    }
    if (method === 'PATCH') {
      await handlePatchInvoice(req, res, user, id);
      return;
    }
    if (method === 'DELETE') {
      await handleDeleteInvoice(req, res, user, id);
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
  console.log('listening on http://' + host + ':' + port);
});