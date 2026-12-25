import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getConfig } from './config.ts';

export function openDb(dbPath: string = getConfig().dbPath): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      request_id TEXT,
      action TEXT NOT NULL,
      order_id INTEGER,
      created_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_orders_tenant_user ON orders (tenant_id, user_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_order ON audit_events (order_id)');
}

let sharedDb: DatabaseSync | undefined;

export function initDb(dbPath?: string): DatabaseSync {
  if (sharedDb) {
    try {
      sharedDb.close();
    } catch {
      // ignore close errors from a previous connection
    }
  }
  sharedDb = openDb(dbPath);
  migrate(sharedDb);
  return sharedDb;
}

export function getDb(): DatabaseSync {
  if (!sharedDb) sharedDb = initDb();
  return sharedDb;
}
