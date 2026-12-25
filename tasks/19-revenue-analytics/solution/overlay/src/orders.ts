import type { Database } from './db.ts';
import { HttpError } from './errors.ts';
import { formatDay } from './time.ts';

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

export interface RefundResult {
  order: OrderJson;
  refundId: string;
  amountCents: number;
  replayed: boolean;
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
    .get(tenantId, orderId) as unknown as OrderRow | undefined;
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

export function withImmediateTransaction<T>(db: Database, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // The original error is more useful than a rollback failure.
    }
    throw err;
  }
}

function exactlyOneChange(result: { changes: number | bigint }, what: string): void {
  if (Number(result.changes) !== 1) {
    throw new HttpError(500, 'MATERIALIZED_INCONSISTENT', `materialized update for ${what} failed`);
  }
}

function addRevenue(
  db: Database,
  tenantId: string,
  day: string,
  userId: string,
  netCents: number,
  refundCents: number,
): void {
  const month = day.slice(0, 7);
  db.prepare(
    `INSERT INTO analytics_daily (tenant_id, day, net_revenue_cents, order_count, refund_cents)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT (tenant_id, day) DO UPDATE SET
       net_revenue_cents = net_revenue_cents + excluded.net_revenue_cents,
       order_count = order_count + excluded.order_count,
       refund_cents = refund_cents + excluded.refund_cents`,
  ).run(tenantId, day, netCents, refundCents);

  db.prepare(
    `INSERT INTO analytics_user_daily (tenant_id, day, user_id, net_revenue_cents, order_count)
     VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (tenant_id, day, user_id) DO UPDATE SET
       net_revenue_cents = net_revenue_cents + excluded.net_revenue_cents,
       order_count = order_count + excluded.order_count`,
  ).run(tenantId, day, userId, netCents);

  db.prepare(
    `INSERT INTO analytics_user_month (tenant_id, month, user_id, net_revenue_cents, order_count)
     VALUES (?, ?, ?, ?, 1)
     ON CONFLICT (tenant_id, month, user_id) DO UPDATE SET
       net_revenue_cents = net_revenue_cents + excluded.net_revenue_cents,
       order_count = order_count + excluded.order_count`,
  ).run(tenantId, month, userId, netCents);
}

export function payOrder(db: Database, tenantId: string, orderId: number): OrderRow {
  return withImmediateTransaction(db, () => {
    const order = getOrderRow(db, tenantId, orderId);
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'order not found');
    if (order.status === 'paid' || order.status === 'fulfilled') return order;
    if (order.status !== 'pending') {
      throw new HttpError(409, 'INVALID_TRANSITION', `cannot pay an order in status ${order.status}`);
    }

    const paidAt = new Date().toISOString();
    const paidAtMs = Date.parse(paidAt);
    const day = formatDay(paidAtMs);
    const netCents = order.total_cents - order.refunded_amount_cents;

    exactlyOneChange(
      db
        .prepare(
          `UPDATE orders SET status = 'paid', paid_at = ?
           WHERE tenant_id = ? AND id = ? AND status = 'pending'`,
        )
        .run(paidAt, tenantId, orderId),
      'orders.pay',
    );

    addRevenue(db, tenantId, day, order.user_id, netCents, order.refunded_amount_cents);

    db.prepare(
      `INSERT INTO analytics_order_facts
        (tenant_id, order_id, user_id, paid_at_ms, paid_day, net_revenue_cents, refund_cents)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      tenantId,
      orderId,
      order.user_id,
      paidAtMs,
      day,
      netCents,
      order.refunded_amount_cents,
    );

    const updated = getOrderRow(db, tenantId, orderId);
    if (!updated) throw new Error('failed to reload paid order');
    return updated;
  });
}

export function refundOrder(
  db: Database,
  tenantId: string,
  orderId: number,
  refundId: string,
  amountCents: number,
): RefundResult {
  return withImmediateTransaction(db, () => {
    const order = getOrderRow(db, tenantId, orderId);
    if (!order) throw new HttpError(404, 'ORDER_NOT_FOUND', 'order not found');

    const existing = db
      .prepare('SELECT order_id, amount_cents FROM refunds WHERE tenant_id = ? AND refund_id = ?')
      .get(tenantId, refundId) as unknown as { order_id: number; amount_cents: number } | undefined;
    if (existing) {
      if (Number(existing.order_id) !== orderId || Number(existing.amount_cents) !== amountCents) {
        throw new HttpError(409, 'REFUND_ID_REUSED', 'refundId was already used with a different order or amount');
      }
      return { order: orderToJson(order), refundId, amountCents, replayed: true };
    }

    if (order.status !== 'paid' && order.status !== 'fulfilled') {
      throw new HttpError(409, 'ORDER_NOT_PAID', 'only paid or fulfilled orders can be refunded');
    }
    const remaining = order.total_cents - order.refunded_amount_cents;
    if (amountCents > remaining) {
      throw new HttpError(409, 'REFUND_EXCEEDS_TOTAL', 'refund exceeds the unrefunded order total');
    }
    if (order.paid_at === null) {
      throw new HttpError(500, 'MATERIALIZED_INCONSISTENT', 'paid order has no paid_at');
    }
    const paidAtMs = Date.parse(order.paid_at);
    if (!Number.isFinite(paidAtMs)) {
      throw new HttpError(500, 'MATERIALIZED_INCONSISTENT', 'paid order has an invalid paid_at');
    }
    const day = formatDay(paidAtMs);
    const month = day.slice(0, 7);
    const newRefunded = order.refunded_amount_cents + amountCents;

    db.prepare(
      `INSERT INTO refunds (tenant_id, refund_id, order_id, amount_cents, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(tenantId, refundId, orderId, amountCents, new Date().toISOString());

    exactlyOneChange(
      db
        .prepare(
          `UPDATE orders SET refunded_amount_cents = ?
           WHERE tenant_id = ? AND id = ? AND refunded_amount_cents = ?`,
        )
        .run(newRefunded, tenantId, orderId, order.refunded_amount_cents),
      'orders.refund',
    );

    exactlyOneChange(
      db
        .prepare(
          `UPDATE analytics_daily
           SET net_revenue_cents = net_revenue_cents - ?, refund_cents = refund_cents + ?
           WHERE tenant_id = ? AND day = ?`,
        )
        .run(amountCents, amountCents, tenantId, day),
      'analytics_daily.refund',
    );

    exactlyOneChange(
      db
        .prepare(
          `UPDATE analytics_user_daily
           SET net_revenue_cents = net_revenue_cents - ?
           WHERE tenant_id = ? AND day = ? AND user_id = ?`,
        )
        .run(amountCents, tenantId, day, order.user_id),
      'analytics_user_daily.refund',
    );

    exactlyOneChange(
      db
        .prepare(
          `UPDATE analytics_user_month
           SET net_revenue_cents = net_revenue_cents - ?
           WHERE tenant_id = ? AND month = ? AND user_id = ?`,
        )
        .run(amountCents, tenantId, month, order.user_id),
      'analytics_user_month.refund',
    );

    exactlyOneChange(
      db
        .prepare(
          `UPDATE analytics_order_facts
           SET net_revenue_cents = net_revenue_cents - ?, refund_cents = refund_cents + ?
           WHERE tenant_id = ? AND order_id = ?`,
        )
        .run(amountCents, amountCents, tenantId, orderId),
      'analytics_order_facts.refund',
    );

    const updated = getOrderRow(db, tenantId, orderId);
    if (!updated) throw new Error('failed to reload refunded order');
    return { order: orderToJson(updated), refundId, amountCents, replayed: false };
  });
}
