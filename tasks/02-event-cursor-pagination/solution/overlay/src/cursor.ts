import crypto from 'node:crypto';

export interface EventCursor {
  createdAt: string;
  id: number;
}

const SECRET = process.env.CURSOR_SECRET || 'bench-task-02-events-cursor-v1';
const MAX_CURSOR_LENGTH = 1024;

function signature(payload: string): string {
  return crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');
}

export function encodeCursor(cursor: EventCursor): string {
  const payload = Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id }), 'utf8').toString('base64url');
  return `${payload}.${signature(payload)}`;
}

export function decodeCursor(raw: string): EventCursor | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_CURSOR_LENGTH) return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(payload) || !/^[A-Za-z0-9_-]+$/.test(sig)) return null;
  const expected = signature(payload);
  const actualBuf = Buffer.from(sig, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const { c, i } = parsed as { c?: unknown; i?: unknown };
  if (typeof c !== 'string' || c.length === 0 || Number.isNaN(Date.parse(c))) return null;
  if (typeof i !== 'number' || !Number.isInteger(i) || i <= 0) return null;
  return { createdAt: c, id: i };
}