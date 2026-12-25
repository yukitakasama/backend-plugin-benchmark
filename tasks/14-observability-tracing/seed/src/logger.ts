export type LogFields = Record<string, unknown>;

export function logInfo(msg: string, fields: LogFields = {}): void {
  console.log(`[info] ${msg} ${JSON.stringify(fields)}`);
}

export function logError(msg: string, fields: LogFields = {}): void {
  console.error(`[error] ${msg} ${JSON.stringify(fields)}`);
}
