export interface AppConfig {
  host: string;
  port: number;
  dbPath: string;
  upstreamUrl: string;
  upstreamTimeoutMs: number;
  cacheTtlMs: number;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const loadedConfig: AppConfig = Object.freeze({
  host: process.env.HOST || '127.0.0.1',
  port: envNumber('PORT', 3000),
  dbPath: process.env.DB_PATH || './data/orders.sqlite',
  upstreamUrl: process.env.UPSTREAM_URL || 'http://127.0.0.1:4100/reserve',
  upstreamTimeoutMs: envNumber('UPSTREAM_TIMEOUT_MS', 5000),
  cacheTtlMs: envNumber('CACHE_TTL_MS', 5000),
});

// Configuration is immutable for the lifetime of the process.
export const config: AppConfig = loadedConfig;

export function getConfig(): AppConfig {
  return loadedConfig;
}
