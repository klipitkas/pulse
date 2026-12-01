import type { SysDbReader, WorkflowFilter } from '../sysdb/types.js';

export interface SharedReadsOptions {
  /** How long a result is reused while the app's change token stays the same. */
  ttlMs?: number;
  /** Most entries kept (least recently used go first). */
  maxEntries?: number;
  /** Clock, injectable for tests. */
  now?: () => number;
}

interface Entry {
  token: string | undefined;
  at: number;
  value: Promise<unknown>;
}

/**
 * Reads shared across requests. A change event wakes every viewer of an
 * app at once, and each re-fetches the same fragments: with this, viewers of the same view share one
 * in-flight read (single-flight), and its result is reused for `ttlMs` as long as the app's change
 * token hasn't moved. N viewers then cost one query set per distinct view and change. Bounded (LRU);
 * failures are never kept. A token only exists while the app's LiveHub is checking (someone is
 * connected); it moves within about a second of a write, which bounds how stale a shared read can be.
 */
export class SharedReads {
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();
  readonly #inflight = new Map<string, Promise<unknown>>();
  /** Reads actually started (cache misses); exposed for tests. */
  loads = 0;

  constructor(opts: SharedReadsOptions = {}) {
    this.#ttlMs = opts.ttlMs ?? 1_000;
    this.#max = opts.maxEntries ?? 200;
    this.#now = opts.now ?? Date.now;
  }

  get size(): number {
    return this.#entries.size;
  }

  /**
   * The value for `key` read under change token `token`: shared while fresh, else loaded. Without a
   * token (e.g. polling fallback when SSE is blocked), concurrent calls still coalesce in-flight
   * onto one DB read without caching after completion.
   */
  get<T>(key: string, token: string | undefined, load: () => Promise<T>): Promise<T> {
    if (token === undefined) {
      const running = this.#inflight.get(key);
      if (running) return running as Promise<T>;
      const p = load().finally(() => {
        if (this.#inflight.get(key) === p) this.#inflight.delete(key);
      });
      this.#inflight.set(key, p);
      return p;
    }
    const now = this.#now();
    const hit = this.#entries.get(key);
    if (hit) {
      this.#entries.delete(key);
      if (hit.token === token && now - hit.at < this.#ttlMs) {
        this.#entries.set(key, hit); // most recently used last
        return hit.value as Promise<T>;
      }
    }
    this.loads++;
    const entry: Entry = { token, at: now, value: load() };
    entry.value.catch(() => {
      if (this.#entries.get(key) === entry) this.#entries.delete(key);
    });
    this.#entries.set(key, entry);
    while (this.#entries.size > this.#max) this.#entries.delete(this.#entries.keys().next().value!);
    return entry.value as Promise<T>;
  }
}

/**
 * A filter as a cache key. Time bounds are relative to "now" (24h, 1h…), so they are compared at
 * one-second resolution: requests within the same second share, which is within the reuse window.
 */
export function filterKey(f: WorkflowFilter): string {
  const sec = (ms: number | undefined) => (ms === undefined ? undefined : Math.floor(ms / 1000));
  const sorted = (v: string[] | undefined) => (v?.length ? [...v].sort() : undefined);
  return JSON.stringify([
    sorted(f.status),
    sorted(f.name),
    sorted(f.queue),
    sorted(f.appVersion),
    sorted(f.executor),
    f.idPrefix,
    sec(f.createdFrom),
    sec(f.createdTo),
    f.parentId,
  ]);
}

/**
 * `reader` with its live-refresh reads shared through `cache` (keyed by app, method and arguments,
 * and the app's current change token). Everything else passes through.
 */
export function sharedReader(reader: SysDbReader, appId: string, cache: SharedReads, token: () => string | undefined): SysDbReader {
  const shared = <T>(key: string, load: () => Promise<T>) => cache.get(`${appId}\u0000${key}`, token(), load);
  const overrides: Partial<SysDbReader> = {
    statusCounts: (f) => shared(`counts:${filterKey(f)}`, () => reader.statusCounts(f)),
    listWorkflows: (f, cursor, limit) => shared(`list:${filterKey(f)}:${cursor ?? ''}:${limit ?? ''}`, () => reader.listWorkflows(f, cursor, limit)),
    queues: () => shared('queues', () => reader.queues()),
  };
  // A proxy rather than a copy: other methods (and class readers with private state) keep `this`.
  return new Proxy(reader, {
    get(target, prop) {
      if (Object.hasOwn(overrides, prop)) return overrides[prop as keyof SysDbReader];
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
