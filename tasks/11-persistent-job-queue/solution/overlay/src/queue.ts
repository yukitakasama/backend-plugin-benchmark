import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openDb, migrate } from './db.ts';

export type JobStatus = 'pending' | 'running' | 'succeeded' | 'dead';

export interface Job {
  id: string;
  name: string;
  payload: unknown;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  lastError: string | null;
  lockedBy: string | null;
  lockedUntil: number | null;
  runAt: number;
  createdAt: number;
  updatedAt: number;
}

export type JobHandler = (job: Job) => unknown | Promise<unknown>;

export interface EnqueueOptions {
  maxAttempts?: number;
  delayMs?: number;
  runAt?: number | Date;
}

export interface WorkerOptions {
  workerId?: string;
  concurrency?: number;
  pollIntervalMs?: number;
  leaseMs?: number;
  visibilityTimeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  drainMs?: number;
}

export interface QueueWorker {
  workerId: string;
  stop(options?: { drainMs?: number } | number): Promise<void>;
}

const db: DatabaseSync = openDb();
migrate(db);

const handlers = new Map<string, JobHandler>();

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

function positiveInt(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

function validateMaxAttempts(value: unknown, fallback: number): number {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error('maxAttempts must be a positive integer');
  return n;
}

function parsePayload(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function mapJob(row: Record<string, unknown>): Job {
  return {
    id: String(row.id),
    name: String(row.name),
    payload: parsePayload(row.payload),
    status: String(row.status) as JobStatus,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    lastError: row.last_error == null ? null : String(row.last_error),
    lockedBy: row.locked_by == null ? null : String(row.locked_by),
    lockedUntil: row.locked_until == null ? null : Number(row.locked_until),
    runAt: Number(row.run_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function enqueue(name: string, payload: unknown, options: EnqueueOptions = {}): string {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('job name must be a non-empty string');
  const serialized = JSON.stringify(payload);
  if (serialized === undefined) throw new Error('job payload must be JSON serializable');
  const maxAttempts = validateMaxAttempts(options.maxAttempts, envInt('QUEUE_MAX_ATTEMPTS', 5));
  const now = Date.now();
  let runAt = now;
  if (options.delayMs !== undefined) {
    if (!Number.isFinite(options.delayMs) || options.delayMs < 0) throw new Error('delayMs must be a non-negative number');
    runAt += Math.floor(options.delayMs);
  }
  if (options.runAt !== undefined) {
    const ms = options.runAt instanceof Date ? options.runAt.getTime() : Number(options.runAt);
    if (!Number.isFinite(ms)) throw new Error('runAt must be a valid date or timestamp');
    runAt = ms;
  }
  const id = randomUUID();
  db.prepare(`
    INSERT INTO jobs (id, name, payload, status, attempts, max_attempts, last_error, locked_by, locked_until, run_at, created_at, updated_at)
    VALUES (?, ?, ?, 'pending', 0, ?, NULL, NULL, NULL, ?, ?, ?)
  `).run(id, name, serialized, maxAttempts, runAt, now, now);
  return id;
}

export function registerHandler(name: string, handler: JobHandler): void {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('handler name must be a non-empty string');
  if (typeof handler !== 'function') throw new Error('handler must be a function');
  handlers.set(name, handler);
}

export function getJob(id: string): Job | null {
  const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapJob(row) : null;
}

interface WorkerConfig {
  workerId: string;
  concurrency: number;
  pollIntervalMs: number;
  leaseMs: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  drainMs: number;
}

function resolveConfig(options: WorkerOptions): WorkerConfig {
  const leaseRaw = options.leaseMs ?? options.visibilityTimeoutMs ?? envInt('QUEUE_LEASE_MS', 30000);
  const leaseMs = positiveInt(leaseRaw, 30000);
  return {
    workerId: options.workerId || process.env.QUEUE_WORKER_ID || `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`,
    concurrency: positiveInt(options.concurrency ?? envInt('QUEUE_CONCURRENCY', 1), 1),
    pollIntervalMs: positiveInt(options.pollIntervalMs ?? envInt('QUEUE_POLL_MS', 100), 100),
    leaseMs,
    backoffBaseMs: options.backoffBaseMs ?? envInt('QUEUE_BACKOFF_BASE_MS', 200),
    backoffMaxMs: options.backoffMaxMs ?? envInt('QUEUE_BACKOFF_MAX_MS', 5000),
    drainMs: options.drainMs ?? envInt('QUEUE_DRAIN_MS', 5000),
  };
}

function claimJob(workerId: string, leaseMs: number): Job | null {
  const now = Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    let row = db.prepare(`
      SELECT * FROM jobs
      WHERE status = 'pending' AND run_at <= ?
      ORDER BY run_at ASC, created_at ASC, id ASC
      LIMIT 1
    `).get(now) as Record<string, unknown> | undefined;
    if (!row) {
      row = db.prepare(`
        SELECT * FROM jobs
        WHERE status = 'running' AND locked_until IS NOT NULL AND locked_until <= ?
        ORDER BY locked_until ASC, id ASC
        LIMIT 1
      `).get(now) as Record<string, unknown> | undefined;
    }
    if (!row) {
      db.exec('COMMIT');
      return null;
    }
    const id = String(row.id);
    const attempts = Number(row.attempts) + 1;
    const lockedUntil = now + leaseMs;
    const result = db.prepare(`
      UPDATE jobs
      SET status = 'running', attempts = ?, locked_by = ?, locked_until = ?, updated_at = ?
      WHERE id = ? AND (
        (status = 'pending' AND run_at <= ?)
        OR (status = 'running' AND locked_until IS NOT NULL AND locked_until <= ?)
      )
    `).run(attempts, workerId, lockedUntil, now, id, now, now);
    if (result.changes !== 1) {
      db.exec('ROLLBACK');
      return null;
    }
    db.exec('COMMIT');
    return mapJob({
      ...row,
      status: 'running',
      attempts,
      locked_by: workerId,
      locked_until: lockedUntil,
      updated_at: now,
    });
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

interface ActiveJob {
  job: Job;
  promise: Promise<void>;
  renewal: NodeJS.Timeout | null;
  abandoned: boolean;
}

export function startWorker(options: WorkerOptions = {}): QueueWorker {
  const config = resolveConfig(options);
  const active = new Map<string, ActiveJob>();
  let stopping = false;
  let timer: NodeJS.Timeout | null = null;
  let stopPromise: Promise<void> | null = null;

  function schedule(delay = config.pollIntervalMs): void {
    if (stopping) return;
    if (timer) {
      if (delay > 0) return;
      clearTimeout(timer);
      timer = null;
    }
    timer = setTimeout(() => {
      timer = null;
      tick();
    }, Math.max(0, delay));
  }

  function kick(): void {
    if (stopping) return;
    schedule(0);
  }

  function markFailed(job: Job, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const now = Date.now();
    if (job.attempts >= job.maxAttempts) {
      db.prepare(`
        UPDATE jobs
        SET status = 'dead', last_error = ?, locked_by = NULL, locked_until = NULL, updated_at = ?
        WHERE id = ? AND status = 'running' AND locked_by = ?
      `).run(message, now, job.id, config.workerId);
      return;
    }
    const delay = Math.min(config.backoffMaxMs, config.backoffBaseMs * 2 ** Math.max(0, job.attempts - 1));
    db.prepare(`
      UPDATE jobs
      SET status = 'pending', last_error = ?, locked_by = NULL, locked_until = NULL, run_at = ?, updated_at = ?
      WHERE id = ? AND status = 'running' AND locked_by = ?
    `).run(message, now + delay, now, job.id, config.workerId);
  }

  function launch(job: Job): void {
    const entry: ActiveJob = {
      job,
      promise: Promise.resolve(),
      renewal: null,
      abandoned: false,
    };
    active.set(job.id, entry);
    const renewEvery = Math.max(25, Math.floor(config.leaseMs / 3));
    entry.renewal = setInterval(() => {
      if (entry.abandoned) return;
      try {
        const now = Date.now();
        db.prepare(`
          UPDATE jobs SET locked_until = ?, updated_at = ?
          WHERE id = ? AND status = 'running' AND locked_by = ?
        `).run(now + config.leaseMs, now, job.id, config.workerId);
      } catch {
        // A busy database must not stop lease renewal attempts.
      }
    }, renewEvery);

    entry.promise = (async () => {
      try {
        const handler = handlers.get(job.name);
        if (!handler) throw new Error(`No handler registered for job "${job.name}"`);
        await handler(job);
        if (entry.abandoned) return;
        db.prepare(`
          UPDATE jobs
          SET status = 'succeeded', last_error = NULL, locked_by = NULL, locked_until = NULL, updated_at = ?
          WHERE id = ? AND status = 'running' AND locked_by = ?
        `).run(Date.now(), job.id, config.workerId);
      } catch (err) {
        if (entry.abandoned) return;
        try {
          markFailed(job, err);
        } catch {
          // Keep the worker alive; lease expiry allows another worker to recover the job.
        }
      } finally {
        if (entry.renewal) clearInterval(entry.renewal);
        active.delete(job.id);
        if (!stopping) kick();
      }
    })();
  }

  function tick(): void {
    if (stopping) return;
    try {
      while (!stopping && active.size < config.concurrency) {
        const job = claimJob(config.workerId, config.leaseMs);
        if (!job) break;
        launch(job);
      }
    } catch {
      // Transient database contention: poll again later.
    }
    schedule();
  }

  tick();

  const worker: QueueWorker = {
    workerId: config.workerId,
    stop(stopOptions: { drainMs?: number } | number = {}): Promise<void> {
      if (stopPromise) return stopPromise;
      stopping = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      const requestedDrain = typeof stopOptions === 'number' ? stopOptions : stopOptions.drainMs;
      const drainMs = requestedDrain === undefined ? config.drainMs : Math.max(0, Number(requestedDrain) || 0);
      stopPromise = (async () => {
        const entries = [...active.values()];
        if (entries.length > 0) {
          await new Promise<void>((resolve) => {
            let settled = false;
            const finish = (): void => {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              resolve();
            };
            const timeout = setTimeout(finish, drainMs);
            Promise.allSettled(entries.map((entry) => entry.promise)).then(finish);
          });
        }
        for (const entry of [...active.values()]) {
          entry.abandoned = true;
          if (entry.renewal) clearInterval(entry.renewal);
          const now = Date.now();
          try {
            db.prepare(`
              UPDATE jobs
              SET status = 'pending', locked_by = NULL, locked_until = NULL, run_at = ?, updated_at = ?
              WHERE id = ? AND status = 'running' AND locked_by = ?
            `).run(now, now, entry.job.id, config.workerId);
          } catch {
            // Lease expiry still recovers the job.
          }
          active.delete(entry.job.id);
        }
      })();
      return stopPromise;
    },
  };
  return worker;
}