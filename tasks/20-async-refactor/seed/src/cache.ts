import type { DatabaseSync } from 'node:sqlite';
import { getConfig } from './config.ts';
import { logInfo } from './logger.ts';
import { findOrderById, type OrderRow } from './repository.ts';

type CacheEntry = { value: OrderRow; expiresAt: number };

// Baseline: the cache is keyed by order id only and ignores the tenant/user in
// the current request context.
const cache = new Map<number, CacheEntry>();

export function invalidateOrderCache(id?: number): void {
  if (id === undefined) {
    cache.clear();
    return;
  }
  cache.delete(id);
}

export function getCachedOrder(
  db: DatabaseSync,
  id: number,
  cb: (err: Error | null, row?: OrderRow) => void,
): void {
  const hit = cache.get(id);
  if (hit && hit.expiresAt > Date.now()) {
    logInfo('cache.lookup', { orderId: id, hit: true });
    queueMicrotask(() => cb(null, hit.value));
    return;
  }
  logInfo('cache.lookup', { orderId: id, hit: false });
  findOrderById(db, id, (err, row) => {
    if (err) {
      queueMicrotask(() => cb(err));
      return;
    }
    // Baseline writes the cache and logs from a timer that reads global context.
    setTimeout(() => {
      if (row) {
        cache.set(id, { value: row, expiresAt: Date.now() + getConfig().cacheTtlMs });
        logInfo('cache.refresh', { orderId: id });
      }
      cb(null, row);
    }, 5);
  });
}
