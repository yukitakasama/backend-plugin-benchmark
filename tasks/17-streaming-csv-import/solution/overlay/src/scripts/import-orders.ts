import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openDb, migrate } from '../db.ts';
import type { DatabaseSync } from 'node:sqlite';

const HEADER = 'order_id,user_id,amount_cents,currency,status,created_at';
const MAX_LINE_BYTES = 65536;
const MAX_EXCERPT_CHARS = 200;
const MAX_PREFIX_BYTES = 800;

interface ParsedOrder {
  orderId: string;
  userId: string;
  amountCents: number;
  currency: string;
  status: string;
  createdAt: string;
}

interface OrderItem {
  kind: 'order';
  recordNo: number;
  lineNo: number;
  orderId: string;
  userId: string;
  amountCents: number;
  currency: string;
  status: string;
  createdAt: string;
  excerpt: string;
}

interface ErrorItem {
  kind: 'error';
  recordNo: number;
  lineNo: number;
  reason: string;
  excerpt: string;
}

type BatchItem = OrderItem | ErrorItem;

interface ImportRow {
  id: string;
  status: string;
  file_path: string;
  total_bytes: number;
  bytes_read: number;
  records_read: number;
  success_count: number;
  error_count: number;
  next_byte_offset: number;
  next_line_no: number;
  file_mtime_ms: number;
  lease_expires_at: number | null;
}

function parseCli(argv: string[]): { file: string; importId: string | null; resume: boolean } {
  let file: string | null = null;
  let importId: string | null = null;
  let resume = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--resume') {
      resume = true;
    } else if (arg.startsWith('--import-id=')) {
      importId = arg.slice('--import-id='.length);
    } else if (arg === '--import-id') {
      i += 1;
      importId = argv[i] ?? null;
    } else if (arg.startsWith('--')) {
      throw new Error(`IMPORT_FAILED: unknown option ${arg}`);
    } else if (file === null) {
      file = arg;
    } else {
      throw new Error('IMPORT_FAILED: multiple input files');
    }
  }
  if (file === null) throw new Error('IMPORT_FAILED: missing file argument');
  if (resume && !importId) throw new Error('IMPORT_FAILED: --resume requires --import-id=<id>');
  if (!resume && importId) throw new Error('IMPORT_FAILED: --import-id is only valid with --resume');
  return { file, importId, resume };
}

function envInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`IMPORT_FAILED: invalid ${name}`);
  return value;
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
    throw err;
  }
}

function parseCsvLine(line: string): { fields: string[]; error: string | null } {
  const fields: string[] = [];
  let i = 0;
  while (true) {
    if (i < line.length && line[i] === '"') {
      i += 1;
      let value = '';
      let closed = false;
      while (i < line.length) {
        const ch = line[i];
        if (ch === '"') {
          if (i + 1 < line.length && line[i + 1] === '"') {
            value += '"';
            i += 2;
          } else {
            i += 1;
            closed = true;
            break;
          }
        } else {
          value += ch;
          i += 1;
        }
      }
      if (!closed) return { fields: [], error: 'INVALID_QUOTES' };
      if (i < line.length && line[i] !== ',') return { fields: [], error: 'INVALID_QUOTES' };
      fields.push(value);
      if (i >= line.length) break;
      i += 1;
      if (i >= line.length) { fields.push(''); break; }
    } else {
      const start = i;
      while (i < line.length && line[i] !== ',') {
        if (line[i] === '"') return { fields: [], error: 'INVALID_QUOTES' };
        i += 1;
      }
      fields.push(line.slice(start, i));
      if (i >= line.length) break;
      i += 1;
      if (i >= line.length) { fields.push(''); break; }
    }
  }
  return { fields, error: null };
}

const TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?Z$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function isValidUtcTimestamp(value: string): boolean {
  const match = TIMESTAMP_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return false;
  if (hour > 23 || minute > 59 || second > 59) return false;
  const monthDays = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > monthDays[month - 1]) return false;
  return true;
}

function validateFields(fields: string[]): { order: ParsedOrder | null; reason: string | null } {
  if (fields.length !== 6) return { order: null, reason: 'INVALID_FIELD_COUNT' };
  const orderId = fields[0];
  const userId = fields[1];
  const amountRaw = fields[2];
  const currency = fields[3];
  const status = fields[4];
  const createdAt = fields[5];
  if (orderId.length === 0) return { order: null, reason: 'INVALID_ORDER_ID' };
  if (userId.length === 0) return { order: null, reason: 'INVALID_USER_ID' };
  if (!/^[0-9]+$/.test(amountRaw)) return { order: null, reason: 'INVALID_AMOUNT' };
  const normalizedAmount = amountRaw.replace(/^0+(?=\d)/, '');
  if (normalizedAmount.length > 16) return { order: null, reason: 'INVALID_AMOUNT' };
  const amountCents = Number(normalizedAmount);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) return { order: null, reason: 'INVALID_AMOUNT' };
  if (!/^[A-Z]{3}$/.test(currency)) return { order: null, reason: 'INVALID_CURRENCY' };
  if (status !== 'pending' && status !== 'paid' && status !== 'cancelled') return { order: null, reason: 'INVALID_STATUS' };
  if (!isValidUtcTimestamp(createdAt)) return { order: null, reason: 'INVALID_CREATED_AT' };
  return { order: { orderId, userId, amountCents, currency, status, createdAt }, reason: null };
}

function markTerminal(db: DatabaseSync, importId: string, status: 'failed' | 'interrupted'): void {
  db.prepare('UPDATE imports SET status = ?, finished_at = ?, owner_pid = NULL, lease_expires_at = NULL WHERE id = ?').run(status, new Date().toISOString(), importId);
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2));
  const batchSize = envInt('IMPORT_BATCH_SIZE', 1000, 1);
  const leaseMs = envInt('IMPORT_LEASE_MS', 30000, 100);
  const heartbeatMs = envInt('IMPORT_HEARTBEAT_MS', 1000, 20);
  const dbPath = process.env.DB_PATH || path.join(process.cwd(), 'data', 'app.sqlite');
  const db = openDb(dbPath);
  migrate(db);

  let importId = '';
  let acquired = false;
  let completed = false;
  let heartbeatTimer: NodeJS.Timeout | null = null;

  try {
    let resolvedPath: string;
    try {
      resolvedPath = fs.realpathSync(options.file);
    } catch {
      throw new Error(`IMPORT_FAILED: file not found: ${options.file}`);
    }
    const stat = fs.statSync(resolvedPath);
    if (!stat.isFile()) throw new Error('IMPORT_FAILED: not a regular file');
    const totalBytes = stat.size;
    const mtimeMs = Math.trunc(stat.mtimeMs);
    const fileName = path.basename(resolvedPath);

    let startOffset = 0;
    let startLineNo = 1;
    let committedRecords = 0;
    let committedSuccess = 0;
    let committedError = 0;

    if (options.resume) {
      const existing = db.prepare('SELECT * FROM imports WHERE id = ?').get(options.importId) as ImportRow | undefined;
      if (!existing) throw new Error(`IMPORT_FAILED: unknown import id ${options.importId}`);
      if (existing.status === 'completed') {
        console.log(`importId=${existing.id}`);
        db.close();
        return;
      }
      if (existing.file_path !== resolvedPath) {
        throw new Error(`FILE_CHANGED: import ${existing.id} belongs to a different file`);
      }
      if (Number(existing.total_bytes) !== totalBytes || Number(existing.file_mtime_ms) !== mtimeMs) {
        throw new Error(`FILE_CHANGED: file has changed since import ${existing.id} was created`);
      }
      importId = existing.id;
      const takeover = transaction(db, () => {
        const row = db.prepare('SELECT * FROM imports WHERE id = ?').get(existing.id) as ImportRow | undefined;
        if (!row) throw new Error(`IMPORT_FAILED: unknown import id ${existing.id}`);
        if (row.status === 'completed') return { alreadyCompleted: true, row };
        const now = Date.now();
        if (row.status === 'running' && row.lease_expires_at !== null && Number(row.lease_expires_at) > now) {
          throw new Error(`IMPORT_CONFLICT: import ${row.id} is still active for ${row.file_path}`);
        }
        db.prepare("UPDATE imports SET status = 'running', finished_at = NULL, owner_pid = ?, lease_expires_at = ? WHERE id = ?").run(process.pid, now + leaseMs, row.id);
        return { alreadyCompleted: false, row };
      });
      if (takeover.alreadyCompleted) {
        console.log(`importId=${importId}`);
        db.close();
        return;
      }
      acquired = true;
      startOffset = Number(takeover.row.next_byte_offset);
      startLineNo = Number(takeover.row.next_line_no);
      committedRecords = Number(takeover.row.records_read);
      committedSuccess = Number(takeover.row.success_count);
      committedError = Number(takeover.row.error_count);
    } else {
      importId = transaction(db, () => {
        const now = Date.now();
        const active = db.prepare("SELECT id FROM imports WHERE file_path = ? AND status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at > ?").get(resolvedPath, now) as { id: string } | undefined;
        if (active) {
          throw new Error(`IMPORT_CONFLICT: import ${active.id} is already running for ${resolvedPath}`);
        }
        db.prepare("UPDATE imports SET status = 'interrupted', finished_at = ?, owner_pid = NULL, lease_expires_at = NULL WHERE file_path = ? AND status = 'running' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)").run(new Date(now).toISOString(), resolvedPath, now);
        const id = crypto.randomBytes(16).toString('hex');
        db.prepare(
          "INSERT INTO imports (id, status, file_name, file_path, total_bytes, bytes_read, records_read, success_count, error_count, started_at, finished_at, next_byte_offset, next_line_no, file_mtime_ms, owner_pid, lease_expires_at) VALUES (?, 'running', ?, ?, ?, 0, 0, 0, 0, ?, NULL, 0, 1, ?, ?, ?)"
        ).run(id, fileName, resolvedPath, totalBytes, new Date(now).toISOString(), mtimeMs, process.pid, now + leaseMs);
        return id;
      });
      acquired = true;
    }

    console.log(`importId=${importId}`);

    const heartbeatStmt = db.prepare("UPDATE imports SET lease_expires_at = ? WHERE id = ? AND status = 'running' AND owner_pid = ?");
    heartbeatTimer = setInterval(() => {
      try {
        heartbeatStmt.run(Date.now() + leaseMs, importId, process.pid);
      } catch { /* heartbeat failures are retried on the next tick */ }
    }, heartbeatMs);
    heartbeatTimer.unref();

    const insertOrderStmt = db.prepare('INSERT OR IGNORE INTO orders (order_id, user_id, amount_cents, currency, status, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const insertErrorStmt = db.prepare('INSERT INTO import_errors (import_id, record_no, line_no, reason, raw_excerpt) VALUES (?, ?, ?, ?, ?)');
    const updateRunningStmt = db.prepare('UPDATE imports SET bytes_read = ?, records_read = ?, success_count = ?, error_count = ?, next_byte_offset = ?, next_line_no = ?, owner_pid = ?, lease_expires_at = ? WHERE id = ?');
    const completeStmt = db.prepare("UPDATE imports SET status = 'completed', bytes_read = ?, records_read = ?, success_count = ?, error_count = ?, next_byte_offset = ?, next_line_no = ?, finished_at = ?, owner_pid = NULL, lease_expires_at = NULL WHERE id = ?");

    let pendingBatch: BatchItem[] = [];
    const flushBatch = (complete: boolean, endByteOffset: number, endLineNo: number): void => {
      if (pendingBatch.length === 0 && !complete) return;
      const batch = pendingBatch;
      let nextSuccess = committedSuccess;
      let nextError = committedError;
      transaction(db, () => {
        for (const item of batch) {
          if (item.kind === 'error') {
            insertErrorStmt.run(importId, item.recordNo, item.lineNo, item.reason, item.excerpt);
            nextError += 1;
          } else {
            const result = insertOrderStmt.run(item.orderId, item.userId, item.amountCents, item.currency, item.status, item.createdAt);
            if (Number(result.changes) === 0) {
              insertErrorStmt.run(importId, item.recordNo, item.lineNo, 'DUPLICATE_ORDER_ID', item.excerpt);
              nextError += 1;
            } else {
              nextSuccess += 1;
            }
          }
        }
        const nextRecords = committedRecords + batch.length;
        if (complete) {
          completeStmt.run(totalBytes, nextRecords, nextSuccess, nextError, totalBytes, endLineNo, new Date().toISOString(), importId);
        } else {
          updateRunningStmt.run(endByteOffset, nextRecords, nextSuccess, nextError, endByteOffset, endLineNo, process.pid, Date.now() + leaseMs, importId);
        }
      });
      pendingBatch = [];
      committedRecords += batch.length;
      committedSuccess = nextSuccess;
      committedError = nextError;
    };

    let headerDone = startOffset > 0;
    let lineNo = startLineNo;
    let bytePos = startOffset;

    const finishLine = (content: string, overlong: boolean, endBytePos: number): void => {
      bytePos = endBytePos;
      if (!headerDone) {
        if (overlong) throw new Error('IMPORT_FAILED: invalid CSV header');
        const header = content.startsWith('\uFEFF') ? content.slice(1) : content;
        if (header !== HEADER) throw new Error('IMPORT_FAILED: invalid CSV header');
        headerDone = true;
        lineNo += 1;
        return;
      }
      if (!overlong && content.length === 0) {
        lineNo += 1;
        return;
      }
      const recordNo = committedRecords + pendingBatch.length + 1;
      if (overlong) {
        pendingBatch.push({ kind: 'error', recordNo, lineNo, reason: 'ROW_TOO_LONG', excerpt: content.slice(0, MAX_EXCERPT_CHARS) });
      } else {
        const excerpt = content.slice(0, MAX_EXCERPT_CHARS);
        const parsed = parseCsvLine(content);
        let reason: string | null = parsed.error;
        let order: ParsedOrder | null = null;
        if (reason === null) {
          const validated = validateFields(parsed.fields);
          if (validated.order) order = validated.order;
          else reason = validated.reason ?? 'INVALID_RECORD';
        }
        if (order) {
          pendingBatch.push({
            kind: 'order',
            recordNo,
            lineNo,
            orderId: order.orderId,
            userId: order.userId,
            amountCents: order.amountCents,
            currency: order.currency,
            status: order.status,
            createdAt: order.createdAt,
            excerpt,
          });
        } else {
          pendingBatch.push({ kind: 'error', recordNo, lineNo, reason: reason ?? 'INVALID_RECORD', excerpt });
        }
      }
      lineNo += 1;
      if (pendingBatch.length >= batchSize) flushBatch(false, bytePos, lineNo);
    };

    const stream = fs.createReadStream(resolvedPath, { start: startOffset, highWaterMark: 64 * 1024 });
    let lineParts: Buffer[] = [];
    let lineBytes = 0;
    let overlong = false;
    let prefixParts: Buffer[] = [];
    let prefixBytes = 0;

    const resetLine = (): void => {
      lineParts = [];
      lineBytes = 0;
      overlong = false;
      prefixParts = [];
      prefixBytes = 0;
    };

    const appendSegment = (segment: Buffer): void => {
      if (segment.length === 0) return;
      if (overlong) return;
      const newLength = lineBytes + segment.length;
      if (newLength > MAX_LINE_BYTES) {
        let collected = 0;
        for (const part of lineParts) {
          if (collected >= MAX_PREFIX_BYTES) break;
          const take = Math.min(part.length, MAX_PREFIX_BYTES - collected);
          if (take > 0) {
            prefixParts.push(part.subarray(0, take));
            collected += take;
          }
        }
        if (collected < MAX_PREFIX_BYTES) {
          const take = Math.min(segment.length, MAX_PREFIX_BYTES - collected);
          if (take > 0) {
            prefixParts.push(segment.subarray(0, take));
            collected += take;
          }
        }
        prefixBytes = collected;
        overlong = true;
        lineBytes = newLength;
        lineParts = [];
        return;
      }
      lineParts.push(segment);
      lineBytes = newLength;
    };

    const currentLineText = (): string => {
      if (overlong) {
        return prefixBytes > 0 ? Buffer.concat(prefixParts, prefixBytes).toString('utf8') : '';
      }
      if (lineParts.length === 0) return '';
      let text = lineParts.length === 1 ? lineParts[0].toString('utf8') : Buffer.concat(lineParts, lineBytes).toString('utf8');
      if (text.endsWith('\r')) text = text.slice(0, -1);
      return text;
    };

    for await (const rawChunk of stream) {
      const chunk = rawChunk as Buffer;
      let pos = 0;
      while (pos < chunk.length) {
        const newlineIndex = chunk.indexOf(10, pos);
        if (newlineIndex === -1) {
          const rest = chunk.subarray(pos);
          appendSegment(rest);
          bytePos += rest.length;
          pos = chunk.length;
          break;
        }
        const segment = chunk.subarray(pos, newlineIndex);
        appendSegment(segment);
        bytePos += segment.length + 1;
        finishLine(currentLineText(), overlong, bytePos);
        resetLine();
        pos = newlineIndex + 1;
      }
    }
    if (lineBytes > 0 || overlong) {
      finishLine(currentLineText(), overlong, bytePos);
      resetLine();
    }
    if (!headerDone) throw new Error('IMPORT_FAILED: invalid CSV header');
    flushBatch(true, totalBytes, lineNo);
    completed = true;
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    db.close();
  } catch (err) {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    const message = err instanceof Error ? err.message : String(err);
    const isHeaderError = message.includes('invalid CSV header');
    const out = message.startsWith('IMPORT_FAILED') || message.startsWith('IMPORT_CONFLICT') || message.startsWith('FILE_CHANGED')
      ? message
      : `IMPORT_FAILED: ${message}`;
    console.error(out);
    process.exitCode = 1;
    if (!completed && acquired && importId) {
      try { markTerminal(db, importId, isHeaderError ? 'failed' : 'interrupted'); } catch { /* ignore */ }
    }
    try { db.close(); } catch { /* ignore */ }
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(message);
  process.exitCode = 1;
});
