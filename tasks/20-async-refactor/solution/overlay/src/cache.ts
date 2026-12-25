import type { DatabaseSync } from 'node:sqlite';
import { deliverCallback } from './callback.ts';
import { getConfig } from './config.ts';
import { getCurrentContext } from './context.ts';
import { logInfo } from './logger.ts';
import { findOrderByIdAsync, type OrderRow } from './repository.ts';

type CacheEntry = { value: OrderRow; expiresAt: number };

// Cache entries are scoped by tenant, user and order id.
const cache = new Map<string, CacheEntry>();

function cacheKey(id: number, tenantId: string, userId: string): string {
  return `${tenantId}\u0000${userId}\u0000${id}`;
}

export function invalidateOrderCache(id?: number): void {
  if (id === undefined) {
    cache.clear();
    return;
  }
  const suffix = `\u0000${id}`;
  for (const key of [...cache.keys()]) {
    if (key.endsWith(suffix)) cache.delete(key);
  }
}

export async function getCachedOrderAsync(
  db: DatabaseSync,
  id: number,
): Promise<OrderRow | undefined> {
  const context = getCurrentContext();
  const key = cacheKey(id, context.tenantId, context.userId);
  const hit = cache.get(key);
  if (hit && hit.expiresAt > Date.now()) {
    logInfo('cache.lookup', { orderId: id, hit: true });
    return hit.value;
  }
  if (hit) cache.delete(key);
  logInfo('cache.lookup', { orderId: id, hit: false });
  const row = await findOrderByIdAsync(db, id);
  if (!row) return undefined;
  if (row.tenant_id !== context.tenantId || row.user_id !== context.userId) {
    return undefined;
  }
  cache.set(key, {
    value: row,
    expiresAt: Date.now() + getConfig().cacheTtlMs,
  });
  // The refresh log is emitted from a timer that must retain the caller's
  // request context. AsyncLocalStorage propagates the store into setTimeout.
  setTimeout(() => {
    logInfo('cache.refresh', { orderId: id });
  }, 5);
  return row;
}

export function getCachedOrder(
  db: DatabaseSync,
  id: number,
  cb: (err: Error | null, row?: OrderRow) => void,
): void {
  deliverCallback(cb, getCachedOrderAsync(db, id));
}
