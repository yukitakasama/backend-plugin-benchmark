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

    -- Materialized revenue tables. They are the only tables read by the
    -- analytics query path; raw orders/order_items are never scanned there.
    CREATE TABLE IF NOT EXISTS analytics_daily (
      tenant_id TEXT NOT NULL,
      day TEXT NOT NULL,
      net_revenue_cents INTEGER NOT NULL,
      order_count INTEGER NOT NULL,
      refund_cents INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, day)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS analytics_user_daily (
      tenant_id TEXT NOT NULL,
      day TEXT NOT NULL,
      user_id TEXT NOT NULL,
      net_revenue_cents INTEGER NOT NULL,
      order_count INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, day, user_id)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS analytics_user_month (
      tenant_id TEXT NOT NULL,
      month TEXT NOT NULL,
      user_id TEXT NOT NULL,
      net_revenue_cents INTEGER NOT NULL,
      order_count INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, month, user_id)
    ) WITHOUT ROWID;

    -- One immutable-ish row per paid/fulfilled order. Only used for the
    -- partial UTC-day edges of a query interval (refunds stay on the
    -- original paid_at day because the row is keyed by paid_at_ms).
    CREATE TABLE IF NOT EXISTS analytics_order_facts (
      tenant_id TEXT NOT NULL,
      order_id INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      paid_at_ms INTEGER NOT NULL,
      paid_day TEXT NOT NULL,
      net_revenue_cents INTEGER NOT NULL,
      refund_cents INTEGER NOT NULL,
      PRIMARY KEY (tenant_id, order_id)
    ) WITHOUT ROWID;

    CREATE INDEX IF NOT EXISTS idx_facts_tenant_paid
      ON analytics_order_facts (
        tenant_id, paid_at_ms, paid_day, user_id, net_revenue_cents, refund_cents
      );

    CREATE TABLE IF NOT EXISTS refunds (
      tenant_id TEXT NOT NULL,
      refund_id TEXT NOT NULL,
      order_id INTEGER NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      created_at TEXT NOT NULL,
      PRIMARY KEY (tenant_id, refund_id)
    ) WITHOUT ROWID;

    CREATE INDEX IF NOT EXISTS idx_refunds_tenant_order
      ON refunds (tenant_id, order_id);
  `);
}
