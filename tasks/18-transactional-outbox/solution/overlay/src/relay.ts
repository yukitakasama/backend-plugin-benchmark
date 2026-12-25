import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { openDb, migrate } from './db.ts';

interface OutboxRow {
  id: number;
  event_id: string;
  event_type: string;
  order_id: number;
  version: number;
  payload_json: string;
  occurred_at: string;
  status: string;
  attempts: number;
  available_at: string;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function numEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) return fallback;
  return Math.floor(value);
}

const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'app.sqlite');
const queueDir = process.env.QUEUE_DIR || path.join(process.cwd(), 'var', 'queue');
const pollMs = numEnv('OUTBOX_POLL_MS', 200, 10);
const leaseMs = numEnv('OUTBOX_LEASE_MS', 30000, 50);
const maxAttempts = numEnv('OUTBOX_MAX_ATTEMPTS', 5, 1);
const retryBaseMs = numEnv('OUTBOX_RETRY_BASE_MS', 200, 1);
const workerId = `relay-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;

const db = openDb(dbPath);
migrate(db);

let stopping = false;
process.on('SIGTERM', () => { stopping = true; });
process.on('SIGINT', () => { stopping = true; });

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function claimNext(): OutboxRow | null {
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare(`
      SELECT id, event_id, event_type, order_id, version, payload_json, occurred_at, status, attempts, available_at, last_error, created_at, updated_at
      FROM outbox
      WHERE status = 'pending' AND available_at <= ? AND (lease_until IS NULL OR lease_until <= ?)
      ORDER BY id ASC LIMIT 1
    `).get(now, now) as unknown as OutboxRow | undefined;
    if (!row) {
      db.exec('COMMIT');
      return null;
    }
    const leaseUntil = new Date(Date.now() + leaseMs).toISOString();
    db.prepare(`UPDATE outbox SET claimed_by = ?, lease_until = ?, updated_at = ? WHERE id = ? AND status = 'pending'`).run(workerId, leaseUntil, now, row.id);
    db.exec('COMMIT');
    return row;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function markSent(id: number): void {
  const now = nowIso();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE outbox SET status = 'sent', claimed_by = NULL, lease_until = NULL, last_error = NULL, updated_at = ? WHERE id = ? AND status = 'pending'`).run(now, id);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

function releaseForRetry(id: number, error: unknown, incrementAttempts: boolean): void {
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  const message = error instanceof Error ? error.message : String(error);
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare("SELECT attempts FROM outbox WHERE id = ? AND status = 'pending'").get(id) as unknown as { attempts: number } | undefined;
    if (!row) {
      db.exec('COMMIT');
      return;
    }
    let attempts = row.attempts;
    if (incrementAttempts) attempts += 1;
    if (incrementAttempts && attempts >= maxAttempts) {
      db.prepare(`UPDATE outbox SET status = 'dead', attempts = ?, last_error = ?, claimed_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(attempts, message, now, id);
    } else {
      const delay = incrementAttempts ? retryBaseMs * (2 ** Math.max(0, attempts - 1)) : retryBaseMs;
      const availableAt = new Date(nowMs + delay).toISOString();
      db.prepare(`UPDATE outbox SET attempts = ?, last_error = ?, available_at = ?, claimed_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ?`).run(attempts, message, availableAt, now, id);
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

async function publishMessage(message: Record<string, unknown>, deliveryId: string): Promise<void> {
  await fsp.mkdir(queueDir, { recursive: true });
  const tmpPath = path.join(queueDir, `.tmp-${deliveryId}.json`);
  const finalPath = path.join(queueDir, `${deliveryId}.json`);
  const handle = await fsp.open(tmpPath, 'w');
  try {
    await handle.writeFile(JSON.stringify(message), 'utf8');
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
    const dirHandle = await fsp.open(queueDir, 'r');
    try { await dirHandle.sync(); } finally { await dirHandle.close(); }
  } catch { /* best effort directory sync */ }
}

async function cycle(): Promise<boolean> {
  const row = claimNext();
  if (!row) return false;
  const deliveryId = crypto.randomUUID();
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch (err) {
    releaseForRetry(row.id, err, true);
    return true;
  }
  const message = {
    eventId: row.event_id,
    eventType: row.event_type,
    orderId: row.order_id,
    version: row.version,
    occurredAt: row.occurred_at,
    payload,
    deliveryId,
  };
  try {
    await publishMessage(message, deliveryId);
  } catch (err) {
    try { releaseForRetry(row.id, err, true); } catch (releaseErr) { console.error('relay release failed:', releaseErr); }
    return true;
  }
  try {
    markSent(row.id);
  } catch (err) {
    try { releaseForRetry(row.id, err, false); } catch (releaseErr) { console.error('relay release failed:', releaseErr); }
  }
  return true;
}

async function main(): Promise<void> {
  while (!stopping) {
    try {
      const didWork = await cycle();
      if (didWork) continue;
      await sleep(pollMs);
    } catch (err) {
      console.error(`relay error: ${err instanceof Error ? err.message : String(err)}`);
      await sleep(pollMs);
    }
  }
  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
