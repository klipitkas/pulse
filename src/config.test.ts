import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findConfigFile, loadConfig } from './config.js';

const dir = mkdtempSync(join(tmpdir(), 'pulse-config-'));
let n = 0;
function file(text: string, ext = 'yaml'): string {
  const p = join(dir, `c${n++}.${ext}`);
  writeFileSync(p, text);
  return p;
}
/** loadConfig with a file and no discovery of ./config.yaml or /etc. */
const load = (text: string, env: NodeJS.ProcessEnv = {}) => loadConfig({ ...env, PULSE_CONFIG: file(text) }, { configPaths: [] });

const APPS = `
apps:
  - id: shop
    name: Shop
    database: \${SHOP_DB}
    actionsDatabase: env:SHOP_ACTIONS_DB
    language: ts
`;
const DBS = { SHOP_DB: 'postgres://ro@h/shop', SHOP_ACTIONS_DB: 'postgres://act@h/shop' };

const OIDC = `
auth:
  mode: oidc
  database: \${PULSE_DB:-postgres://pulse@h/pulse}
  publicUrl: https://pulse.example.com/
  admins: [keycloak:Alice, octocat]
  cookieSecure: false
  providers:
    - id: keycloak
      type: oidc
      name: Keycloak
      issuer: https://kc.example.com/realms/main
      clientId: pulse
      clientSecret: \${KC_SECRET}
      groupsClaim: groups
`;

describe('config file', () => {
  it('parses YAML and maps it onto the config', () => {
    const c = load(`server: { host: 0.0.0.0, port: 3100, actions: true, queryTimeoutMs: 5000, pollIntervalS: 2 }\n${APPS}${OIDC}`, { ...DBS, KC_SECRET: 's3cret' });
    expect(c).toMatchObject({ host: '0.0.0.0', port: 3100, actionsEnabled: true, queryTimeoutMs: 5000, pollIntervalS: 2, admins: ['keycloak:alice', 'octocat'] });
    expect(c.apps).toEqual([
      { id: 'shop', name: 'Shop', databaseUrl: DBS.SHOP_DB, actionsDatabaseUrl: DBS.SHOP_ACTIONS_DB, auditDatabaseUrl: undefined, schema: 'dbos', language: 'ts' },
    ]);
    expect(c.pulseDatabaseUrl).toBe('postgres://pulse@h/pulse');
    expect(c.auth).toMatchObject({ mode: 'oidc', publicUrl: 'https://pulse.example.com', cookieSecure: false, providers: [{ id: 'keycloak', clientSecret: 's3cret' }] });
  });

  it('interpolates ${VAR} and ${VAR:-default}; a missing var names the YAML path, never a value', () => {
    expect(() => load(APPS + OIDC, DBS)).toThrow(/auth\.providers\[0\]\.clientSecret: env var KC_SECRET is not set/);
    expect(() => load(APPS, { SHOP_ACTIONS_DB: 'x' })).toThrow(/apps\[0\]\.database: env var SHOP_DB is not set/);
    expect(load(APPS + OIDC, { ...DBS, KC_SECRET: 'k', PULSE_DB: 'postgres://other@h/p' }).pulseDatabaseUrl).toBe('postgres://other@h/p');
    expect(() => load(APPS, { SHOP_DB: 'x' })).toThrow(/SHOP_ACTIONS_DB/); // env: refs still resolved
    try {
      load(`server:\n  port: \${P}\n${APPS}`, { ...DBS, P: 'not-a-port-secret' });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).toMatch(/server\.port/);
      expect(String(err)).not.toMatch(/not-a-port-secret/);
    }
  });

  it('env vars override the file for scalars', () => {
    const c = load(`server: { host: 0.0.0.0, port: 3100, actions: true }\n${APPS}`, { ...DBS, PORT: '4000', ACTIONS_ENABLED: 'false' });
    expect(c).toMatchObject({ host: '0.0.0.0', port: 4000, actionsEnabled: false });
  });

  it('refuses apps or providers from both the file and env JSON', () => {
    expect(() => load(APPS, { ...DBS, PULSE_APPS: '[]' })).toThrow(/configured twice.*PULSE_APPS; set one/);
    expect(() => load(APPS, { ...DBS, PULSE_APP_DATABASE_URL: 'postgres://x' })).toThrow(/set one/);
    expect(() => load(APPS + OIDC, { ...DBS, KC_SECRET: 'k', AUTH_PROVIDERS: '[]' })).toThrow(/auth\.providers.*AUTH_PROVIDERS; set one/);
    // Without a file list, the env JSON is used.
    expect(load(`server: { port: 3001 }`, { PULSE_APPS: '[{"id":"a","name":"A","databaseUrl":"postgres://x"}]' }).apps[0]!.id).toBe('a');
  });

  it('rejects unknown keys, bad values, duplicate keys and custom tags, with the YAML path', () => {
    expect(() => load(`sever: { port: 1 }\n${APPS}`, DBS)).toThrow(/sever/);
    expect(() => load(`${APPS}    databse: x\n`, DBS)).toThrow(/apps\[0\].*databse/);
    expect(() => load(`server: { port: 70000 }\n${APPS}`, DBS)).toThrow(/server\.port: /);
    expect(() => load(`apps:\n  - { id: Bad Id, name: X, database: postgres://x }`)).toThrow(/apps\[0\]\.id: /);
    expect(() => load(`${APPS}auth:\n  mode: oidc\n  database: x\n  publicUrl: https://p.example\n  providers:\n    - { id: kc, type: oidc, name: K, issuer: 'http://idp.example', clientId: a, clientSecret: b }\n`, DBS)).toThrow(
      /auth\.providers: provider "kc" issuer must be https/,
    );
    expect(() => load(`${APPS}auth:\n  mode: oidc\n  database: x\n  publicUrl: https://p.example\n  providers:\n    - { id: kc, type: oidc, name: K, issuer: 'http://127.example.com', clientId: a, clientSecret: b }\n`, DBS)).toThrow(
      /auth\.providers: provider "kc" issuer must be https/,
    );
    expect(() => load(`${APPS}auth:\n  mode: oidc\n  database: x\n  publicUrl: https://p.example\n  providers:\n    - { id: gh, type: github, name: G, webUrl: 'http://ghe.example', clientId: a, clientSecret: b }\n`, DBS)).toThrow(
      /auth\.providers: provider "gh" webUrl must be https/,
    );
    expect(() => load(`${APPS}auth:\n  mode: oidc\n  database: x\n  publicUrl: ftp://p.example\n  providers:\n    - { id: gh, type: github, name: G, clientId: a, clientSecret: b }\n`, DBS)).toThrow(
      /must use https:\/\/ or http:\/\//,
    );
    expect(() => load(`${APPS}auth:\n  mode: oidc\n  database: x\n  publicUrl: https://p.example\n  providers:\n    - { id: kc, type: oidc, name: K, clientId: a, clientSecret: b }\n`, DBS)).toThrow(
      /auth\.providers\[0\]\.issuer: /,
    );
    expect(() => load(`server: { port: 1 }\nserver: { port: 2 }\n${APPS}`, DBS)).toThrow(/unique|duplicate/i);
    expect(() => load(`server: { host: !secret x }\n${APPS}`, DBS)).toThrow(/tag/i);
    expect(() => load(`${APPS}auth: { mode: password }`, DBS)).toThrow(/auth\.password\.hash \(ADMIN_PASSWORD_HASH\)/);
  });

  it('still reads the legacy JSON file', () => {
    const p = file(JSON.stringify({ apps: [{ id: 'a', name: 'A', databaseUrl: 'env:A_DB', actionsDatabaseUrl: 'postgres://act' }] }), 'json');
    const c = loadConfig({ PULSE_CONFIG: p, A_DB: 'postgres://ro' }, { configPaths: [] });
    expect(c.apps[0]).toMatchObject({ id: 'a', databaseUrl: 'postgres://ro', actionsDatabaseUrl: 'postgres://act' });
    expect(c.configFile).toBe(p);
  });

  it('discovers PULSE_CONFIG, then the candidates in order; none means env-only', () => {
    const cwd = file('{}');
    const etc = file('{}');
    const missing = join(dir, 'nope.yaml');
    expect(findConfigFile({ PULSE_CONFIG: '/x/explicit.yaml' }, [cwd, etc])).toBe('/x/explicit.yaml');
    expect(findConfigFile({}, [cwd, etc])).toBe(cwd);
    expect(findConfigFile({}, [missing, etc])).toBe(etc);
    expect(findConfigFile({}, [missing])).toBeUndefined();
    expect(loadConfig({ PULSE_APP_DATABASE_URL: 'postgres://x' }, { configPaths: [missing] }).configFile).toBeUndefined();
    expect(loadConfig({ DBOS_SYSTEM_DATABASE_URL: 'postgres://dbos-sys' }, { configPaths: [missing] }).apps[0]!.databaseUrl).toBe('postgres://dbos-sys');
    expect(() => loadConfig({ PULSE_CONFIG: missing })).toThrow(/ENOENT/);
  });
});
