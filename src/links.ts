// Port of src/links.rs — one-time portal tokens and the in-memory rate limiter.
import { sha256Hex } from './util';

export function newToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function tokenFingerprint(raw: string): Promise<string> {
  return sha256Hex(raw);
}

/** Sliding-window attempt limiter (per isolate, like the Rust in-memory one). */
export class RateLimiter {
  private seen = new Map<string, number[]>();

  constructor(
    private readonly windowMs: number,
    private readonly max: number,
  ) {}

  check(key: string): boolean {
    const now = Date.now();
    const attempts = (this.seen.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (attempts.length >= this.max) {
      this.seen.set(key, attempts);
      return false;
    }
    attempts.push(now);
    this.seen.set(key, attempts);
    if (this.seen.size > 5000) {
      for (const [k, v] of this.seen) {
        if (!v.some((at) => now - at < this.windowMs)) this.seen.delete(k);
      }
    }
    return true;
  }
}
