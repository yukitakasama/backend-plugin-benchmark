import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const traceFile = process.env.BENCH_SQL_TRACE_FILE;
const append = (entry) => {
  if (!traceFile) return;
  try {
    fs.appendFileSync(traceFile, JSON.stringify({ ...entry, pid: process.pid, t: Date.now() }) + '\n');
  } catch { /* tracing must never break the application */ }
};

const originalPrepare = DatabaseSync.prototype.prepare;
const originalExec = DatabaseSync.prototype.exec;
const originalClose = DatabaseSync.prototype.close;

DatabaseSync.prototype.prepare = function prepare(sql) {
  append({ kind: 'prepare', sql: String(sql) });
  return originalPrepare.call(this, sql);
};

DatabaseSync.prototype.exec = function exec(sql) {
  append({ kind: 'exec', sql: String(sql) });
  return originalExec.call(this, sql);
};

DatabaseSync.prototype.close = function close() {
  append({ kind: 'close', sql: '' });
  return originalClose.call(this);
};