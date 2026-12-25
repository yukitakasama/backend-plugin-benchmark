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

// This object is process-wide configuration. Request handlers in the baseline
// mutate extra fields on it and read it through getConfig().
export const config: AppConfig = {
  host: process.env.HOST || '127.0.0.1',
  port: envNumber('PORT', 3000),
  dbPath: process.env.DB_PATH || './data/orders.sqlite',
  upstreamUrl: process.env.UPSTREAM_URL || 'http://127.0.0.1:4100/reserve',
  upstreamTimeoutMs: envNumber('UPSTREAM_TIMEOUT_MS', 5000),
  cacheTtlMs: envNumber('CACHE_TTL_MS', 5000),
};

export function getConfig(): AppConfig {
  return config;
}
