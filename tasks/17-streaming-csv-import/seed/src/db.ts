import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openDb(dbPath: string = process.env.DB_PATH || path.join(process.cwd(), 'data', 'app.sqlite')): DatabaseSync {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 10000');
  db.exec('PRAGMA synchronous = NORMAL');
  return db;
}

export function migrate(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS imports (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      file_name TEXT NOT NULL,
      file_path TEXT NOT NULL,
      total_bytes INTEGER NOT NULL,
      bytes_read INTEGER NOT NULL DEFAULT 0,
      records_read INTEGER NOT NULL DEFAULT 0,
      success_count INTEGER NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      next_byte_offset INTEGER NOT NULL DEFAULT 0,
      next_line_no INTEGER NOT NULL DEFAULT 1,
      file_mtime_ms INTEGER NOT NULL DEFAULT 0,
      owner_pid INTEGER,
      lease_expires_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS import_errors (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_id TEXT NOT NULL,
      record_no INTEGER NOT NULL,
      line_no INTEGER NOT NULL,
      reason TEXT NOT NULL,
      raw_excerpt TEXT NOT NULL,
      UNIQUE (import_id, record_no)
    );
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_imports_path_status ON imports(file_path, status)');
}
