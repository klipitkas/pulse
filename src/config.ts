import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { readConfigFile, issueText, type FileConfig } from './config-file.js';
import { isLoopbackHost, TrustList } from './auth/net.js';
import { parseHash } from './auth/password.js';
import { parseAdmins } from './auth/bootstrap.js';

/**
 * Configuration: a YAML file (src/config-file.ts; PULSE_CONFIG, else ./config.yaml, else
 * /etc/pulse/config.yaml) and/or env vars. Env vars override the file's scalar settings. Apps come from
 * exactly one of: the file's `apps`, PULSE_APPS (JSON array), or the single-app shorthand
 * PULSE_APP_NAME + PULSE_APP_DATABASE_URL (+ PULSE_SCHEMA, PULSE_APPLICATION_NAME).
 * A DB URL or client secret may be given as "env:VAR_NAME" to keep it out of the config.
 *
 * PULSE_DATABASE_URL is Pulse's own database (users, sessions, grants; src/store), not an app's.
 */

const appSchema = z.object({
  /** Slug used in URLs and the switcher. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  name: z.string().min(1),
  /** System DB URL for reads (use a read-only role). */
  databaseUrl: z.string().min(1),
  /** System DB URL for actions (DBOSClient); falls back to databaseUrl. */
  actionsDatabaseUrl: z.string().min(1).optional(),
  /** Where Pulse's audit log (schema `pulse`) lives; defaults to the actions connection. */
  auditDatabaseUrl: z.string().min(1).optional(),
  /** DBOS system schema; DBOS default is "dbos". */
  schema: z.string().regex(/^[A-Za-z_][A-Za-z0-9_$]{0,62}$/).default('dbos'),
  /** Scope to one application on a shared system DB (rows with this application_name or NULL). */
  applicationName: z.string().optional(),
  /** Language hint for decoding rows whose serialization column is NULL. */
  language: z.enum(['ts', 'py', 'go', 'java']).optional(),
});
export type AppConfig = z.infer<typeof appSchema>;

const URL_KEYS = { database: 'databaseUrl', actionsDatabase: 'actionsDatabaseUrl', auditDatabase: 'auditDatabaseUrl' } as const;
/** An app in the config file: `database` etc. instead of `databaseUrl` (the old names are still accepted), no unknown keys. */
const fileAppSchema = z
  .preprocess(
    (v) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
      const o: Record<string, unknown> = { ...v };
      for (const [k, legacy] of Object.entries(URL_KEYS))
        if (legacy in o && !(k in o)) {
          o[k] = o[legacy];
          delete o[legacy];
        }
      return o;
    },
    appSchema
      .omit({ databaseUrl: true, actionsDatabaseUrl: true, auditDatabaseUrl: true })
      .extend({ database: appSchema.shape.databaseUrl, actionsDatabase: appSchema.shape.actionsDatabaseUrl, auditDatabase: appSchema.shape.auditDatabaseUrl })
      .strict(),
  )
  .transform(({ database, actionsDatabase, auditDatabase, ...a }) => ({ ...a, databaseUrl: database, actionsDatabaseUrl: actionsDatabase, auditDatabaseUrl: auditDatabase }));

const providerBase = {
  /** Used in URLs (/auth/<id>/callback) and as the identity/group prefix ("keycloak:ops"). */
  id: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, 'lowercase letters, digits and dashes')
    .refine((id) => id !== 'password' && id !== 'proxy', 'is reserved'),
  /** Button label: "Continue with <name>". */
  name: z.string().trim().min(1).max(40),
  clientId: z.string().min(1),
  /** "env:VAR" (recommended) or the literal secret. */
  clientSecret: z.string().min(1),
  /** Only these email domains (verified emails) may sign in. */
  allowedDomains: z.array(z.string().trim().toLowerCase().min(1)).optional(),
  /** Only members of at least one of these groups (as the provider names them) may sign in. */
  allowedGroups: z.array(z.string().min(1)).optional(),
};

const oidcProviderSchema = z.object({
  ...providerBase,
  type: z.literal('oidc'),
  issuer: z.url(),
  scopes: z.array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/)).default(['openid', 'profile', 'email']),
  /** Claim with the user's groups (ID token, else userinfo). Unset: no groups from this provider. */
  groupsClaim: z.string().min(1).optional(),
  /** Treat the email as verified even without `email_verified: true` (some IdPs never send it). */
  trustEmail: z.boolean().default(false),
  /** Allow an http:// issuer that isn't loopback (e.g. a container-internal hostname). */
  allowHttp: z.boolean().default(false),
});

const githubProviderSchema = z.object({
  ...providerBase,
  type: z.literal('github'),
  /** Sign-in only for members of one of these organizations (logins, case-insensitive). */
  allowedOrgs: z.array(z.string().min(1)).optional(),
  /** Teams as groups ("org/team-slug"); organizations are always groups ("org"). */
  teamsAsGroups: z.boolean().default(true),
  /** GitHub Enterprise Server: https://github.example.com and https://github.example.com/api/v3. */
  webUrl: z.url().default('https://github.com'),
  apiUrl: z.url().default('https://api.github.com'),
  /** Allow http:// webUrl/apiUrl on non-loopback hosts (e.g. container-internal test stubs). */
  allowHttp: z.boolean().default(false),
});

const providerSchema = z.discriminatedUnion('type', [oidcProviderSchema, githubProviderSchema]);
export type OidcProviderConfig = z.infer<typeof oidcProviderSchema>;
export type GithubProviderConfig = z.infer<typeof githubProviderSchema>;
export type ProviderConfig = OidcProviderConfig | GithubProviderConfig;

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;

const envSchema = z.object({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  ACTIONS_ENABLED: z.stringbool().default(false),
  AUTH_MODE: z.enum(['none', 'password', 'proxy', 'oidc']).default('none'),
  /** AUTH_MODE=oidc: JSON array of login providers (docs/AUTH.md). */
  AUTH_PROVIDERS: z.string().optional(),
  /** AUTH_MODE=oidc: Pulse's external URL, for the callback (<PUBLIC_URL>/auth/<id>/callback). */
  PUBLIC_URL: z.url().optional(),
  /** AUTH_MODE=oidc: also offer the ADMIN_USER password form (break-glass). */
  AUTH_PASSWORD_LOGIN: z.stringbool().default(false),
  /** Bootstrap admins: provider:username, emails or GitHub logins. */
  PULSE_ADMINS: z.string().optional(),
  /** User name for AUTH_MODE=password (the single admin). */
  // eslint-disable-next-line no-control-regex
  ADMIN_USER: z.string().trim().min(1).max(64).regex(/^[^\s\u0000-\u001f]+$/, 'no spaces or control characters').default('admin'),
  /** scrypt hash for AUTH_MODE=password: `npm run hash-password` (format in src/auth/password.ts). */
  ADMIN_PASSWORD_HASH: z.string().optional(),
  SESSION_SECRET: z.string().min(32).optional(),
  /** Secure flag on cookies: auto (when the request is HTTPS), or forced on/off. */
  COOKIE_SECURE: z.enum(['auto', 'true', 'false']).default('auto'),
  /** Header carrying the user for AUTH_MODE=proxy, e.g. X-Forwarded-User. */
  AUTH_PROXY_HEADER: z.string().regex(HEADER_NAME).default('X-Forwarded-User'),
  /** Optional header with the user's email (display only) for AUTH_MODE=proxy. */
  AUTH_PROXY_EMAIL_HEADER: z.string().regex(HEADER_NAME).optional(),
  /** Optional header with the user's groups (comma list) for AUTH_MODE=proxy. */
  AUTH_PROXY_GROUPS_HEADER: z.string().regex(HEADER_NAME).optional(),
  /** Comma-separated IPs/CIDRs of reverse proxies. Required for proxy mode; in password mode, enables X-Forwarded-For for the login rate limit. */
  TRUSTED_PROXIES: z.string().optional(),
  /** Postgres statement_timeout for reads, ms. */
  QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  POLL_INTERVAL_S: z.coerce.number().int().min(1).default(5),
  PULSE_APPS: z.string().optional(),
  PULSE_CONFIG: z.string().optional(),
  PULSE_APP_NAME: z.string().optional(),
  /** Pulse's own database (schema pulse_app). Required for AUTH_MODE=oidc. */
  PULSE_DATABASE_URL: z.string().optional(),
  /** Single-app shorthand: the app's system database (also falls back to DBOS_SYSTEM_DATABASE_URL). */
  PULSE_APP_DATABASE_URL: z.string().optional(),
  DBOS_SYSTEM_DATABASE_URL: z.string().optional(),
  PULSE_SCHEMA: z.string().optional(),
  PULSE_APPLICATION_NAME: z.string().optional(),
});

export type CookieSecure = 'auto' | boolean;

export type AuthConfig =
  | { mode: 'none' }
  | { mode: 'password'; user: string; hash: string; sessionSecret: string; cookieSecure: CookieSecure; trustedProxies?: TrustList }
  | { mode: 'proxy'; header: string; emailHeader?: string; groupsHeader?: string; trustedProxies: TrustList; cookieSecure: CookieSecure }
  | {
      mode: 'oidc';
      providers: ProviderConfig[];
      /** Origin + base path, no trailing slash. */
      publicUrl: string;
      /** Break-glass password login (AUTH_PASSWORD_LOGIN=true). */
      password?: { user: string; hash: string };
      /** Keys the login-transaction cookie; random per process when unset. */
      sessionSecret?: string;
      cookieSecure: CookieSecure;
      trustedProxies?: TrustList;
    };

export interface Config {
  host: string;
  port: number;
  actionsEnabled: boolean;
  auth: AuthConfig;
  /** PULSE_DATABASE_URL (never logged). */
  pulseDatabaseUrl?: string;
  /** PULSE_ADMINS, lowercased. */
  admins: string[];
  queryTimeoutMs: number;
  pollIntervalS: number;
  apps: AppConfig[];
  /** The config file that was loaded, if any (path only; for the startup log). */
  configFile?: string;
}

/** Where Pulse looks for a config file when PULSE_CONFIG is unset; the first that exists wins. */
export const DEFAULT_CONFIG_PATHS = ['config.yaml', '/etc/pulse/config.yaml'];

/** PULSE_CONFIG (must exist), else the first existing candidate, else none (env-only). */
export function findConfigFile(env: NodeJS.ProcessEnv, candidates: readonly string[] = DEFAULT_CONFIG_PATHS): string | undefined {
  if (env.PULSE_CONFIG?.trim()) return env.PULSE_CONFIG;
  return candidates.map((c) => resolve(c)).find((c) => existsSync(c));
}

function resolveEnvRef(value: string, env: NodeJS.ProcessEnv): string {
  if (!value.startsWith('env:')) return value;
  const name = value.slice(4);
  const v = env[name];
  if (!v) throw new Error(`Config refers to env var ${name}, which is not set`);
  return v;
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 63) || 'app';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, opts: { configPaths?: readonly string[] } = {}): Config {
  const configFile = findConfigFile(env, opts.configPaths);
  const file: FileConfig | undefined = configFile ? readConfigFile(configFile, env) : undefined;

  // Env vars override the file's scalars; `where` names a setting in errors (YAML path if it came from the file).
  const merged: NodeJS.ProcessEnv = { ...env };
  const fromFile = new Map<string, string>();
  for (const [key, { value, path }] of Object.entries(file?.scalars ?? {}))
    if (env[key] === undefined) {
      merged[key] = value;
      fromFile.set(key, path);
    }
  const where = (key: string) => fromFile.get(key) ?? (file?.names[key] ? `${file.names[key]} (${key})` : key);
  const parsedEnv = envSchema.safeParse(merged);
  if (!parsedEnv.success) {
    const issue = parsedEnv.error.issues[0]!;
    const key = String(issue.path[0] ?? '');
    throw new Error(`${key ? where(key) : '(env)'}: ${issue.message}`);
  }
  const e = parsedEnv.data;

  let rawApps: unknown[];
  if (file?.apps !== undefined) {
    const conflict = e.PULSE_APPS ? 'PULSE_APPS' : e.PULSE_APP_DATABASE_URL ? 'PULSE_APP_DATABASE_URL' : undefined;
    if (conflict) throw new Error(`Apps are configured twice: \`apps\` in ${configFile} and ${conflict}; set one`);
    const parsed = z.array(fileAppSchema).min(1).safeParse(file.apps);
    if (!parsed.success) throw new Error(issueText('apps', parsed.error.issues[0]));
    rawApps = parsed.data;
  } else if (e.PULSE_APPS) rawApps = z.array(z.unknown()).parse(JSON.parse(e.PULSE_APPS));
  else if (e.PULSE_APP_DATABASE_URL || e.DBOS_SYSTEM_DATABASE_URL) {
    const name = e.PULSE_APP_NAME ?? 'default';
    const databaseUrl = e.PULSE_APP_DATABASE_URL || e.DBOS_SYSTEM_DATABASE_URL!;
    rawApps = [{ id: slug(name), name, databaseUrl, schema: e.PULSE_SCHEMA, applicationName: e.PULSE_APPLICATION_NAME }];
  } else
    throw new Error(
      'No apps configured: add `apps` to config.yaml, or set PULSE_APPS, PULSE_APP_DATABASE_URL or DBOS_SYSTEM_DATABASE_URL' +
        (e.PULSE_DATABASE_URL ? ' (PULSE_DATABASE_URL is Pulse\'s own database now, not an app\'s)' : ''),
    );

  const apps = z.array(appSchema).min(1).parse(rawApps).map((a) => ({
    ...a,
    databaseUrl: resolveEnvRef(a.databaseUrl, env),
    actionsDatabaseUrl: a.actionsDatabaseUrl ? resolveEnvRef(a.actionsDatabaseUrl, env) : undefined,
    auditDatabaseUrl: a.auditDatabaseUrl ? resolveEnvRef(a.auditDatabaseUrl, env) : undefined,
  }));
  const ids = new Set<string>();
  for (const a of apps) {
    if (ids.has(a.id)) throw new Error(`Duplicate app id: ${a.id}`);
    ids.add(a.id);
  }

  let auth: Config['auth'];
  const cookieSecure: CookieSecure = e.COOKIE_SECURE === 'auto' ? 'auto' : e.COOKIE_SECURE === 'true';
  // Parsed here so a typo fails startup instead of every request.
  const trustedProxies = e.TRUSTED_PROXIES?.trim() ? TrustList.parse(e.TRUSTED_PROXIES) : undefined;
  if (e.AUTH_MODE === 'password') {
    if (!e.ADMIN_PASSWORD_HASH || !e.SESSION_SECRET) throw new Error(`AUTH_MODE=password needs ${where('ADMIN_PASSWORD_HASH')} and ${where('SESSION_SECRET')} (≥32 chars)`);
    if (!parseHash(e.ADMIN_PASSWORD_HASH)) throw new Error(`${where('ADMIN_PASSWORD_HASH')} is not a valid scrypt hash; generate one with \`npm run hash-password\``);
    auth = { mode: 'password', user: e.ADMIN_USER, hash: e.ADMIN_PASSWORD_HASH.trim(), sessionSecret: e.SESSION_SECRET, cookieSecure, trustedProxies };
  } else if (e.AUTH_MODE === 'proxy') {
    if (!trustedProxies?.size) throw new Error(`AUTH_MODE=proxy needs ${where('TRUSTED_PROXIES')} (IPs/CIDRs of the proxies allowed to set ${e.AUTH_PROXY_HEADER})`);
    auth = { mode: 'proxy', header: e.AUTH_PROXY_HEADER, emailHeader: e.AUTH_PROXY_EMAIL_HEADER, groupsHeader: e.AUTH_PROXY_GROUPS_HEADER, trustedProxies, cookieSecure };
  } else if (e.AUTH_MODE === 'oidc') {
    if (!e.PULSE_DATABASE_URL) throw new Error(`AUTH_MODE=oidc needs ${where('PULSE_DATABASE_URL')} (Pulse keeps users and sessions in its own database; see docs/AUTH.md)`);
    if (!e.PUBLIC_URL) throw new Error(`AUTH_MODE=oidc needs ${where('PUBLIC_URL')}, the address users reach Pulse at (e.g. https://pulse.example.com)`);
    let providers: ProviderConfig[];
    if (file?.providers !== undefined) {
      if (e.AUTH_PROVIDERS?.trim()) throw new Error(`Login providers are configured twice: \`auth.providers\` in ${configFile} and AUTH_PROVIDERS; set one`);
      providers = validateProviders(file.providers, env, 'auth.providers');
    } else providers = parseProviders(e.AUTH_PROVIDERS, env);
    let password: { user: string; hash: string } | undefined;
    if (e.AUTH_PASSWORD_LOGIN) {
      if (!e.ADMIN_PASSWORD_HASH || !parseHash(e.ADMIN_PASSWORD_HASH)) throw new Error(`${where('AUTH_PASSWORD_LOGIN')}=true needs a valid ${where('ADMIN_PASSWORD_HASH')} (\`npm run hash-password\`)`);
      password = { user: e.ADMIN_USER, hash: e.ADMIN_PASSWORD_HASH.trim() };
    }
    const pub = new URL(e.PUBLIC_URL);
    if (pub.protocol !== 'https:' && pub.protocol !== 'http:') throw new Error(`${where('PUBLIC_URL')} must use https:// or http://`);
    if (pub.search || pub.hash) throw new Error(`${where('PUBLIC_URL')} must not have a query or fragment`);
    auth = { mode: 'oidc', providers, publicUrl: `${pub.origin}${pub.pathname.replace(/\/+$/, '')}`, password, sessionSecret: e.SESSION_SECRET, cookieSecure, trustedProxies };
  } else auth = { mode: 'none' };

  return {
    host: e.HOST,
    port: e.PORT,
    actionsEnabled: e.ACTIONS_ENABLED,
    auth,
    pulseDatabaseUrl: e.PULSE_DATABASE_URL ? resolveEnvRef(e.PULSE_DATABASE_URL, env) : undefined,
    admins: parseAdmins(e.PULSE_ADMINS),
    queryTimeoutMs: e.QUERY_TIMEOUT_MS,
    pollIntervalS: e.POLL_INTERVAL_S,
    apps,
    configFile,
  };
}

/** AUTH_PROVIDERS: JSON array, validated, secrets resolved from env: refs, ids unique. */
export function parseProviders(raw: string | undefined, env: NodeJS.ProcessEnv): ProviderConfig[] {
  if (!raw?.trim()) throw new Error('AUTH_MODE=oidc needs login providers: `auth.providers` in config.yaml, or AUTH_PROVIDERS (a JSON array; see docs/AUTH.md)');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error('AUTH_PROVIDERS is not valid JSON');
  }
  return validateProviders(json, env, 'AUTH_PROVIDERS');
}

/** Validates providers, resolves env: secrets, checks ids are unique. `label` prefixes errors (env var name or YAML path). */
function validateProviders(json: unknown, env: NodeJS.ProcessEnv, label: string): ProviderConfig[] {
  const parsed = z.array(providerSchema).min(1).safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (label === 'AUTH_PROVIDERS') throw new Error(`AUTH_PROVIDERS: ${issue ? `${issue.path.join('.') || '(root)'}: ${issue.message}` : 'invalid'}`);
    throw new Error(issueText(label, issue));
  }
  const ids = new Set<string>();
  return parsed.data.map((p) => {
    if (ids.has(p.id)) throw new Error(`${label}: duplicate provider id "${p.id}"`);
    ids.add(p.id);
    const checkHttps = (rawUrl: string, field: string, allowHttp: boolean) => {
      const u = new URL(rawUrl);
      if (u.protocol !== 'https:' && !(u.protocol === 'http:' && (isLoopbackHost(u.hostname) || allowHttp)))
        throw new Error(`${label}: provider "${p.id}" ${field} must be https:// (http is allowed for loopback, or with "allowHttp": true)`);
    };
    if (p.type === 'oidc') checkHttps(p.issuer, 'issuer', p.allowHttp);
    else {
      checkHttps(p.webUrl, 'webUrl', p.allowHttp);
      checkHttps(p.apiUrl, 'apiUrl', p.allowHttp);
    }
    return { ...p, clientSecret: resolveEnvRef(p.clientSecret, env) };
  });
}
