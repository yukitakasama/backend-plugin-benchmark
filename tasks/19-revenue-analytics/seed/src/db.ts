import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Database = DatabaseSync;

export const DEFAULT_DB_PATH = 'data/app.db';

export function openDb(dbPath: string = process.env.DB_PATH ?? DEFAULT_DB_PATH): Database {
  if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 30000;
    PRAGMA foreign_keys = ON;
  `);
  return db;
}

/**
 * Creates the public seed schema. The baseline intentionally has no
 * materialized revenue tables; the analytics implementation owns those.
 */
export function migrate(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      PRIMARY KEY (tenant_id, id)
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'paid', 'fulfilled', 'cancelled')),
      total_cents INTEGER NOT NULL CHECK (total_cents >= 0),
      refunded_amount_cents INTEGER NOT NULL DEFAULT 0
        CHECK (refunded_amount_cents >= 0 AND refunded_amount_cents <= total_cents),
      created_at TEXT NOT NULL,
      paid_at TEXT,
      CHECK (
        (status IN ('paid', 'fulfilled') AND paid_at IS NOT NULL) OR
        (status NOT IN ('paid', 'fulfilled'))
      )
    );

    CREATE INDEX IF NOT EXISTS idx_orders_tenant_created
      ON orders (tenant_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_orders_tenant_paid
      ON orders (tenant_id, paid_at);
    CREATE INDEX IF NOT EXISTS idx_orders_tenant_user
      ON orders (tenant_id, user_id);

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      product_id TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity > 0),
      unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0)
    );

    CREATE INDEX IF NOT EXISTS idx_order_items_order
      ON order_items (order_id);
  `);
}
