import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { withWriteTransaction } from './tx.ts';
import { expireOverdueOrdersInTx } from './expiry.ts';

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

export interface FlashSaleOrderInput {
  userId: string;
  productId: number;
  idempotencyKey: string;
  body: unknown;
  ttlMs: number;
}

export interface PayOrderInput {
  userId: string;
  orderId: number;
}

export type RouteResult =
  | { ok: true; status: number; order: OrderRow; replayed: boolean }
  | { ok: false; status: number; code: string; message: string };

interface IdempotencyRow {
  key: string;
  user_id: string;
  product_id: number;
  request_hash: string;
  order_id: number;
}

const DEFAULT_TTL_MS = 900000;

function failure(status: number, code: string, message: string): RouteResult {
  return { ok: false, status, code, message };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((item) => canonicalJson(item)).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map((key) => JSON.stringify(key) + ':' + canonicalJson(record[key])).join(',') + '}';
}

function hashBody(body: unknown): string {
  return crypto.createHash('sha256').update(canonicalJson(body)).digest('hex');
}

function readQuantity(body: unknown): number | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const quantity = (body as Record<string, unknown>).quantity;
  return typeof quantity === 'number' && Number.isInteger(quantity) ? quantity : null;
}

export function getOrder(db: DatabaseSync, id: number): OrderRow | null {
  const row = db.prepare('SELECT * FROM orders WHERE id = ?').get(id) as unknown as OrderRow | undefined;
  return row ?? null;
}

function readTtl(ttlMs: number | undefined): number {
  if (ttlMs !== undefined) return ttlMs;
  const raw = Number(process.env.RESERVATION_TTL_MS || DEFAULT_TTL_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TTL_MS;
}

// 下单事务：幂等检查、惰性过期、限购、扣库存、订单、流水、幂等记录、审计全部在一起。
export function createFlashSaleOrder(db: DatabaseSync, input: FlashSaleOrderInput): RouteResult {
  const { userId, productId, idempotencyKey, body, ttlMs } = input;
  const requestHash = hashBody(body);

  return withWriteTransaction(db, () => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const existing = db.prepare('SELECT * FROM idempotency_keys WHERE key = ?').get(idempotencyKey) as unknown as
      | IdempotencyRow
      | undefined;
    if (existing) {
      if (existing.user_id !== userId || existing.product_id !== productId || existing.request_hash !== requestHash) {
        return failure(409, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency key was already used for a different request');
      }
      const order = getOrder(db, existing.order_id);
      if (!order) throw new Error('Idempotency record references a missing order');
      return { ok: true, status: 200, order, replayed: true };
    }

    const quantity = readQuantity(body);
    if (quantity !== 1) {
      return failure(400, 'INVALID_QUANTITY', 'quantity must be 1');
    }

    const product = db.prepare('SELECT id FROM products WHERE id = ?').get(productId) as unknown as
      | { id: number }
      | undefined;
    if (!product) {
      return failure(404, 'PRODUCT_NOT_FOUND', 'Product not found');
    }

    expireOverdueOrdersInTx(db, nowMs, { productId });

    const active = db.prepare(
      "SELECT id FROM orders WHERE user_id = ? AND product_id = ? AND status IN ('pending_payment', 'paid') LIMIT 1",
    ).get(userId, productId);
    if (active) {
      return failure(409, 'ALREADY_PURCHASED', 'User already has an active order for this product');
    }

    const stockUpdate = db.prepare(
      'UPDATE products SET available_stock = available_stock - ? WHERE id = ? AND available_stock >= ?',
    ).run(quantity, productId, quantity);
    if (Number(stockUpdate.changes) !== 1) {
      return failure(409, 'OUT_OF_STOCK', 'Not enough stock');
    }

    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const inserted = db.prepare(
      `INSERT INTO orders (user_id, product_id, quantity, status, idempotency_key, created_at, expires_at, version)
       VALUES (?, ?, ?, 'pending_payment', ?, ?, ?, 0)`,
    ).run(userId, productId, quantity, idempotencyKey, nowIso, expiresAt);
    const orderId = Number(inserted.lastInsertRowid);

    db.prepare(
      `INSERT INTO idempotency_keys (key, user_id, product_id, request_hash, order_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(idempotencyKey, userId, productId, requestHash, orderId, nowIso);
    db.prepare(
      "INSERT INTO stock_ledger (order_id, product_id, delta, reason, created_at) VALUES (?, ?, ?, 'reserve', ?)",
    ).run(orderId, productId, -quantity, nowIso);
    db.prepare(
      `INSERT INTO audit_log (action, order_id, product_id, user_id, details, created_at)
       VALUES ('order_created', ?, ?, ?, ?, ?)`,
    ).run(orderId, productId, userId, JSON.stringify({ quantity, idempotencyKey }), nowIso);

    const order = getOrder(db, orderId);
    if (!order) throw new Error('Inserted order is missing');
    return { ok: true, status: 201, order, replayed: false };
  });
}

export function payOrder(db: DatabaseSync, input: PayOrderInput): RouteResult {
  const { userId, orderId } = input;

  return withWriteTransaction(db, () => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const order = getOrder(db, orderId);
    if (!order) return failure(404, 'ORDER_NOT_FOUND', 'Order not found');
    if (order.user_id !== userId) return failure(403, 'FORBIDDEN', 'Order belongs to another user');

    if (order.status === 'paid') {
      return { ok: true, status: 200, order, replayed: true };
    }
    if (order.status === 'expired' || order.status === 'cancelled' || order.status !== 'pending_payment') {
      return failure(409, 'NOT_PAYABLE', 'Order is not payable');
    }

    if (order.expires_at !== null && order.expires_at <= nowIso) {
      expireOverdueOrdersInTx(db, nowMs, { orderId: order.id });
      return failure(409, 'EXPIRED', 'Reservation has expired');
    }

    const updated = db.prepare(
      `UPDATE orders SET status = 'paid', paid_at = ?, version = version + 1
       WHERE id = ? AND status = 'pending_payment' AND (expires_at IS NULL OR expires_at > ?)`,
    ).run(nowIso, order.id, nowIso);
    if (Number(updated.changes) !== 1) {
      const current = getOrder(db, order.id);
      if (current && current.status === 'paid') return { ok: true, status: 200, order: current, replayed: true };
      return failure(409, 'NOT_PAYABLE', 'Order is not payable');
    }
    db.prepare(
      `INSERT INTO audit_log (action, order_id, product_id, user_id, details, created_at)
       VALUES ('order_paid', ?, ?, ?, ?, ?)`,
    ).run(order.id, order.product_id, userId, JSON.stringify({ paidAt: nowIso }), nowIso);
    const paid = getOrder(db, order.id);
    if (!paid) throw new Error('Paid order is missing');
    return { ok: true, status: 200, order: paid, replayed: false };
  });
}

// 遗留订单创建：保留接口，同时使用事务和数据库约束避免并发半成品。
export function createOrder(db: DatabaseSync, input: LegacyOrderInput): OrderRow {
  const { userId, productId, quantity } = input;
  const ttlMs = readTtl(input.ttlMs);

  return withWriteTransaction(db, () => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    if (!Number.isInteger(quantity) || quantity < 1) throw new Error('INVALID_QUANTITY');
    const product = db.prepare('SELECT id FROM products WHERE id = ?').get(productId);
    if (!product) throw new Error('PRODUCT_NOT_FOUND');

    expireOverdueOrdersInTx(db, nowMs, { productId });
    const active = db.prepare(
      "SELECT id FROM orders WHERE user_id = ? AND product_id = ? AND status IN ('pending_payment', 'paid') LIMIT 1",
    ).get(userId, productId);
    if (active) throw new Error('ALREADY_PURCHASED');

    const stockUpdate = db.prepare(
      'UPDATE products SET available_stock = available_stock - ? WHERE id = ? AND available_stock >= ?',
    ).run(quantity, productId, quantity);
    if (Number(stockUpdate.changes) !== 1) throw new Error('OUT_OF_STOCK');

    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const inserted = db.prepare(
      `INSERT INTO orders (user_id, product_id, quantity, status, idempotency_key, created_at, expires_at, version)
       VALUES (?, ?, ?, 'pending_payment', NULL, ?, ?, 0)`,
    ).run(userId, productId, quantity, nowIso, expiresAt);
    const orderId = Number(inserted.lastInsertRowid);
    db.prepare(
      "INSERT INTO stock_ledger (order_id, product_id, delta, reason, created_at) VALUES (?, ?, ?, 'reserve', ?)",
    ).run(orderId, productId, -quantity, nowIso);
    db.prepare(
      `INSERT INTO audit_log (action, order_id, product_id, user_id, details, created_at)
       VALUES ('order_created', ?, ?, ?, ?, ?)`,
    ).run(orderId, productId, userId, JSON.stringify({ quantity, idempotencyKey: null }), nowIso);

    const order = getOrder(db, orderId);
    if (!order) throw new Error('Inserted order is missing');
    return order;
  });
}
