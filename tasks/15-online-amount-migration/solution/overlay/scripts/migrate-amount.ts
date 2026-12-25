import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

type ColumnInfo = { name: string; notnull: number };

const INDEX_NAME = 'idx_orders_status_amount_cents';

const SYNC_TRIGGER_NAMES = [
  'trg_orders_sync_amount_cents_ai',
  'trg_orders_sync_amount_ai',
  'trg_orders_sync_amount_cents_au',
  'trg_orders_sync_amount_au',
];

const TRIGGER_SQL = [
  `CREATE TRIGGER IF NOT EXISTS trg_orders_sync_amount_cents_ai
   AFTER INSERT ON orders
   WHEN NEW.amount IS NOT NULL AND (
     NEW.amount_cents IS NULL
     OR NEW.amount_cents != CAST(round(NEW.amount * 100) AS INTEGER)
     OR NEW.amount != NEW.amount_cents / 100.0
   )
   BEGIN
     UPDATE orders SET amount_cents = CAST(round(NEW.amount * 100) AS INTEGER) WHERE id = NEW.id;
     UPDATE orders SET amount = amount_cents / 100.0 WHERE id = NEW.id;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_orders_sync_amount_ai
   AFTER INSERT ON orders
   WHEN NEW.amount IS NULL AND NEW.amount_cents IS NOT NULL
   BEGIN
     UPDATE orders SET amount = NEW.amount_cents / 100.0 WHERE id = NEW.id;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_orders_sync_amount_cents_au
   AFTER UPDATE OF amount ON orders
   WHEN NEW.amount IS NOT NULL AND (
     NEW.amount_cents IS NULL
     OR NEW.amount_cents != CAST(round(NEW.amount * 100) AS INTEGER)
     OR NEW.amount != NEW.amount_cents / 100.0
   )
   BEGIN
     UPDATE orders SET amount_cents = CAST(round(NEW.amount * 100) AS INTEGER) WHERE id = NEW.id;
     UPDATE orders SET amount = amount_cents / 100.0 WHERE id = NEW.id;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_orders_sync_amount_au
   AFTER UPDATE OF amount_cents ON orders
   WHEN NEW.amount_cents IS NOT NULL AND (
     NEW.amount IS NULL
     OR NEW.amount != NEW.amount_cents / 100.0
     OR NEW.amount_cents != CAST(round(NEW.amount * 100) AS INTEGER)
   )
   BEGIN
     UPDATE orders SET amount = NEW.amount_cents / 100.0 WHERE id = NEW.id;
   END`,
];

type BadRow = {
  id: number;
  amount: number | null;
  amount_cents: number | null;
  expectedCents: number | null;
  reason: string;
};

function parseArgs(argv: string[]): { command: string; batch: number; sleepMs: number } {
  const command = argv[0] ?? '';
  let batch = 100;
  let sleepMs = 0;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg.startsWith('--batch=')) batch = Number(arg.slice('--batch='.length));
    else if (arg === '--batch' && i + 1 < argv.length) batch = Number(argv[++i]);
    else if (arg.startsWith('--sleep-ms=')) sleepMs = Number(arg.slice('--sleep-ms='.length));
    else if (arg === '--sleep-ms' && i + 1 < argv.length) sleepMs = Number(argv[++i]);
    else throw new Error(`unknown argument: ${arg}`);
  }
  if (!Number.isInteger(batch) || batch <= 0) throw new Error('invalid --batch, must be a positive integer');
  if (!Number.isFinite(sleepMs) || sleepMs < 0) throw new Error('invalid --sleep-ms, must be a non-negative number');
  return { command, batch, sleepMs };
}

function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  try {
    db.exec('PRAGMA journal_mode = WAL');
  } catch {
    /* keep default journal mode when another connection is busy */
  }
  return db;
}

function tableInfo(db: DatabaseSync, table: string): ColumnInfo[] {
  return db.prepare(`PRAGMA table_info(${table})`).all() as unknown as ColumnInfo[];
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return tableInfo(db, table).some((col) => col.name === column);
}

function indexColumns(db: DatabaseSync, indexName: string): string[] {
  const rows = db.prepare(`PRAGMA index_info(${indexName})`).all() as unknown as { name: string }[];
  return rows.map((row) => row.name);
}

function dropSyncTriggers(db: DatabaseSync): void {
  for (const name of SYNC_TRIGGER_NAMES) {
    db.exec(`DROP TRIGGER IF EXISTS ${name}`);
  }
}

function createSyncTriggers(db: DatabaseSync): void {
  for (const sql of TRIGGER_SQL) db.exec(sql);
}

function expand(db: DatabaseSync): { added: boolean; rebuiltAmountNullable: boolean } {
  db.exec('BEGIN IMMEDIATE');
  try {
    const info = tableInfo(db, 'orders');
    if (info.length === 0) throw new Error('table orders does not exist');
    const hasCents = info.some((col) => col.name === 'amount_cents');
    let rebuilt = false;
    if (!hasCents) {
      dropSyncTriggers(db);
      db.exec('ALTER TABLE orders RENAME TO orders__expand_old');
      db.exec(`CREATE TABLE orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        status TEXT NOT NULL DEFAULT 'pending',
        amount REAL,
        created_at TEXT NOT NULL,
        amount_cents INTEGER
      )`);
      db.exec(`INSERT INTO orders (id, status, amount, created_at, amount_cents)
        SELECT id, status, amount, created_at, NULL FROM orders__expand_old`);
      db.exec('DROP TABLE orders__expand_old');
      rebuilt = true;
    }
    createSyncTriggers(db);
    db.exec('COMMIT');
    return { added: !hasCents, rebuiltAmountNullable: rebuilt };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}

function countMissingCents(db: DatabaseSync): number {
  const row = db
    .prepare('SELECT COUNT(*) AS c FROM orders WHERE amount_cents IS NULL')
    .get() as unknown as { c: number };
  return Number(row.c);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function backfill(
  db: DatabaseSync,
  batch: number,
  sleepMs: number,
): Promise<{ processed: number; remaining: number; batches: number }> {
  if (!hasColumn(db, 'orders', 'amount_cents')) {
    throw new Error('amount_cents column missing; run expand first');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS migration_checkpoints (
      name TEXT PRIMARY KEY,
      last_id INTEGER NOT NULL DEFAULT 0,
      processed_total INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    )
  `);

  let processed = 0;
  let batches = 0;

  while (true) {
    const rows = db
      .prepare('SELECT id FROM orders WHERE amount_cents IS NULL ORDER BY id LIMIT ?')
      .all(batch) as unknown as { id: number }[];
    if (rows.length === 0) break;
    const ids = rows.map((row) => row.id);
    const placeholders = ids.map(() => '?').join(',');
    const lastId = ids[ids.length - 1] as number;
    db.exec('BEGIN IMMEDIATE');
    let changes = 0;
    try {
      const result = db
        .prepare(`UPDATE orders SET amount_cents = CAST(round(amount * 100) AS INTEGER)
          WHERE id IN (${placeholders}) AND amount_cents IS NULL`)
        .run(...ids);
      changes = Number(result.changes);
      db.prepare(`
        INSERT INTO migration_checkpoints (name, last_id, processed_total, updated_at)
        VALUES ('backfill', ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          last_id = excluded.last_id,
          processed_total = migration_checkpoints.processed_total + excluded.processed_total,
          updated_at = excluded.updated_at
      `).run(lastId, changes, new Date().toISOString());
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
    processed += changes;
    batches += 1;
    if (sleepMs > 0) {
      const more = db
        .prepare('SELECT 1 AS one FROM orders WHERE amount_cents IS NULL LIMIT 1')
        .get();
      if (more) await sleep(sleepMs);
    }
  }

  return { processed, remaining: countMissingCents(db), batches };
}

const BAD_WHERE = `amount_cents IS NULL
  OR amount_cents < 0
  OR amount IS NULL
  OR amount_cents != CAST(round(amount * 100) AS INTEGER)`;

function findBadRows(db: DatabaseSync, limit = 20): { total: number; samples: BadRow[] } {
  const totalRow = db
    .prepare(`SELECT COUNT(*) AS c FROM orders WHERE ${BAD_WHERE}`)
    .get() as unknown as { c: number };
  const rows = db
    .prepare(`SELECT id, amount, amount_cents FROM orders WHERE ${BAD_WHERE} ORDER BY id LIMIT ?`)
    .all(limit) as unknown as { id: number; amount: number | null; amount_cents: number | null }[];
  const samples: BadRow[] = rows.map((row) => {
    let reason = 'mismatch';
    if (row.amount_cents === null || row.amount_cents === undefined) reason = 'amount_cents is null';
    else if (row.amount === null || row.amount === undefined) reason = 'amount is null';
    else if (row.amount_cents < 0) reason = 'amount_cents is negative';
    return {
      id: row.id,
      amount: row.amount,
      amount_cents: row.amount_cents,
      expectedCents: row.amount === null || row.amount === undefined ? null : Math.round(row.amount * 100),
      reason,
    };
  });
  return { total: Number(totalRow.c), samples };
}

function verify(db: DatabaseSync): { ok: boolean; mismatches: number; samples: BadRow[] } {
  if (!hasColumn(db, 'orders', 'amount_cents')) {
    return {
      ok: false,
      mismatches: 0,
      samples: [
        { id: -1, amount: null, amount_cents: null, expectedCents: null, reason: 'amount_cents column missing' },
      ],
    };
  }
  const { total, samples } = findBadRows(db, 20);
  return { ok: total === 0, mismatches: total, samples };
}

function contract(db: DatabaseSync): { ok: boolean; error?: string; mismatches?: number; warnings?: string[] } {
  if (!hasColumn(db, 'orders', 'amount_cents')) {
    return { ok: false, error: 'amount_cents column missing; run expand and backfill first' };
  }
  const bad = findBadRows(db, 20);
  if (bad.total > 0) {
    return { ok: false, error: 'verify failed: rows need backfill or have mismatched amounts', mismatches: bad.total };
  }

  const info = tableInfo(db, 'orders');
  const centsColumn = info.find((col) => col.name === 'amount_cents');
  const currentIndexes = db.prepare(`PRAGMA index_list('orders')`).all() as unknown as { name: string }[];
  const indexPresent = currentIndexes.some((idx) => idx.name === INDEX_NAME);
  let indexMatches = false;
  if (indexPresent) {
    const cols = indexColumns(db, INDEX_NAME);
    indexMatches = cols.length === 2 && cols[0] === 'status' && cols[1] === 'amount_cents';
  }

  if (centsColumn?.notnull === 1 && indexMatches) {
    db.exec('BEGIN IMMEDIATE');
    try {
      createSyncTriggers(db);
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw err;
    }
    return { ok: true, warnings: ['already contracted; ensured sync triggers'] };
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    dropSyncTriggers(db);
    db.exec('ALTER TABLE orders RENAME TO orders__contract_old');
    db.exec(`CREATE TABLE orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL DEFAULT 'pending',
      amount REAL,
      amount_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`);
    db.exec(`INSERT INTO orders (id, status, amount, amount_cents, created_at)
      SELECT id, status, amount, amount_cents, created_at FROM orders__contract_old`);
    db.exec('DROP TABLE orders__contract_old');
    db.exec(`CREATE INDEX ${INDEX_NAME} ON orders(status, amount_cents)`);
    createSyncTriggers(db);
    db.exec('COMMIT');
    return { ok: true };
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}

async function main(): Promise<number> {
  let parsed: { command: string; batch: number; sleepMs: number };
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.log(JSON.stringify({ command: process.argv[2] ?? 'unknown', ok: false, error: err instanceof Error ? err.message : String(err) }));
    return 2;
  }
  const { command, batch, sleepMs } = parsed;
  if (!['expand', 'backfill', 'verify', 'contract'].includes(command)) {
    console.log(JSON.stringify({ command: command || 'unknown', ok: false, error: 'usage: migrate-amount.ts <expand|backfill|verify|contract> [--batch=N] [--sleep-ms=M]' }));
    return 2;
  }
  const dbPath = process.env.DB_PATH || './data/orders.sqlite';
  let db: DatabaseSync | undefined;
  try {
    db = openDatabase(dbPath);
    if (command === 'expand') {
      const result = expand(db);
      console.log(JSON.stringify({ command: 'expand', ok: true, ...result }));
      return 0;
    }
    if (command === 'backfill') {
      const result = await backfill(db, batch, sleepMs);
      console.log(JSON.stringify({ command: 'backfill', ok: true, ...result }));
      return 0;
    }
    if (command === 'verify') {
      const result = verify(db);
      console.log(JSON.stringify({ command: 'verify', ...result }));
      return result.ok ? 0 : 1;
    }
    const result = contract(db);
    console.log(JSON.stringify({ command: 'contract', ...result }));
    return result.ok ? 0 : 1;
  } catch (err) {
    console.log(JSON.stringify({ command, ok: false, error: err instanceof Error ? err.message : String(err) }));
    return 1;
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore */
    }
  }
}

const exitCode = await main();
process.exit(exitCode);
