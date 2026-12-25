export interface RateLimitOptions {
  max: number;
  windowMs: number;
  cleanupMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly timer: NodeJS.Timeout;

  constructor(options: RateLimitOptions) {
    this.max = options.max;
    this.windowMs = options.windowMs;
    this.timer = setInterval(() => this.cleanup(), Math.max(10, options.cleanupMs));
    this.timer.unref?.();
  }

  check(ip: string, now: number = Date.now()): RateLimitResult {
    let bucket = this.buckets.get(ip);
    if (!bucket || now >= bucket.resetAt) {
      bucket = { count: 0, resetAt: now + this.windowMs };
      this.buckets.set(ip, bucket);
    }
    if (bucket.count >= this.max) {
      return { allowed: false, limit: this.max, remaining: 0, resetAt: bucket.resetAt };
    }
    bucket.count += 1;
    return {
      allowed: true,
      limit: this.max,
      remaining: Math.max(0, this.max - bucket.count),
      resetAt: bucket.resetAt,
    };
  }

  cleanup(now: number = Date.now()): void {
    for (const [ip, bucket] of this.buckets) {
      if (now >= bucket.resetAt) this.buckets.delete(ip);
    }
  }

  size(): number {
    return this.buckets.size;
  }

  dispose(): void {
    clearInterval(this.timer);
  }
}