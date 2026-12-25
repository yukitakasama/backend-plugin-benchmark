import path from 'node:path';
import {
  getTmpDir,
  importWorkspace,
  removeDir,
  request,
  runNpm,
} from '../../../harness/lib/bench.mjs';

export async function createTestDb(prefix = 't19-') {
  const dbModule = await importWorkspace('src/db.ts');
  const dir = await getTmpDir(prefix);
  const dbPath = path.join(dir, 'app.sqlite');
  const db = dbModule.openDb(dbPath);
  dbModule.migrate(db);
  return {
    dir,
    dbPath,
    db,
    async close() {
      try {
        db.close();
      } catch {
        // already closed
      }
      await removeDir(dir);
    },
  };
}

export function insertTenant(db, id, name = id) {
  db.prepare('INSERT INTO tenants (id, name) VALUES (?, ?)').run(id, name);
}

export function insertUser(db, tenantId, id, name = id) {
  db.prepare('INSERT INTO users (tenant_id, id, name) VALUES (?, ?, ?)').run(tenantId, id, name);
}

export function insertOrder(
  db,
  {
    tenantId,
    userId,
    status = 'paid',
    totalCents,
    refundedAmountCents = 0,
    createdAt,
    paidAt = null,
  },
) {
  const created = createdAt ?? paidAt ?? new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO orders
         (tenant_id, user_id, status, total_cents, refunded_amount_cents, created_at, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(tenantId, userId, status, totalCents, refundedAmountCents, created, paidAt);
  return Number(result.lastInsertRowid);
}

export function runRebuild(dbPath, args = [], options = {}) {
  return runNpm('analytics:rebuild', args, {
    env: { DB_PATH: dbPath },
    timeoutMs: options.timeoutMs ?? 120000,
    maxOutputBytes: options.maxOutputBytes ?? 4 * 1024 * 1024,
  });
}

export async function ensureRebuild(dbPath, args = [], options = {}) {
  const result = await runRebuild(dbPath, args, options);
  if (result.code !== 0 || result.timedOut) {
    throw new Error(
      `analytics:rebuild failed (code=${result.code}, signal=${result.signal}, timedOut=${result.timedOut})\n` +
        `--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}`,
    );
  }
  return result;
}

export function api(baseUrl, tenantId, pathname, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (tenantId !== null && tenantId !== undefined) headers['x-tenant-id'] = tenantId;
  return request(baseUrl, pathname, { ...options, headers });
}

export function parseJsonLines(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { raw: line };
      }
    });
}
