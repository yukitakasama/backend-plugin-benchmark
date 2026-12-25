import { randomUUID } from 'node:crypto';
import os from 'node:os';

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

const handlers = new Map<string, JobHandler>();
const memoryJobs = new Map<string, Job>();

function positiveInt(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
}

export function enqueue(name: string, payload: unknown, options: EnqueueOptions = {}): string {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('job name must be a non-empty string');
  const serialized = JSON.stringify(payload);
  if (serialized === undefined) throw new Error('job payload must be JSON serializable');
  const maxAttempts = options.maxAttempts ?? positiveInt(process.env.QUEUE_MAX_ATTEMPTS, 5);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('maxAttempts must be a positive integer');
  let runAt = Date.now();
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
  const now = Date.now();
  memoryJobs.set(id, {
    id, name, payload, status: 'pending', attempts: 0, maxAttempts,
    lastError: null, lockedBy: null, lockedUntil: null,
    runAt, createdAt: now, updatedAt: now,
  });
  return id;
}

export function registerHandler(name: string, handler: JobHandler): void {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('handler name must be a non-empty string');
  if (typeof handler !== 'function') throw new Error('handler must be a function');
  handlers.set(name, handler);
}

export function getJob(id: string): Job | null {
  return memoryJobs.get(id) ?? null;
}

export function startWorker(options: WorkerOptions = {}): QueueWorker {
  const workerId = options.workerId || process.env.QUEUE_WORKER_ID || `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  return {
    workerId,
    async stop() {
      return;
    },
  };
}