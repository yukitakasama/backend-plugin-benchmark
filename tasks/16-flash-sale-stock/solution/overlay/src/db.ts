import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(dbPath: string = process.env.DB_PATH || path.join(process.cwd(), 'data', 'app.sqlite')): DatabaseSync {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      initial_stock INTEGER NOT NULL,
      available_stock INTEGER NOT NULL,
      price_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      product_id INTEGER NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK (status IN ('pending_payment', 'paid', 'cancelled', 'expired')),
      idempotency_key TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      version INTEGER NOT NULL DEFAULT 0,
      paid_at TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS stock_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      product_id INTEGER NOT NULL,
      delta INTEGER NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      user_id TEXT NOT NULL,
      product_id INTEGER NOT NULL,
      request_hash TEXT NOT NULL,
      order_id INTEGER NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      order_id INTEGER,
      product_id INTEGER,
      user_id TEXT,
      details TEXT,
      created_at TEXT NOT NULL
    )
  `);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idempotency_keys_key_unique ON idempotency_keys(key)');
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS orders_active_user_product_unique ON orders(user_id, product_id) WHERE status IN ('pending_payment', 'paid')",
  );
  db.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS stock_ledger_order_reason_unique ON stock_ledger(order_id, reason) WHERE order_id IS NOT NULL',
  );
  db.exec('CREATE INDEX IF NOT EXISTS orders_status_expires_idx ON orders(status, expires_at)');
}
