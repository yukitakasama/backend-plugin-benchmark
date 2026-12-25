import type { DatabaseSync } from 'node:sqlite';
import { logInfo } from './logger.ts';
import { selectOrderById, type OrderRow } from './orders.ts';

type CacheEntry = { value: OrderRow; expiresAt: number };

const cache = new Map<number, CacheEntry>();
const TTL_MS = 5000;

export function invalidateOrderCache(id?: number): void {
  if (id === undefined) cache.clear();
  else cache.delete(id);
}

export async function getOrderCached(db: DatabaseSync, id: number): Promise<OrderRow | undefined> {
  const hit = cache.get(id);
  if (hit && hit.expiresAt > Date.now()) {
    return hit.value;
  }
  const value = await selectOrderById(db, id);
  setTimeout(() => {
    if (value) cache.set(id, { value, expiresAt: Date.now() + TTL_MS });
    logInfo('cache.refresh', { orderId: id, hit: false });
  }, 1);
  return value;
}
