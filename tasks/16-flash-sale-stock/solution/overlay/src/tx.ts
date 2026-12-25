import type { DatabaseSync } from 'node:sqlite';

const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(waitBuffer, 0, 0, ms);
}

export function isBusyError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(err.message);
}

export interface TransactionOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
}

export function withWriteTransaction<T>(db: DatabaseSync, fn: () => T, options: TransactionOptions = {}): T {
  const maxAttempts = options.maxAttempts ?? 60;
  const baseDelayMs = options.baseDelayMs ?? 2;
  const maxDelayMs = options.maxDelayMs ?? 100;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    let began = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      began = true;
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      if (began) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* transaction may already be rolled back by SQLite */
        }
      }
      if (isBusyError(err) && attempt < maxAttempts - 1) {
        const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(attempt, 6)) + Math.floor(Math.random() * 4);
        sleepSync(delay);
        continue;
      }
      throw err;
    }
  }
  throw new Error('SQLite write transaction failed after retries');
}
