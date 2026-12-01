/**
 * Failed-login limiter, per client IP, in memory and bounded.
 *
 * Every failure adds an exponential delay before the answer (250 ms, 500 ms, 1 s, … capped at 4 s).
 * After `max` failures inside `windowMs` the IP is locked out until the window (counted from the
 * first failure) ends; a successful login clears the IP's record.
 */
export interface LimiterOptions {
  max: number;
  windowMs: number;
  /** Tracked IPs at most; the oldest record is dropped beyond this. */
  capacity: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_LIMITS: LimiterOptions = { max: 5, windowMs: 5 * 60_000, capacity: 10_000, baseDelayMs: 250, maxDelayMs: 4_000 };

interface Entry {
  first: number;
  failures: number;
}

export class LoginLimiter {
  readonly #entries = new Map<string, Entry>();
  readonly #o: LimiterOptions;
  readonly #now: () => number;

  constructor(options: Partial<LimiterOptions> = {}, now: () => number = Date.now) {
    this.#o = { ...DEFAULT_LIMITS, ...options };
    this.#now = now;
  }

  #live(ip: string): Entry | undefined {
    const e = this.#entries.get(ip);
    if (e && this.#now() - e.first >= this.#o.windowMs) {
      this.#entries.delete(ip);
      return undefined;
    }
    return e;
  }

  /** Milliseconds until this IP may try again; 0 when it may try now. */
  blockedFor(ip: string): number {
    const e = this.#live(ip);
    if (!e || e.failures < this.#o.max) return 0;
    return Math.max(0, e.first + this.#o.windowMs - this.#now());
  }

  /** Record a failure; returns the delay to apply before answering. */
  fail(ip: string): number {
    let e = this.#live(ip);
    if (!e) {
      if (this.#entries.size >= this.#o.capacity) this.#evict();
      e = { first: this.#now(), failures: 0 };
      this.#entries.set(ip, e);
    }
    e.failures++;
    return Math.min(this.#o.baseDelayMs * 2 ** (e.failures - 1), this.#o.maxDelayMs);
  }

  succeed(ip: string): void {
    this.#entries.delete(ip);
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Drop expired records; if still full, the oldest (Map keeps insertion order). */
  #evict(): void {
    const t = this.#now();
    for (const [ip, e] of this.#entries) if (t - e.first >= this.#o.windowMs) this.#entries.delete(ip);
    while (this.#entries.size >= this.#o.capacity) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }
}
