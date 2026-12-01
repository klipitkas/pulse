// Contract between the compose stack (compose.yaml, demo/) and integration tests.
// `docker compose up -d` exposes Postgres on localhost:${PULSE_TEST_PG_PORT:-5433}.
// One system DB per demo app; each app runs a pinned DBOS version.
import postgres from 'postgres';

export const PG_PORT = Number(process.env.PULSE_TEST_PG_PORT ?? 5433);
export const PG_HOST = process.env.PULSE_TEST_PG_HOST ?? 'localhost';

export interface DemoApp {
  id: string;
  language: 'ts' | 'py';
  dbosVersion: string;
  database: string;
}

export const DEMO_APPS: DemoApp[] = [
  { id: 'demo-ts4', language: 'ts', dbosVersion: '4.27', database: 'demo_ts4' },
  { id: 'demo-ts5', language: 'ts', dbosVersion: '5.7', database: 'demo_ts5' },
  { id: 'demo-py2', language: 'py', dbosVersion: '2.31.1', database: 'demo_py2' },
  { id: 'demo-py3', language: 'py', dbosVersion: '3.7.0', database: 'demo_py3' },
];

/** Read-only role, as Pulse uses for views. */
export const readOnlyUrl = (db: string) => `postgres://pulse_ro:pulse_ro@${PG_HOST}:${PG_PORT}/${db}`;
/** Superuser, for test setup only. */
export const adminUrl = (db: string) => `postgres://postgres:postgres@${PG_HOST}:${PG_PORT}/${db}`;
/** Role the action service uses (writes via DBOSClient). */
export const actionsUrl = (db: string) => `postgres://pulse_actions:pulse_actions@${PG_HOST}:${PG_PORT}/${db}`;

/** TS 5.x / Py 3.x run the new system schema (136); older pins run schema 108. */
export const isNewSchema = (app: DemoApp) => (app.language === 'ts' ? app.dbosVersion.startsWith('5.') : app.dbosVersion.startsWith('3.'));

/** Why `url` can't be reached, or undefined when it can. Suites skip themselves on a reason. */
export async function unreachableReason(url: string): Promise<string | undefined> {
  const sql = postgres(url, { max: 1, connect_timeout: 3, onnotice: false });
  try {
    await sql`SELECT 1`;
    return undefined;
  } catch (e) {
    // A refused connection to several addresses is an AggregateError with an empty message.
    const err = e as { message?: string; code?: string; errors?: { message?: string }[] };
    return err.message || err.errors?.map((x) => x.message).join('; ') || err.code || 'connection failed';
  } finally {
    await sql.end({ timeout: 1 });
  }
}
