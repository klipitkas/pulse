#!/usr/bin/env node
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { loadConfig, type AppConfig } from './config.js';
import { AppRegistry, type ReaderFactory } from './registry.js';
import { LiveHubs } from './web/live.js';
import { isDev } from './web/static.js';
import { authStartupNotes } from './web/auth.js';

/**
 * PULSE_FAKE=1 serves a single "demo" app backed by the in-memory fake reader (no database).
 * Useful for UI work and screenshots.
 */
const fake = process.env.PULSE_FAKE === '1';

async function main(): Promise<void> {
  // Fake mode ignores config files: its one app comes from PULSE_APPS.
  const config = fake
    ? loadConfig({ ...process.env, PULSE_CONFIG: undefined, PULSE_APPS: JSON.stringify([{ id: 'demo', name: 'demo', databaseUrl: 'fake://demo' }]) }, { configPaths: [] })
    : loadConfig(process.env);
  if (config.configFile) console.info(`[pulse] config file: ${config.configFile}`);

  let factory: ReaderFactory;
  if (fake) {
    const { FakeReader } = await import('./web/fake-reader.js');
    factory = () => new FakeReader({ live: true });
  } else {
    const { createSysDbReader } = await import('./sysdb/adapter.js');
    factory = (app: AppConfig) => createSysDbReader(app, { queryTimeoutMs: config.queryTimeoutMs });
  }

  const registry = new AppRegistry(config.apps, factory);
  const hubs = new LiveHubs((id) => registry.reader(id)!);
  const { createActionService } = await import('./actions/index.js');
  let actions;
  if (fake) {
    // Real planning/gating/audit logic; the DBOS client and audit table are in-memory stand-ins.
    const { fakeClientFactory, memoryAuditStore } = await import('./web/fake-actions.js');
    const audit = memoryAuditStore();
    actions = createActionService(config, {
      readerFor: (id) => registry.reader(id)!,
      clientFactory: fakeClientFactory((id) => registry.reader(id) as unknown as import('./web/fake-reader.js').FakeReader),
      auditFactory: () => audit,
    });
  } else {
    actions = createActionService(config, { readerFor: (id) => registry.reader(id)! });
  }
  // Pulse's own database: migrated before serving; startup fails if it's configured but unusable.
  let store: import('./store/db.js').PulseStore | undefined;
  let pruneTimer: NodeJS.Timeout | undefined;
  if (config.pulseDatabaseUrl) {
    const { openPulseStore } = await import('./store/db.js');
    try {
      const opened = await openPulseStore(config.pulseDatabaseUrl, { queryTimeoutMs: config.queryTimeoutMs });
      console.info(`[pulse] pulse database: ${opened.migrated.length ? `applied migration(s) ${opened.migrated.join(', ')}` : 'schema up to date'}`);
      store = opened;
    } catch (err) {
      throw new Error(`PULSE_DATABASE_URL: could not connect or migrate: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
    const s = store;
    const prune = () => s.sessions.prune(new Date()).catch((err: unknown) => console.warn(`[pulse] session cleanup failed: ${err instanceof Error ? err.message : String(err)}`));
    void prune();
    pruneTimer = setInterval(prune, 3_600_000);
    pruneTimer.unref();
  }
  const app = createApp({ config, registry, hubs, actions, store, gallery: fake && isDev() });

  const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
    // App ids and names only; database URLs are never logged.
    console.info(
      `[pulse] listening on http://${info.address}:${info.port} (${fake ? 'fake data' : `${config.apps.length} app(s): ${config.apps.map((a) => a.id).join(', ')}`}, ` +
        `${config.actionsEnabled ? 'actions enabled' : 'read-only'})`,
    );
    for (const n of authStartupNotes(config)) (n.level === 'warn' ? console.warn : console.info)(`[pulse] ${n.text}`);
  });

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.info(`[pulse] ${signal}: shutting down`);
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    hubs.closeAll(); // ends open SSE streams so server.close() can finish
    server.close(() => {
      clearInterval(pruneTimer);
      Promise.allSettled([actions.close(), registry.close(), store?.close()])
        .then(() => undefined)
        .catch((err: unknown) => console.error('[pulse] error closing readers:', err instanceof Error ? err.message : err))
        .finally(() => process.exit(0));
    });
    // Idle keep-alive sockets would otherwise hold server.close() open; force-close stalled sockets after a short drain window so DB pools always close cleanly.
    if ('closeIdleConnections' in server) server.closeIdleConnections();
    if ('closeAllConnections' in server) {
      const drain = setTimeout(() => server.closeAllConnections(), 3_000);
      drain.unref();
    }
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  // Config errors can quote values; print only the message, which never includes resolved URLs.
  console.error(`[pulse] failed to start: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
