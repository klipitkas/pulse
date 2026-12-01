import type { SysDbReader } from '../sysdb/types.js';
import { logRateLimited, summarizeError } from './errors.js';

export interface LiveHubOptions {
  /** How often to ask the reader for its change token while clients are connected. */
  intervalMs?: number;
  /** Max concurrent SSE clients for this app. */
  maxClients?: number;
}

interface Client {
  change: () => void;
  close: () => void;
}

/**
 * One per app. While at least one SSE client is connected it polls `changeToken()` once per
 * interval (never overlapping) and tells every client when the token moves. So N viewers cost
 * one cheap query per second, and zero when nobody is watching.
 */
export class LiveHub {
  readonly #reader: () => SysDbReader;
  readonly #name: string;
  readonly #intervalMs: number;
  readonly maxClients: number;
  readonly #clients = new Set<Client>();
  #timer: NodeJS.Timeout | undefined;
  #last: string | undefined;
  #failing = false;
  /** Number of changeToken() calls made; exposed for tests. */
  checks = 0;

  constructor(reader: () => SysDbReader, opts: LiveHubOptions & { name?: string } = {}) {
    this.#reader = reader;
    this.#name = opts.name ?? 'app';
    this.#intervalMs = opts.intervalMs ?? 1_000;
    this.maxClients = opts.maxClients ?? 200;
  }

  get size(): number {
    return this.#clients.size;
  }

  get running(): boolean {
    return this.#timer !== undefined;
  }

  /**
   * The last change token seen while checking, or undefined when nobody is watching (then nothing
   * vouches for freshness, and shared reads fall back to their time limit alone).
   */
  get token(): string | undefined {
    return this.#timer !== undefined && !this.#failing ? this.#last : undefined;
  }

  /** Returns an unsubscribe function, or null when the app is at its connection cap. */
  /**
   * `change` runs on every token change; `close` runs if the hub shuts down (server stopping).
   * Returns an unsubscribe function, or null when the app is at its connection cap.
   */
  subscribe(change: () => void, close: () => void = () => {}): (() => void) | null {
    if (this.#clients.size >= this.maxClients) return null;
    const client = { change, close };
    this.#clients.add(client);
    if (!this.#timer) this.#schedule(0);
    return () => {
      this.#clients.delete(client);
      if (this.#clients.size === 0) this.#stopTimer();
    };
  }

  /** Disconnect every client and stop checking. */
  close(): void {
    const clients = [...this.#clients];
    this.#clients.clear();
    this.#stopTimer();
    for (const c of clients) c.close();
  }

  #stopTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#last = undefined;
    this.#failing = false;
  }

  #schedule(delay: number): void {
    this.#timer = setTimeout(() => void this.#tick(), delay);
    this.#timer.unref();
  }

  async #tick(): Promise<void> {
    try {
      this.checks++;
      const token = await this.#reader().changeToken();
      // A recovery after errors also counts as a change: the page may be showing an error panel.
      const changed = (this.#last !== undefined && token !== this.#last) || this.#failing;
      // Record the new token before telling clients, so the refreshes they send read under it.
      this.#last = token;
      this.#failing = false;
      if (changed) this.#broadcast();
    } catch (err) {
      logRateLimited(this.#name, `[pulse] app=${this.#name} change check failed: ${summarizeError(err)}`);
      this.#failing = true;
    }
    if (this.#timer && this.#clients.size > 0) this.#schedule(this.#intervalMs);
  }

  #broadcast(): void {
    for (const c of this.#clients) {
      try {
        c.change();
      } catch {
        // one broken client must not stop the others
      }
    }
  }
}

/** Lazily creates one hub per app id. */
export class LiveHubs {
  readonly #hubs = new Map<string, LiveHub>();
  readonly #reader: (appId: string) => SysDbReader;
  readonly #opts: LiveHubOptions;

  constructor(reader: (appId: string) => SysDbReader, opts: LiveHubOptions = {}) {
    this.#reader = reader;
    this.#opts = opts;
  }

  get(appId: string): LiveHub {
    let h = this.#hubs.get(appId);
    if (!h) {
      h = new LiveHub(() => this.#reader(appId), { ...this.#opts, name: appId });
      this.#hubs.set(appId, h);
    }
    return h;
  }

  closeAll(): void {
    for (const h of this.#hubs.values()) h.close();
  }
}
