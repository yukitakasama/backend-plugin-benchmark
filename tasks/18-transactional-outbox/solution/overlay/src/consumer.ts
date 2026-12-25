import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { openDb, migrate } from './db.ts';

function numEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'app.sqlite');
const queueDir = process.env.QUEUE_DIR || path.join(process.cwd(), 'var', 'queue');
const deadDir = path.join(queueDir, 'dead');
const pollMs = numEnv('CONSUMER_POLL_MS', 200, 10);
const maxAttempts = numEnv('CONSUMER_MAX_ATTEMPTS', 5, 1);
const retryBaseMs = numEnv('CONSUMER_RETRY_BASE_MS', 200, 1);
const consumerGroup = process.env.CONSUMER_GROUP || 'notify';

const db = openDb(dbPath);
migrate(db);

interface RetryState {
  attempts: number;
  nextAt: number;
}

const retryState = new Map<string, RetryState>();
let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function moveToDead(name: string, raw: string, attempts: number, lastError: string): Promise<void> {
  const sourcePath = path.join(queueDir, name);
  try {
    await fsp.access(sourcePath);
  } catch {
    return;
  }
  let message: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('message is not an object');
    message = parsed as Record<string, unknown>;
  } catch {
    message = { raw };
  }
  const deadMessage = { ...message, attempts, lastError, deadAt: new Date().toISOString() };
  await fsp.mkdir(deadDir, { recursive: true });
  const tmpPath = path.join(deadDir, `.tmp-${name}-${process.pid}-${crypto.randomBytes(4).toString('hex')}.json`);
  const finalPath = path.join(deadDir, name);
  const handle = await fsp.open(tmpPath, 'w');
  try {
    await handle.writeFile(JSON.stringify(deadMessage), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fsp.rename(tmpPath, finalPath);
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  try {
    await fsp.rm(sourcePath, { force: true });
  } catch { /* best effort; the dead letter is already durable */ }
}

async function processFile(name: string): Promise<void> {
  const filePath = path.join(queueDir, name);
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      retryState.delete(name);
      return;
    }
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('message is not a JSON object');
    const message = parsed as Record<string, unknown>;
    const eventId = typeof message.eventId === 'string' && message.eventId.length > 0 ? message.eventId : null;
    if (!eventId) throw new Error('message missing eventId');
    const eventType = typeof message.eventType === 'string' ? message.eventType : '';
    const orderId = Number(message.orderId);
    const version = Number(message.version);
    if (!Number.isInteger(orderId) || !Number.isFinite(version)) throw new Error('message missing orderId or version');
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.prepare('SELECT 1 AS present FROM processed_events WHERE event_id = ? AND consumer_group = ?').get(eventId, consumerGroup);
      if (!existing) {
        const ts = new Date().toISOString();
        db.prepare('INSERT INTO processed_events (event_id, consumer_group, processed_at) VALUES (?, ?, ?)').run(eventId, consumerGroup, ts);
        if (eventType === 'order.paid' || eventType === 'order.fulfilled') {
          const status = eventType === 'order.paid' ? 'paid' : 'fulfilled';
          db.prepare(`
            INSERT INTO order_projection (order_id, status, version, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(order_id) DO UPDATE SET
              status = excluded.status,
              version = excluded.version,
              updated_at = excluded.updated_at
            WHERE excluded.version > order_projection.version
          `).run(orderId, status, version, ts);
          const notificationText = eventType === 'order.paid' ? `Order ${orderId} paid` : `Order ${orderId} fulfilled`;
          // event_id 全表唯一：不同 consumer_group 也处理同一事件时不再重复插入，但事务仍成功。
          db.prepare(`
            INSERT INTO notifications (order_id, event_id, message, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(event_id) DO NOTHING
          `).run(orderId, eventId, notificationText, ts);
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    try {
      await fsp.rm(filePath, { force: true });
    } catch { /* next poll will see processed event and ack again */ }
    retryState.delete(name);
  } catch (err) {
    const previous = retryState.get(name);
    const attempts = (previous?.attempts ?? 0) + 1;
    const lastError = errorMessage(err);
    if (attempts >= maxAttempts) {
      try {
        await moveToDead(name, raw, attempts, lastError);
      } catch (deadErr) {
        console.error(`consumer dead-letter failed: ${errorMessage(deadErr)}`);
        const delay = retryBaseMs * (2 ** (attempts - 1));
        retryState.set(name, { attempts, nextAt: Date.now() + delay });
        return;
      }
      retryState.delete(name);
    } else {
      const delay = retryBaseMs * (2 ** (attempts - 1));
      retryState.set(name, { attempts, nextAt: Date.now() + delay });
    }
  }
}

async function main(): Promise<void> {
  try {
    await fsp.mkdir(queueDir, { recursive: true });
  } catch (err) {
    console.error(`consumer queue dir error: ${errorMessage(err)}`);
  }
  while (!stopping) {
    let didWork = false;
    try {
      const entries = await fsp.readdir(queueDir, { withFileTypes: true });
      const names = entries
        .filter((entry) => entry.isFile() && entry.name.endsWith('.json') && !entry.name.startsWith('.'))
        .map((entry) => entry.name)
        .sort();
      const now = Date.now();
      for (const name of names) {
        if (stopping) break;
        const state = retryState.get(name);
        if (state && state.nextAt > now) continue;
        await processFile(name);
        didWork = true;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`consumer error: ${errorMessage(err)}`);
      }
      await sleep(pollMs);
      continue;
    }
    if (didWork && !stopping) continue;
    await sleep(pollMs);
  }
  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
