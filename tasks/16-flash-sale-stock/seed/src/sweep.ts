import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from './db.ts';

interface ExpiredOrderRow {
  id: number;
  product_id: number;
  quantity: number;
}

// 基线示例实现：逐条更新，没有事务保护，多 worker 并发时可能重复回补。
export function sweepExpiredOrders(db: DatabaseSync, now: number | Date = Date.now()): number {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const nowIso = new Date(nowMs).toISOString();
  const rows = db.prepare(
    "SELECT id, product_id, quantity FROM orders WHERE status = 'pending_payment' AND expires_at IS NOT NULL AND expires_at <= ? ORDER BY id",
  ).all(nowIso) as unknown as ExpiredOrderRow[];
  let swept = 0;
  for (const row of rows) {
    db.prepare("UPDATE orders SET status = 'expired', version = version + 1 WHERE id = ?").run(row.id);
    db.prepare('UPDATE products SET available_stock = available_stock + ? WHERE id = ?').run(row.quantity, row.product_id);
    db.prepare(
      `INSERT INTO stock_ledger (order_id, product_id, delta, reason, created_at) VALUES (?, ?, ?, 'release', ?)`,
    ).run(row.id, row.product_id, row.quantity, nowIso);
    db.prepare(
      `INSERT INTO audit_log (action, order_id, product_id, user_id, details, created_at) VALUES ('order_expired', ?, ?, NULL, ?, ?)`,
    ).run(row.id, row.product_id, JSON.stringify({ quantity: row.quantity }), nowIso);
    swept += 1;
  }
  return swept;
}

function isMain(): boolean {
  const entry = process.argv[1];
  return Boolean(entry) && import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

function runCli(): void {
  const db = openDb();
  migrate(db);
  const once = process.argv.includes('--once');
  const intervalMs = Math.max(10, Number(process.env.SWEEP_INTERVAL_MS || 5000));
  const onceRun = (): void => {
    const count = sweepExpiredOrders(db);
    console.log(JSON.stringify({ swept: count, once }));
  };
  if (once) {
    onceRun();
    db.close();
    return;
  }
  onceRun();
  const timer = setInterval(onceRun, intervalMs);
  const stop = (): void => {
    clearInterval(timer);
    try { db.close(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

if (isMain()) {
  runCli();
}
