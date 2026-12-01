import type { AppConfig } from './config.js';
import type { SysDbReader } from './sysdb/types.js';

export type ReaderFactory = (app: AppConfig) => SysDbReader;

/** What views may know about an app. Never includes connection strings. */
export interface AppInfo {
  id: string;
  name: string;
  /** Writer language hint for decoding payloads whose serialization column is NULL. */
  language?: AppConfig['language'];
}

/** Configured apps plus one lazily created reader per app. */
export class AppRegistry {
  readonly #apps: Map<string, AppConfig>;
  readonly #readers = new Map<string, SysDbReader>();
  readonly #factory: ReaderFactory;

  constructor(apps: readonly AppConfig[], factory: ReaderFactory) {
    this.#apps = new Map(apps.map((a) => [a.id, a]));
    this.#factory = factory;
  }

  list(): AppInfo[] {
    return [...this.#apps.values()].map(({ id, name, language }) => ({ id, name, language }));
  }

  info(id: string): AppInfo | undefined {
    const a = this.#apps.get(id);
    return a ? { id: a.id, name: a.name, language: a.language } : undefined;
  }

  reader(id: string): SysDbReader | undefined {
    let r = this.#readers.get(id);
    if (r) return r;
    const app = this.#apps.get(id);
    if (!app) return undefined;
    r = this.#factory(app);
    this.#readers.set(id, r);
    return r;
  }

  async close(): Promise<void> {
    const readers = [...this.#readers.values()];
    this.#readers.clear();
    await Promise.allSettled(readers.map((r) => r.close()));
  }
}
