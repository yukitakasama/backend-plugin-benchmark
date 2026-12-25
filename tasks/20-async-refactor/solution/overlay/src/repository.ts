import type { DatabaseSync } from 'node:sqlite';
import { deliverCallback } from './callback.ts';
import { logInfo } from './logger.ts';

export type OrderRow = {
  id: number;
  tenant_id: string;
  user_id: string;
  customer_email: string;
  status: string;
  amount_cents: number;
  currency: string;
  created_at: string;
  updated_at: string;
};

export type AuditRow = {
  id: number;
  tenant_id: string;
  user_id: string;
  request_id: string | null;
  action: string;
  order_id: number | null;
  created_at: string;
};

export interface NewOrderInput {
  tenantId: string;
  userId: string;
  customerEmail: string;
  amountCents: number;
  currency: string;
}

export interface AuditEventInput {
  tenantId: string;
  userId: string;
  requestId?: string | null;
  action: string;
  orderId?: number | null;
}

export type OrderCallback = (err: Error | null, row?: OrderRow) => void;
export type AuditCallback = (err: Error | null, row?: AuditRow) => void;

const ORDER_COLUMNS =
  'id, tenant_id, user_id, customer_email, status, amount_cents, currency, created_at, updated_at';
const AUDIT_COLUMNS = 'id, tenant_id, user_id, request_id, action, order_id, created_at';

function selectOrder(db: DatabaseSync, id: number): OrderRow | undefined {
  const started = performance.now();
  const row = db.prepare(`SELECT ${ORDER_COLUMNS} FROM orders WHERE id = ?`).get(id);
  logInfo('db.query', {
    operation: 'select',
    table: 'orders',
    orderId: id,
    durationMs: performance.now() - started,
  });
  return row ? (row as unknown as OrderRow) : undefined;
}

function selectAudit(db: DatabaseSync, id: number): AuditRow | undefined {
  const started = performance.now();
  const row = db.prepare(`SELECT ${AUDIT_COLUMNS} FROM audit_events WHERE id = ?`).get(id);
  logInfo('db.query', {
    operation: 'select',
    table: 'audit_events',
    durationMs: performance.now() - started,
  });
  return row ? (row as unknown as AuditRow) : undefined;
}

export async function findOrderByIdAsync(
  db: DatabaseSync,
  id: number,
): Promise<OrderRow | undefined> {
  return selectOrder(db, id);
}

export async function insertOrderAsync(
  db: DatabaseSync,
  input: NewOrderInput,
): Promise<OrderRow> {
  const now = new Date().toISOString();
  const started = performance.now();
  const result = db
    .prepare(
      'INSERT INTO orders (tenant_id, user_id, customer_email, status, amount_cents, currency, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      input.tenantId,
      input.userId,
      input.customerEmail,
      'pending',
      input.amountCents,
      input.currency,
      now,
      now,
    );
  const id = Number(result.lastInsertRowid);
  logInfo('db.query', {
    operation: 'insert',
    table: 'orders',
    orderId: id,
    durationMs: performance.now() - started,
  });
  const row = selectOrder(db, id);
  if (!row) throw new Error('Inserted order row was not found');
  return row;
}

export async function updateOrderStatusAsync(
  db: DatabaseSync,
  id: number,
  status: string,
): Promise<OrderRow | undefined> {
  const now = new Date().toISOString();
  const started = performance.now();
  db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
  logInfo('db.query', {
    operation: 'update',
    table: 'orders',
    orderId: id,
    durationMs: performance.now() - started,
  });
  return selectOrder(db, id);
}

export async function insertAuditEventAsync(
  db: DatabaseSync,
  event: AuditEventInput,
): Promise<AuditRow> {
  const now = new Date().toISOString();
  const started = performance.now();
  const result = db
    .prepare(
      'INSERT INTO audit_events (tenant_id, user_id, request_id, action, order_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    .run(
      event.tenantId,
      event.userId,
      event.requestId ?? null,
      event.action,
      event.orderId ?? null,
      now,
    );
  const id = Number(result.lastInsertRowid);
  logInfo('db.query', {
    operation: 'insert',
    table: 'audit_events',
    orderId: event.orderId ?? null,
    durationMs: performance.now() - started,
  });
  const row = selectAudit(db, id);
  if (!row) throw new Error('Inserted audit row was not found');
  return row;
}

export function findOrderById(db: DatabaseSync, id: number, cb: OrderCallback): void {
  deliverCallback(cb, findOrderByIdAsync(db, id));
}

export function insertOrder(db: DatabaseSync, input: NewOrderInput, cb: OrderCallback): void {
  deliverCallback(cb, insertOrderAsync(db, input));
}

export function updateOrderStatus(
  db: DatabaseSync,
  id: number,
  status: string,
  cb: OrderCallback,
): void {
  deliverCallback(cb, updateOrderStatusAsync(db, id, status));
}

export function insertAuditEvent(
  db: DatabaseSync,
  event: AuditEventInput,
  cb: AuditCallback,
): void {
  deliverCallback(cb, insertAuditEventAsync(db, event));
}
