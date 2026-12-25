import path from 'node:path';
import { openDb, migrate } from '../src/db.ts';

const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'app.sqlite');
const db = openDb(dbPath);
migrate(db);

const args = process.argv.slice(2);
const idArg = args[0];
const now = new Date().toISOString();

if (idArg !== undefined) {
  if (!/^\d+$/.test(idArg)) {
    console.error('Usage: npm run outbox:requeue-dead [-- <outboxId>]');
    process.exit(2);
  }
  const id = Number(idArg);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db.prepare(`UPDATE outbox SET status = 'pending', attempts = 0, last_error = NULL, available_at = ?, claimed_by = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND status = 'dead'`).run(now, now, id);
    db.exec('COMMIT');
    console.log(JSON.stringify({ requeued: Number(result.changes) }));
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
} else {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db.prepare(`UPDATE outbox SET status = 'pending', attempts = 0, last_error = NULL, available_at = ?, claimed_by = NULL, lease_until = NULL, updated_at = ? WHERE status = 'dead'`).run(now, now);
    db.exec('COMMIT');
    console.log(JSON.stringify({ requeued: Number(result.changes) }));
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}
db.close();
