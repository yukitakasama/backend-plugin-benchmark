import { getCurrentContext } from './context.ts';

export type LogFields = Record<string, unknown>;

function write(level: 'info' | 'error', msg: string, fields: LogFields = {}): void {
  const context = getCurrentContext();
  const line = JSON.stringify({
    level,
    msg,
    ts: new Date().toISOString(),
    requestId: context.requestId,
    tenantId: context.tenantId,
    userId: context.userId,
    ...fields,
  });
  if (level === 'error') console.error(line);
  else console.log(line);
}

export function logInfo(msg: string, fields: LogFields = {}): void {
  write('info', msg, fields);
}

export function logError(msg: string, fields: LogFields = {}): void {
  write('error', msg, fields);
}
