import { AsyncLocalStorage } from 'node:async_hooks';

export type LogFields = Record<string, unknown>;

export type RequestContext = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  flags?: string;
};

export const contextStorage = new AsyncLocalStorage<RequestContext>();

export function getContext(): RequestContext | undefined {
  return contextStorage.getStore();
}

const SENSITIVE_KEY = /^(password|passwd|pwd|token|access_token|refresh_token|id_token|authorization|cookie|set-cookie|secret|apikey|api_key|body|rawbody|raw_body|headers)$/i;

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[truncated]';
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key)) out[key] = '[redacted]';
      else out[key] = sanitizeValue(val, depth + 1);
    }
    return out;
  }
  if (typeof value === 'string' && value.length > 500) return `${value.slice(0, 500)}...`;
  return value;
}

function emit(level: 'info' | 'error', msg: string, fields: LogFields): void {
  const ctx = contextStorage.getStore();
  const safeFields = fields ? (sanitizeValue(fields) as LogFields) : {};
  delete safeFields.ts;
  delete safeFields.level;
  delete safeFields.traceId;
  delete safeFields.spanId;
  delete safeFields.msg;
  const record: LogFields = {
    ts: new Date().toISOString(),
    level,
    traceId: ctx?.traceId ?? null,
    spanId: ctx?.spanId ?? null,
    msg,
    ...safeFields,
  };
  const line = JSON.stringify(record);
  if (level === 'error') console.error(line);
  else console.log(line);
}

export function logInfo(msg: string, fields: LogFields = {}): void {
  emit('info', msg, fields);
}

export function logError(msg: string, fields: LogFields = {}): void {
  emit('error', msg, fields);
}
