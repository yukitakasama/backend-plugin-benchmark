export interface RateLimitConfig {
  max: number;
  windowMs: number;
  cleanupMs: number;
  trustProxy: boolean;
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

export function loadConfig(): RateLimitConfig {
  return {
    max: positiveInt(process.env.RATE_LIMIT_MAX, 60),
    windowMs: positiveInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    cleanupMs: positiveInt(process.env.RATE_LIMIT_CLEANUP_MS, 60000),
    trustProxy: process.env.TRUST_PROXY === '1',
  };
}