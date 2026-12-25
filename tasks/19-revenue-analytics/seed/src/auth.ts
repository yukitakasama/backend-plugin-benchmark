import type { IncomingMessage } from 'node:http';
import type { Database } from './db.ts';

/**
 * Gateway authentication stub. The trusted gateway authenticates the
 * caller and forwards the tenant id in X-Tenant-Id. The tenant id must
 * exist in the tenants table; the header is the only source of tenancy.
 */
export function authenticate(db: Database, req: IncomingMessage): string | null {
  const raw = req.headers['x-tenant-id'];
  if (typeof raw !== 'string') return null;
  const tenantId = raw.trim();
  if (tenantId.length === 0 || tenantId.length > 128) return null;
  const row = db.prepare('SELECT id FROM tenants WHERE id = ?').get(tenantId) as
    | { id: string }
    | undefined;
  return row ? row.id : null;
}
