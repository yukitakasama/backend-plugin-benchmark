import type { DatabaseSync } from 'node:sqlite';
import { withWriteTransaction } from './tx.ts';
import { expireOverdueOrdersInTx } from './expiry.ts';

export interface ReconcileIssue {
  type: string;
  productId?: number;
  orderId?: number;
  quantity?: number;
  expected?: number;
  actual?: number;
  expiresAt?: string;
  activeQuantity?: number;
}

export interface ReconcileReport {
  ok: boolean;
  fixed: number;
  issues: ReconcileIssue[];
}

interface ProductRow {
  id: number;
  initial_stock: number;
  available_stock: number;
}

interface StaleRow {
  id: number;
  product_id: number;
  quantity: number;
  expires_at: string;
}

function activeQuantityFor(db: DatabaseSync, productId: number, nowIso: string): number {
  const row = db.prepare(
    `SELECT COALESCE(SUM(quantity), 0) AS quantity FROM orders
     WHERE product_id = ? AND (status = 'paid' OR (status = 'pending_payment' AND (expires_at IS NULL OR expires_at > ?)))`,
  ).get(productId, nowIso) as unknown as { quantity: number };
  return Number(row.quantity);
}

function detectIssues(db: DatabaseSync, nowIso: string): ReconcileIssue[] {
  const issues: ReconcileIssue[] = [];
  const stale = db.prepare(
    `SELECT id, product_id, quantity, expires_at FROM orders
     WHERE status = 'pending_payment' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY id`,
  ).all(nowIso) as unknown as StaleRow[];
  for (const row of stale) {
    issues.push({
      type: 'STALE_RESERVATION',
      orderId: row.id,
      productId: row.product_id,
      quantity: row.quantity,
      expiresAt: row.expires_at,
    });
  }

  const products = db.prepare('SELECT id, initial_stock, available_stock FROM products ORDER BY id').all() as unknown as ProductRow[];
  for (const product of products) {
    const active = activeQuantityFor(db, product.id, nowIso);
    const expected = product.initial_stock - active;
    if (product.available_stock < 0) {
      issues.push({ type: 'NEGATIVE_STOCK', productId: product.id, actual: product.available_stock });
    }
    if (expected < 0) {
      issues.push({ type: 'OVERSOLD', productId: product.id, expected, actual: product.available_stock, activeQuantity: active });
    } else if (product.available_stock !== expected) {
      issues.push({ type: 'STOCK_MISMATCH', productId: product.id, expected, actual: product.available_stock });
    }
  }
  return issues;
}

export function reconcileStock(db: DatabaseSync, options: { fix?: boolean; now?: number } = {}): ReconcileReport {
  const fix = options.fix === true;
  const nowMs = options.now ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return withWriteTransaction(db, () => {
    let fixed = 0;
    if (fix) {
      fixed += expireOverdueOrdersInTx(db, nowMs);
      const products = db.prepare('SELECT id, initial_stock, available_stock FROM products ORDER BY id').all() as unknown as ProductRow[];
      for (const product of products) {
        const active = activeQuantityFor(db, product.id, nowIso);
        const expected = product.initial_stock - active;
        if (expected < 0) continue;
        if (product.available_stock === expected) continue;
        const delta = expected - product.available_stock;
        db.prepare('UPDATE products SET available_stock = ? WHERE id = ?').run(expected, product.id);
        db.prepare(
          "INSERT INTO stock_ledger (order_id, product_id, delta, reason, created_at) VALUES (NULL, ?, ?, 'reconcile', ?)",
        ).run(product.id, delta, nowIso);
        db.prepare(
          `INSERT INTO audit_log (action, order_id, product_id, user_id, details, created_at)
           VALUES ('stock_reconciled', NULL, ?, NULL, ?, ?)`,
        ).run(product.id, JSON.stringify({ from: product.available_stock, to: expected, delta }), nowIso);
        fixed += 1;
      }
    }

    const issues = detectIssues(db, nowIso);
    return { ok: issues.length === 0, fixed, issues };
  });
}
