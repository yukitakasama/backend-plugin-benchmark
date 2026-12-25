import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from './db.ts';
import { withWriteTransaction } from './tx.ts';
import { expireOverdueOrdersInTx } from './expiry.ts';

export function sweepExpiredOrders(db: DatabaseSync, now: number | Date = Date.now()): number {
  const nowMs = now instanceof Date ? now.getTime() : now;
  return withWriteTransaction(db, () => expireOverdueOrdersInTx(db, nowMs));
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
