import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { z } from 'zod';

/**
 * The config file (config.yaml; JSON works too, being YAML). Parsed with the YAML 1.2 core schema: no
 * custom tags, no merge keys, duplicate keys rejected. `${VAR}` / `${VAR:-default}` in any string is
 * replaced from the environment. Scalars are mapped onto the env var names and validated by the env
 * schema in config.ts (one set of rules); `apps` and `auth.providers` are returned as-is for config.ts.
 * Resolved values are never put in error messages.
 */

export interface FileConfig {
  /** Settings from the file, keyed by the env var they stand for, as strings (like env values). */
  scalars: Record<string, { value: string; path: string }>;
  /** Env var name → YAML path, for every mappable setting (for error messages). */
  names: Record<string, string>;
  apps?: unknown[];
  providers?: unknown[];
}

/** YAML path → env var. */
const SCALARS: Record<string, string> = {
  'server.host': 'HOST',
  'server.port': 'PORT',
  'server.actions': 'ACTIONS_ENABLED',
  'server.queryTimeoutMs': 'QUERY_TIMEOUT_MS',
  'server.pollIntervalS': 'POLL_INTERVAL_S',
  'auth.mode': 'AUTH_MODE',
  'auth.database': 'PULSE_DATABASE_URL',
  'auth.publicUrl': 'PUBLIC_URL',
  'auth.admins': 'PULSE_ADMINS',
  'auth.passwordLogin': 'AUTH_PASSWORD_LOGIN',
  'auth.cookieSecure': 'COOKIE_SECURE',
  'auth.sessionSecret': 'SESSION_SECRET',
  'auth.password.user': 'ADMIN_USER',
  'auth.password.hash': 'ADMIN_PASSWORD_HASH',
  'auth.proxy.header': 'AUTH_PROXY_HEADER',
  'auth.proxy.groupsHeader': 'AUTH_PROXY_GROUPS_HEADER',
  'auth.proxy.emailHeader': 'AUTH_PROXY_EMAIL_HEADER',
  'auth.proxy.trustedProxies': 'TRUSTED_PROXIES',
};

const scalar = z.union([z.string(), z.number(), z.boolean()]);
const list = z.union([z.array(z.string()), z.string()]);
const section = <T extends z.ZodRawShape>(shape: T) => z.strictObject(shape).partial().nullish();

const fileSchema = z.strictObject({
  server: section({ host: scalar, port: scalar, actions: scalar, queryTimeoutMs: scalar, pollIntervalS: scalar }),
  apps: z.array(z.unknown()).nullish(),
  auth: section({
    mode: scalar,
    database: scalar,
    publicUrl: scalar,
    admins: list,
    passwordLogin: scalar,
    cookieSecure: scalar,
    sessionSecret: scalar,
    password: section({ user: scalar, hash: scalar }),
    proxy: section({ header: scalar, groupsHeader: scalar, emailHeader: scalar, trustedProxies: list }),
    providers: z.array(z.unknown()).nullish(),
  }),
});

/** `apps[0].database: message` from a Zod issue under `prefix`. */
export function issueText(prefix: string, issue: z.core.$ZodIssue | undefined): string {
  if (!issue) return `${prefix}: invalid`;
  let path = prefix;
  for (const k of issue.path) path += typeof k === 'number' ? `[${k}]` : path ? `.${String(k)}` : String(k);
  // Unknown keys are reported on the parent; name them.
  const keys = issue.code === 'unrecognized_keys' ? `: ${issue.keys.join(', ')}` : '';
  return `${path || '(root)'}: ${issue.message}${keys}`;
}

const REF = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

/** Replaces ${VAR} / ${VAR:-default} in every string; an unset (or empty) var without a default is an error. */
export function interpolate(node: unknown, env: NodeJS.ProcessEnv, path = ''): unknown {
  if (typeof node === 'string')
    return node.replace(REF, (_m, name: string, def: string | undefined) => {
      const v = env[name];
      if (v) return v;
      if (def !== undefined) return def;
      throw new Error(`${path || '(root)'}: env var ${name} is not set`);
    });
  if (Array.isArray(node)) return node.map((v, i) => interpolate(v, env, `${path}[${i}]`));
  if (node && typeof node === 'object')
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, interpolate(v, env, path ? `${path}.${k}` : k)]));
  return node;
}

export function parseConfigText(text: string, env: NodeJS.ProcessEnv, source = 'config'): FileConfig {
  const doc = parseDocument(text, { schema: 'core', customTags: [], merge: false, uniqueKeys: true, prettyErrors: false });
  // Unknown tags only produce warnings in `yaml`; treat them as errors (no custom tags).
  const problem = doc.errors[0] ?? doc.warnings[0];
  if (problem) throw new Error(`${source}: ${problem.message}`);
  const raw: unknown = doc.toJS({ maxAliasCount: 50 });
  if (raw === null || raw === undefined) throw new Error(`${source}: the file is empty`);
  const parsed = fileSchema.safeParse(interpolate(raw, env));
  if (!parsed.success) throw new Error(`${source}: ${issueText('', parsed.error.issues[0])}`);

  const scalars: FileConfig['scalars'] = {};
  for (const [path, key] of Object.entries(SCALARS)) {
    let v: unknown = parsed.data;
    for (const part of path.split('.')) v = (v as Record<string, unknown> | null | undefined)?.[part];
    if (v === undefined || v === null) continue;
    scalars[key] = { value: Array.isArray(v) ? v.join(',') : String(v), path };
  }
  return {
    scalars,
    names: Object.fromEntries(Object.entries(SCALARS).map(([p, k]) => [k, p])),
    apps: parsed.data.apps ?? undefined,
    providers: parsed.data.auth?.providers ?? undefined,
  };
}

export function readConfigFile(path: string, env: NodeJS.ProcessEnv): FileConfig {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`Config file ${path}: ${(err as NodeJS.ErrnoException).code ?? 'unreadable'}`, { cause: err });
  }
  return parseConfigText(text, env, path);
}
