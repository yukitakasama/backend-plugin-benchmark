import type { DatabaseSync } from 'node:sqlite';

export interface OrderRow {
  id: number;
  user_id: string;
  product_id: number;
  quantity: number;
  status: string;
  idempotency_key: string | null;
  created_at: string;
  expires_at: string | null;
  version: number;
  paid_at: string | null;
}

export interface LegacyOrderInput {
  userId: string;
  productId: number;
  quantity: number;
  ttlMs?: number;
}

export function getOrder(db: DatabaseSync, id: number): OrderRow | null {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as OrderRow | undefined;
  return row ?? null;
}

// 遗留订单创建：基线示例实现，未使用事务，也不处理幂等与并发。
export function createOrder(db: DatabaseSync, input: LegacyOrderInput): OrderRow {
  const { userId, productId } = input;
  const quantity = input.quantity;
  const ttlMs = input.ttlMs ?? Number(process.env.RESERVATION_TTL_MS || 900000);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const expiresAt = new Date(now + ttlMs).toISOString();

  const product = db.prepare('SELECT id, available_stock FROM products WHERE id = ?').get(productId) as
    | { id: number; available_stock: number }
    | undefined;
  if (!product) throw new Error('PRODUCT_NOT_FOUND');
  if (product.available_stock < quantity) throw new Error('OUT_OF_STOCK');

  const active = db.prepare(
    "SELECT id FROM orders WHERE user_id = ? AND product_id = ? AND status IN ('pending_payment', 'paid') LIMIT 1",
  ).get(userId, productId);
  if (active) throw new Error('ALREADY_PURCHASED');

  db.prepare('UPDATE products SET available_stock = available_stock - ? WHERE id = ?').run(quantity, productId);
  const result = db.prepare(
    `INSERT INTO orders (user_id, product_id, quantity, status, idempotency_key, created_at, expires_at, version)
     VALUES (?, ?, ?, 'pending_payment', NULL, ?, ?, 0)`,
  ).run(userId, productId, quantity, createdAt, expiresAt);
  const id = Number(result.lastInsertRowid);
  db.prepare(
    `INSERT INTO stock_ledger (order_id, product_id, delta, reason, created_at) VALUES (?, ?, ?, 'reserve', ?)`,
  ).run(id, productId, -quantity, createdAt);
  db.prepare(
    `INSERT INTO audit_log (action, order_id, product_id, user_id, details, created_at) VALUES ('order_created', ?, ?, ?, ?, ?)`,
  ).run(id, productId, userId, JSON.stringify({ quantity, idempotencyKey: null }), createdAt);
  const order = getOrder(db, id);
  if (!order) throw new Error('ORDER_NOT_FOUND');
  return order;
}
