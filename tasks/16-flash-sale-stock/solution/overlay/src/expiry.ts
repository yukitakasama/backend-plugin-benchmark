import type { DatabaseSync } from 'node:sqlite';

interface ExpiredCandidate {
  id: number;
  user_id: string;
  product_id: number;
  quantity: number;
}

export interface ExpiryFilter {
  productId?: number;
  userId?: string;
  orderId?: number;
}

// 必须在调用方已经开启的写事务内执行。
export function expireOverdueOrdersInTx(db: DatabaseSync, nowMs: number = Date.now(), filter: ExpiryFilter = {}): number {
  const nowIso = new Date(nowMs).toISOString();
  let sql = "SELECT id, user_id, product_id, quantity FROM orders WHERE status = 'pending_payment' AND expires_at IS NOT NULL AND expires_at <= ?";
  const params: Array<string | number> = [nowIso];
  if (filter.productId !== undefined) {
    sql += ' AND product_id = ?';
    params.push(filter.productId);
  }
  if (filter.userId !== undefined) {
    sql += ' AND user_id = ?';
    params.push(filter.userId);
  }
  if (filter.orderId !== undefined) {
    sql += ' AND id = ?';
    params.push(filter.orderId);
  }
  sql += ' ORDER BY id';
  const rows = db.prepare(sql).all(...params) as unknown as ExpiredCandidate[];

  const markExpired = db.prepare(
    "UPDATE orders SET status = 'expired', version = version + 1 WHERE id = ? AND status = 'pending_payment'",
  );
  const releaseStock = db.prepare('UPDATE products SET available_stock = available_stock + ? WHERE id = ?');
  const insertLedger = db.prepare(
    "INSERT INTO stock_ledger (order_id, product_id, delta, reason, created_at) VALUES (?, ?, ?, 'release', ?)",
  );
  const insertAudit = db.prepare(
    `INSERT INTO audit_log (action, order_id, product_id, user_id, details, created_at)
     VALUES ('order_expired', ?, ?, ?, ?, ?)`,
  );

  let expired = 0;
  for (const row of rows) {
    const updated = markExpired.run(row.id);
    if (Number(updated.changes) !== 1) continue;
    releaseStock.run(row.quantity, row.product_id);
    insertLedger.run(row.id, row.product_id, row.quantity, nowIso);
    insertAudit.run(row.id, row.product_id, row.user_id, JSON.stringify({ quantity: row.quantity }), nowIso);
    expired += 1;
  }
  return expired;
}
