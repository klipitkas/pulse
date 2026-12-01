// Conversion of decoded payload values into display-safe plain data.
//
// The output of `toDisplay` only contains null, booleans, finite numbers, strings, arrays and plain
// objects, so it can always be passed to JSON.stringify. It never contains a `__proto__` own key
// (renamed to PROTO_KEY_RENAMED), so consumers can spread or Object.assign it safely.

export const DEPTH_LIMIT_MARKER = '[…depth limit]';
export const NODE_LIMIT_MARKER = '[…truncated]';
export const CIRCULAR_MARKER = '[Circular]';
export const PROTO_KEY_RENAMED = '[__proto__]';
const DEFAULT_MAX_NODES = 100_000;

/** A JVM type id as Jackson writes it: a class name with a package, or an array descriptor like "[I". */
const JAVA_TYPE_ID = /^(?:\[+(?:[ZBCSIJFD]|L[\w$.]+;)|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+)$/;

export interface DisplayOptions {
  maxDepth: number;
  /** Strings longer than this are cut (and `ctx.truncated` is set). */
  maxStringChars: number;
  /** Total nodes visited across the value; guards against DAG expansion in superjson referentialEqualities. */
  maxNodes?: number;
  /** Revive pre-superjson TS markers ({dbos_type: "dbos_Date" | "dbos_BigInt", dbos_data}). */
  reviveLegacyTs?: boolean;
  /** Drop Jackson `@class` keys and unwrap `["java.type", value]` wrapper arrays. */
  hideJavaClassKeys?: boolean;
}

export interface DisplayContext {
  truncated: boolean;
  /** Set when a legacy TS marker object was revived. */
  sawLegacyTsMarker: boolean;
  /** Set when a jsonpickle key ("py/object", "py/tuple", ...) was seen. */
  sawJsonPickleKey: boolean;
}

export function newContext(): DisplayContext {
  return { truncated: false, sawLegacyTsMarker: false, sawJsonPickleKey: false };
}

function setKey(target: Record<string, unknown>, key: string, value: unknown): void {
  // Assigning "__proto__" on a plain object would change its prototype; keep it as visible data instead.
  target[key === '__proto__' ? PROTO_KEY_RENAMED : key] = value;
}

function cutString(s: string, opts: DisplayOptions, ctx: DisplayContext): string {
  if (s.length <= opts.maxStringChars) return s;
  ctx.truncated = true;
  return `${safeSlice(s, opts.maxStringChars)}…[${s.length - opts.maxStringChars} more chars]`;
}

/** Slice without leaving a dangling high surrogate at the end. */
export function safeSlice(s: string, n: number): string {
  if (s.length <= n) return s;
  const code = s.charCodeAt(n - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

function isLegacyTsMarker(v: Record<string, unknown>): string | undefined {
  // Pre-v3.4 TS DBOSReplacer output (dbos-transact-ts v3.3 src/utils.ts DBOSReplacer/DBOSReviver).
  if ((v.dbos_type === 'dbos_Date' || v.dbos_type === 'dbos_BigInt') && typeof v.dbos_data === 'string') {
    return v.dbos_data;
  }
  return undefined;
}

function errorToDisplay(e: Error): Record<string, unknown> {
  // Errors only come out of superjson.deserialize, which builds them with `new Error(message)`, so
  // their `stack` is Pulse's own and is left out. Stored error records (plain objects) keep theirs.
  const out: Record<string, unknown> = { name: e.name, message: e.message };
  if (e.cause !== undefined) out.cause = e.cause;
  const errors = (e as { errors?: unknown }).errors;
  if (Array.isArray(errors)) out.errors = errors;
  return out;
}

/** Converts any value into display-safe plain data, with a depth limit and cycle detection. */
export function toDisplay(value: unknown, opts: DisplayOptions, ctx: DisplayContext): unknown {
  const ancestors = new Set<object>();
  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES;
  let visited = 0;

  const walk = (v: unknown, depth: number): unknown => {
    if (++visited > maxNodes) {
      ctx.truncated = true;
      return NODE_LIMIT_MARKER;
    }
    switch (typeof v) {
      case 'undefined':
        return null;
      case 'boolean':
        return v;
      case 'number':
        return Number.isFinite(v) ? v : String(v);
      case 'bigint':
        return v.toString();
      case 'string':
        return cutString(v, opts, ctx);
      case 'symbol':
        return v.toString();
      case 'function':
        return '[Function]';
      default:
        break;
    }
    if (v === null) return null;
    const obj = v as object;
    if (obj instanceof Date) return Number.isNaN(obj.getTime()) ? 'Invalid Date' : obj.toISOString();
    if (obj instanceof RegExp) return obj.toString();
    if (obj instanceof URL) return obj.href;
    if (depth >= opts.maxDepth) {
      ctx.truncated = true;
      return DEPTH_LIMIT_MARKER;
    }
    if (ancestors.has(obj)) return CIRCULAR_MARKER;
    ancestors.add(obj);
    try {
      return walkObject(obj, depth);
    } finally {
      ancestors.delete(obj);
    }
  };

  const walkArray = (items: readonly unknown[], depth: number): unknown[] => items.map((x) => walk(x, depth + 1));

  const walkObject = (obj: object, depth: number): unknown => {
    if (Array.isArray(obj)) {
      if (
        opts.hideJavaClassKeys &&
        obj.length === 2 &&
        typeof obj[0] === 'string' &&
        JAVA_TYPE_ID.test(obj[0])
      ) {
        // Jackson WRAPPER_ARRAY type info: ["java.util.ArrayList", [...]], ["java.lang.Long", 5].
        return walk(obj[1], depth);
      }
      return walkArray(obj, depth);
    }
    if (ArrayBuffer.isView(obj)) {
      return walkArray(Array.from(obj as unknown as ArrayLike<number>), depth);
    }
    if (obj instanceof Error) return walkPlain(errorToDisplay(obj), depth);
    if (obj instanceof Set) return walkArray([...obj], depth);
    if (obj instanceof Map) {
      const entries = [...obj.entries()];
      if (entries.every(([k]) => typeof k === 'string')) {
        const out: Record<string, unknown> = {};
        for (const [k, val] of entries) setKey(out, k as string, walk(val, depth + 1));
        return out;
      }
      return entries.map(([k, val]) => [walk(k, depth + 2), walk(val, depth + 2)]);
    }
    const rec = obj as Record<string, unknown>;
    if (opts.reviveLegacyTs) {
      const legacy = isLegacyTsMarker(rec);
      if (legacy !== undefined) {
        ctx.sawLegacyTsMarker = true;
        return cutString(legacy, opts, ctx);
      }
    }
    return walkPlain(rec, depth);
  };

  const walkPlain = (rec: Record<string, unknown>, depth: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(rec)) {
      if (opts.hideJavaClassKeys && key === '@class') continue;
      if (key.startsWith('py/')) ctx.sawJsonPickleKey = true;
      setKey(out, key, walk(rec[key], depth + 1));
    }
    return out;
  };

  return walk(value, 0);
}

/** True if any object in the tree has an own `__proto__` key. Iterative, so deep input cannot overflow. */
export function hasProtoKey(root: unknown): boolean {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v !== 'object' || v === null) continue;
    if (Array.isArray(v)) {
      for (const x of v) stack.push(x);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(v, '__proto__')) return true;
    for (const x of Object.values(v)) stack.push(x);
  }
  return false;
}
