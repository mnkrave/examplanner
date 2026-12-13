interface RateLimitEntry {
  timestamps: number[];
}

const globalForRateLimit = globalThis as unknown as {
  __examplannerRateLimits?: Map<string, RateLimitEntry>;
};

const buckets =
  globalForRateLimit.__examplannerRateLimits ||
  (globalForRateLimit.__examplannerRateLimits = new Map<string, RateLimitEntry>());

const MAX_BUCKETS = 10_000;

function pruneBuckets(now: number, maxWindowMs: number) {
  if (buckets.size < MAX_BUCKETS) return;
  for (const [key, entry] of buckets.entries()) {
    const recent = entry.timestamps.filter((ts) => now - ts < maxWindowMs);
    if (recent.length === 0) {
      buckets.delete(key);
    } else {
      entry.timestamps = recent;
    }
  }
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Sliding-window in-memory rate limiter.
 */
export function checkRateLimit(
  key: string,
  limit: number,
  windowMs: number
): RateLimitResult {
  const now = Date.now();
  pruneBuckets(now, windowMs);

  const existing = buckets.get(key);
  const recent = existing
    ? existing.timestamps.filter((ts) => now - ts < windowMs)
    : [];

  if (recent.length >= limit) {
    const oldest = recent[0];
    const retryAfterMs = Math.max(1000, windowMs - (now - oldest));
    buckets.set(key, { timestamps: recent });
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    };
  }

  recent.push(now);
  buckets.set(key, { timestamps: recent });

  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    retryAfterSeconds: 0,
  };
}
