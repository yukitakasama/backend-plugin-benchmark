import type { Database } from './db.ts';

export const ORDER_STATUSES = ['pending', 'paid', 'fulfilled', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface OrderRow {
  id: number;
  tenant_id: string;
  user_id: string;
  status: OrderStatus;
  total_cents: number;
  refunded_amount_cents: number;
  created_at: string;
  paid_at: string | null;
}

export interface OrderJson {
  id: number;
  tenantId: string;
  userId: string;
  status: OrderStatus;
  totalCents: number;
  refundedAmountCents: number;
  netRevenueCents: number;
  createdAt: string;
  paidAt: string | null;
}

export function orderToJson(row: OrderRow): OrderJson {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    userId: row.user_id,
    status: row.status,
    totalCents: row.total_cents,
    refundedAmountCents: row.refunded_amount_cents,
    netRevenueCents: row.total_cents - row.refunded_amount_cents,
    createdAt: row.created_at,
    paidAt: row.paid_at,
  };
}

export function getOrderRow(db: Database, tenantId: string, orderId: number): OrderRow | undefined {
  return db
    .prepare(
      `SELECT id, tenant_id, user_id, status, total_cents, refunded_amount_cents, created_at, paid_at
       FROM orders WHERE tenant_id = ? AND id = ?`,
    )
    .get(tenantId, orderId) as OrderRow | undefined;
}

export function createPendingOrder(
  db: Database,
  tenantId: string,
  userId: string,
  totalCents: number,
): OrderRow {
  const now = new Date().toISOString();
  const result = db
    .prepare(
      `INSERT INTO orders (tenant_id, user_id, status, total_cents, created_at)
       VALUES (?, ?, 'pending', ?, ?)`,
    )
    .run(tenantId, userId, totalCents, now);
  const row = getOrderRow(db, tenantId, Number(result.lastInsertRowid));
  if (!row) throw new Error('failed to read inserted order');
  return row;
}
