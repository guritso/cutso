import type { Request } from "express";

export interface RateLimitDecision {
  allowed: boolean;
  retryAfterSeconds: number;
  remaining: number;
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number,
    private readonly maxAttempts: number,
    private readonly maxBuckets = 10_000
  ) {}

  private pruneKey(key: string, nowMs: number): number[] {
    const cutoff = nowMs - this.windowMs;
    const existing = this.buckets.get(key);
    if (!existing || existing.length === 0) return [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.buckets.delete(key);
    } else if (active.length !== existing.length) {
      this.buckets.set(key, active);
    }
    return active;
  }

  private evictIfNeeded(nowMs: number): void {
    if (this.buckets.size < this.maxBuckets) return;
    for (const key of this.buckets.keys()) {
      this.pruneKey(key, nowMs);
      if (this.buckets.size < this.maxBuckets) return;
    }
    const excess = this.buckets.size - Math.floor(this.maxBuckets * 0.9);
    let removed = 0;
    for (const key of this.buckets.keys()) {
      this.buckets.delete(key);
      if (++removed >= excess) break;
    }
  }

  check(key: string, nowMs = Date.now()): RateLimitDecision {
    const active = this.pruneKey(key, nowMs);
    if (active.length >= this.maxAttempts) {
      const oldest = active[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds, remaining: 0 };
    }
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, this.maxAttempts - active.length),
    };
  }

  consume(key: string, nowMs = Date.now()): RateLimitDecision {
    const status = this.check(key, nowMs);
    if (!status.allowed) return status;
    this.evictIfNeeded(nowMs);
    const active = this.buckets.get(key) ?? [];
    active.push(nowMs);
    this.buckets.set(key, active);
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, this.maxAttempts - active.length),
    };
  }

  recordFailure(key: string, nowMs = Date.now()): RateLimitDecision {
    return this.consume(key, nowMs);
  }

  reset(key: string): void {
    this.buckets.delete(key);
  }
}

export function getClientIp(req: Request): string {
  return req.ip || req.socket?.remoteAddress || "unknown";
}
