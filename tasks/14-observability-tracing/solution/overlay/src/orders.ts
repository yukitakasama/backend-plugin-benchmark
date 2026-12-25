import type { DatabaseSync } from 'node:sqlite';
import { logInfo } from './logger.ts';
import { observeHistogram } from './metrics.ts';

export type OrderRow = {
  id: number;
  status: string;
  amount_cents: number;
  currency: string;
  created_at: string;
};

export type Order = {
  id: number;
  status: string;
  amountCents: number;
  currency: string;
  createdAt: string;
};

export function toOrder(row: OrderRow): Order {
  return {
    id: row.id,
    status: row.status,
    amountCents: row.amount_cents,
    currency: row.currency,
    createdAt: row.created_at,
  };
}

export function isOrderRow(value: unknown): value is OrderRow {
  return Boolean(value) && typeof value === 'object';
}

function recordDbQuery(
  operation: string,
  started: number,
  extra: Record<string, unknown> = {},
): void {
  const durationMs = performance.now() - started;
  logInfo('db.query', { operation, table: 'orders', durationMs, ...extra });
  observeHistogram('db_query_duration_seconds', { operation }, durationMs / 1000);
}

export async function selectOrderById(db: DatabaseSync, id: number): Promise<OrderRow | undefined> {
  return await new Promise((resolve, reject) => {
    setTimeout(() => {
      try {
        const started = performance.now();
        const row = db
          .prepare('SELECT id, status, amount_cents, currency, created_at FROM orders WHERE id = ?')
          .get(id);
        recordDbQuery('select', started, { orderId: id });
        resolve(isOrderRow(row) ? (row as OrderRow) : undefined);
      } catch (err) {
        reject(err);
      }
    }, 5);
  });
}

export function listOrders(db: DatabaseSync): OrderRow[] {
  const started = performance.now();
  const rows = db
    .prepare('SELECT id, status, amount_cents, currency, created_at FROM orders ORDER BY id')
    .all();
  recordDbQuery('select', started);
  return rows as unknown as OrderRow[];
}

export function insertOrder(db: DatabaseSync, amountCents: number, currency: string): OrderRow {
  const createdAt = new Date().toISOString();
  const started = performance.now();
  const result = db
    .prepare('INSERT INTO orders (status, amount_cents, currency, created_at) VALUES (?, ?, ?, ?)')
    .run('pending', amountCents, currency, createdAt);
  recordDbQuery('insert', started);
  return {
    id: Number(result.lastInsertRowid),
    status: 'pending',
    amount_cents: amountCents,
    currency,
    created_at: createdAt,
  };
}
