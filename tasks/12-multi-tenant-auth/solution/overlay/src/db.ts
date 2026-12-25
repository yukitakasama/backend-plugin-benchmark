import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(dbPath: string = process.env.DB_PATH || path.join(process.cwd(), 'data', 'app.sqlite')): DatabaseSync {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { name?: string } | undefined;
  return Boolean(row && row.name);
}

function tableColumns(db: DatabaseSync, table: string): string[] {
  return (db.prepare('PRAGMA table_info(' + table + ')').all() as { name: string }[]).map((row) => row.name);
}

const CREATE_TENANTS = `
  CREATE TABLE IF NOT EXISTS tenants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`;

const CREATE_USERS = `
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'admin', 'member')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`;

const CREATE_INVOICES = `
  CREATE TABLE IF NOT EXISTS invoices (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    description TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'USD',
    status TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`;

const CREATE_REFRESH_TOKENS = `
  CREATE TABLE IF NOT EXISTS refresh_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    tenant_id INTEGER NOT NULL REFERENCES tenants(id),
    family_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    used_at INTEGER,
    replaced_by TEXT,
    created_at INTEGER NOT NULL
  )
`;

const CREATE_AUDIT_LOGS = `
  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id INTEGER,
    actor_user_id INTEGER,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    metadata TEXT,
    ip TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  )
`;

export function migrate(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF');
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(CREATE_TENANTS);
    db.exec("INSERT OR IGNORE INTO tenants (id, name) VALUES (1, 'default')");

    if (!tableExists(db, 'users')) {
      db.exec(CREATE_USERS);
    } else if (!tableColumns(db, 'users').includes('tenant_id')) {
      db.exec('ALTER TABLE users RENAME TO users_legacy');
      db.exec(CREATE_USERS);
      db.exec(`
        INSERT INTO users (id, tenant_id, name, email, password_hash, role, created_at)
        SELECT id, 1, name, email, password_hash, 'owner', created_at FROM users_legacy
      `);
      db.exec('DROP TABLE users_legacy');
    } else if (!tableColumns(db, 'users').includes('role')) {
      db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'");
    }

    if (!tableExists(db, 'invoices')) {
      db.exec(CREATE_INVOICES);
    } else if (!tableColumns(db, 'invoices').includes('tenant_id')) {
      db.exec('ALTER TABLE invoices RENAME TO invoices_legacy');
      db.exec(CREATE_INVOICES);
      db.exec(`
        INSERT INTO invoices (id, tenant_id, user_id, description, amount_cents, currency, status, created_at, updated_at)
        SELECT id, 1, user_id, description, amount_cents, currency, status, created_at, updated_at FROM invoices_legacy
      `);
      db.exec('DROP TABLE invoices_legacy');
    }

    db.exec(CREATE_REFRESH_TOKENS);
    db.exec(CREATE_AUDIT_LOGS);
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_nocase ON users(email COLLATE NOCASE);
      CREATE INDEX IF NOT EXISTS idx_users_tenant_id ON users(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_invoices_tenant_id ON invoices(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_invoices_tenant_user ON invoices(tenant_id, user_id);
      CREATE INDEX IF NOT EXISTS idx_refresh_tokens_family ON refresh_tokens(family_id);
      CREATE INDEX IF NOT EXISTS idx_audit_logs_action ON audit_logs(action);
    `);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
}