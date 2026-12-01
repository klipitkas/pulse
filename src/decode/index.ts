// Safe, pure decoding of payloads stored by DBOS Transact (TS, Python, Go, Java).
// Nothing here unpickles, evals or instantiates stored types:
// JSON formats are parsed into plain data, binary formats (pickle, gob) are only detected. Pickles get a
// read-only opcode scan for class names and strings (./pickle-scan.ts), which never unpickles.
//
// Formats and where they are written (paths relative to each SDK repository):
// - portable_json  ts:src/serialization.ts DBOSPortableJSON (portableJsonReplacer),
//                  py:dbos/_serialization.py DBOSPortableJSONSerializer, golang:dbos/serialization.go
//                  jsonSerializer{portable:true}, java:transact/.../json/DBOSPortableSerializer.java
// - js_superjson   ts:src/serialization.ts DBOSJSON: JSON of superjson.serialize(v) plus
//                  "__dbos_serializer":"superjson" (TS default since v3.4, PR #1060)
// - (NULL, TS<3.4) ts@v3.3:src/utils.ts DBOSJSON: JSON.stringify with DBOSReplacer, which writes
//                  Date as {dbos_type:"dbos_Date",dbos_data:ISO}, BigInt as {dbos_type:"dbos_BigInt",
//                  dbos_data:"123"}; Buffers appear as Node's {type:"Buffer",data:[...]}
// - py_pickle      py:dbos/_serialization.py DefaultSerializer: base64(pickle.dumps(v))
// - (NULL, py<2.0) py@1.x:dbos/_serialization.py: jsonpickle.encode(v, unpicklable=True)
// - DBOS_JSON      golang:dbos/serialization.go jsonSerializer: base64(json.Marshal(v)), nil as
//                  "__DBOS_NIL". Errors of non-portable Go workflows are base64(gob(err)) when the
//                  type is gob-encodable, else the plain err.Error() string (serializeWorkflowError)
// - DBOS_GOB       golang:dbos/serialization.go gobSerializer: base64(gob(&v)), nil as "__DBOS_NIL"
// - java_jackson   java:transact/.../json/DBOSJavaSerializer.java: Jackson with default typing
//                  (As.PROPERTY "@class" on objects, ["type", value] wrapper arrays otherwise);
//                  errors are a WireThrowable record (json/WireThrowable.java)
//
// "go_dbos_err_wf" / "go_plain_err_wf" are not serialization names:
// they are workflow names in golang:dbos/serialization_test.go. Go errors are handled under DBOS_JSON.

import { Buffer } from 'node:buffer';
import { SuperJSON } from 'superjson';
import type { SuperJSONResult } from 'superjson';
import type { RawPayload } from '../sysdb/types.js';
import {
  MAX_BASE64_DECODE_BYTES,
  base64ByteLength,
  base64Decode,
  base64Prefix,
  isStrictBase64,
  pickleProtocol,
  utf8OrNull,
} from './base64.js';
import { pickleSummary, scanPickle, type PickleSummary } from './pickle-scan.js';
import { hasProtoKey, newContext, safeSlice, toDisplay, type DisplayContext, type DisplayOptions } from './display.js';

export { DEPTH_LIMIT_MARKER, PROTO_KEY_RENAMED } from './display.js';

export type DecodedKind = 'json' | 'text' | 'opaque' | 'null';
export interface Decoded {
  kind: DecodedKind;
  /** Human label of the detected format, e.g. "Portable JSON", "TS superjson", "Python pickle (not decoded)". */
  format: string;
  /** serialization column value, or how it was detected ("sniffed: …", "language default: …"). */
  source: string;
  /** For kind 'json': the decoded value as display-safe plain data (JSON.stringify-able). */
  value?: unknown;
  /** Pretty JSON (2-space) for json, the text itself for text, the raw stored string for opaque. Truncated to maxChars. */
  display: string;
  /** display (or a string inside value) was cut by maxChars, or part of value hit the depth limit. */
  truncated: boolean;
  /** UTF-8 byte length of the raw stored text. */
  rawBytes: number;
  /** For opaque binary formats: decoded byte length (base64 → bytes). */
  binaryBytes?: number;
  /** Python pickles only: what a read-only opcode scan found (nothing was unpickled). */
  pickle?: PickleInfo;
}
export interface PickleInfo {
  /** "module.name" of referenced classes/functions, e.g. "shop.payments.PaymentError". */
  classes: string[];
  /** Readable strings in order (deduplicated, class-name parts removed), each at most 2,000 chars. */
  strings: string[];
  /** The scan stopped early (first 64 KiB only, 200 strings, unknown opcode or cut data). */
  truncated: boolean;
  summary: PickleSummary;
}
export type { PickleSummary } from './pickle-scan.js';
export interface DecodeOptions {
  /** Writer language of the app; used only when the serialization column is NULL. */
  language?: 'ts' | 'py' | 'go' | 'java';
  /** Default 200_000. */
  maxChars?: number;
  /** Default 64. */
  maxDepth?: number;
  /** Hide Jackson "@class" keys and unwrap ["java.Type", value] wrappers (java_jackson only). */
  hideJavaClassKeys?: boolean;
}

/** Options for an app's payloads: only the writer language matters (and only when it is known). */
export const decodeOptionsFor = (app: { language?: DecodeOptions['language'] }): DecodeOptions => (app.language ? { language: app.language } : {});

export const DEFAULT_MAX_CHARS = 200_000;
export const DEFAULT_MAX_DEPTH = 64;
/** Go's nil sentinel (golang:dbos/serialization.go nilMarker). */
const GO_NIL_MARKER = '__DBOS_NIL';
/** ts:src/serialization.ts SERIALIZER_MARKER_KEY / SERIALIZER_MARKER_VALUE */
const SJ_MARKER_KEY = '__dbos_serializer';
const SJ_MARKER_VALUE = 'superjson';

export const FORMAT = {
  portable: 'Portable JSON',
  superjson: 'TS superjson',
  superjsonRaw: 'TS superjson (custom types shown raw)',
  tsLegacy: 'TS legacy JSON',
  json: 'JSON',
  pickle: 'Python pickle (not decoded)',
  pickleScanned: 'Python pickle (strings read without unpickling)',
  jsonPickle: 'Python jsonpickle (shown as JSON)',
  goJson: 'Go JSON',
  goNil: 'Go JSON (nil)',
  gob: 'Go gob (not decoded)',
  java: 'Java Jackson',
  text: 'Raw text',
} as const;

interface Ctx {
  maxChars: number;
  maxDepth: number;
  hideJavaClassKeys: boolean;
  text: string;
  rawBytes: number;
  /** isStrictBase64(text), computed once: several decoders probe it on the same (possibly large) text. */
  base64?: boolean;
}

const isBase64Text = (ctx: Ctx): boolean => (ctx.base64 ??= isStrictBase64(ctx.text));

// A private superjson instance: registrations by anything else in the process do not affect it.
// DBOS registers a Buffer recipe (ts:src/serialization.ts, "Buffer" → number[]); it is mapped back to
// the {type:"Buffer",data} shape Node itself uses in JSON, without building a Buffer.
const sj = new SuperJSON();
sj.registerCustom<{ type: 'Buffer'; data: number[] }, number[]>(
  {
    isApplicable: (_v): _v is { type: 'Buffer'; data: number[] } => false,
    serialize: (v) => v.data,
    deserialize: (data) => ({ type: 'Buffer', data: Array.isArray(data) ? data : [] }),
  },
  'Buffer',
);

// ---------- results ----------

function cut(s: string, ctx: Ctx): { display: string; truncated: boolean } {
  return s.length > ctx.maxChars ? { display: safeSlice(s, ctx.maxChars), truncated: true } : { display: s, truncated: false };
}

function jsonResult(
  value: unknown,
  format: string,
  source: string,
  ctx: Ctx,
  extra: Partial<DisplayOptions> = {},
  dctx: DisplayContext = newContext(),
): Decoded {
  const shown = toDisplay(value, { maxDepth: ctx.maxDepth, maxStringChars: ctx.maxChars, ...extra }, dctx);
  const { display, truncated } = cut(JSON.stringify(shown, null, 2) ?? 'null', ctx);
  return { kind: 'json', format, source, value: shown, display, truncated: truncated || dctx.truncated, rawBytes: ctx.rawBytes };
}

function textResult(format: string, source: string, ctx: Ctx): Decoded {
  return { kind: 'text', format, source, ...cut(ctx.text, ctx), rawBytes: ctx.rawBytes };
}

function opaqueResult(format: string, source: string, ctx: Ctx): Decoded {
  const out: Decoded = { kind: 'opaque', format, source, ...cut(ctx.text, ctx), rawBytes: ctx.rawBytes };
  if (isBase64Text(ctx)) out.binaryBytes = base64ByteLength(ctx.text);
  return out;
}

/** Bytes of a pickle given to the read-only scan (pickle-scan.ts also caps at this). */
const PICKLE_SCAN_BYTES = 64 * 1024;

/** Opaque pickle result, plus whatever the read-only opcode scan can read (py:dbos/_serialization.py DefaultSerializer). */
function pickleResult(source: string, ctx: Ctx): Decoded {
  const out = opaqueResult(FORMAT.pickle, source, ctx);
  if (!isBase64Text(ctx)) return out;
  const scan = scanPickle(base64Prefix(ctx.text, PICKLE_SCAN_BYTES), { maxBytes: PICKLE_SCAN_BYTES });
  if (!scan) return out;
  // The scan only covers the first 64 KiB; say so when the pickle is longer.
  const truncated = scan.truncated || (out.binaryBytes ?? 0) > PICKLE_SCAN_BYTES;
  out.pickle = { classes: scan.classes, strings: scan.strings, truncated, summary: pickleSummary(scan) };
  if (scan.classes.length > 0 || scan.strings.length > 0) out.format = FORMAT.pickleScanned;
  return out;
}

// ---------- JSON helpers ----------

const JSON_START = new Set(['{', '[', '"', '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9', 't', 'f', 'n']);

function firstNonSpace(s: string): string | undefined {
  const m = /\S/.exec(s.length > 256 ? s.slice(0, 256) : s);
  return m?.[0];
}

/**
 * Keeps integers beyond 2^53 (Go int64, Java Long, Python int) exact by returning their source digits
 * as a string, instead of a rounded number. Uses the JSON.parse source-text access (Node >= 21).
 */
function exactIntegers(_key: string, value: unknown, context?: { source?: string }): unknown {
  if (typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)) {
    return context.source;
  }
  return value;
}

/** JSON.parse without throwing. JSON.parse keeps a "__proto__" key as an own data property (no pollution). */
function parseJson(s: string): { value: unknown } | null {
  const c = firstNonSpace(s);
  if (c === undefined || !JSON_START.has(c)) return null;
  // Fast path: skip the per-property reviver when the text cannot contain an unsafe integer (> 2^53-1 has >= 16 digits).
  if (!/\d{16}/.test(s)) {
    try {
      return { value: JSON.parse(s) as unknown };
    } catch {
      return null;
    }
  }
  try {
    return { value: JSON.parse(s, exactIntegers as (k: string, v: unknown) => unknown) as unknown };
  } catch (e) {
    if (!(e instanceof RangeError)) return null;
  }
  // Very deep nesting can overflow the reviver walk; parse again without it.
  try {
    return { value: JSON.parse(s) as unknown };
  } catch {
    return null;
  }
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** ts:src/serialization.ts isDBOSBrandedSuperjsonRecord */
function isBrandedSuperjson(v: unknown): v is Record<string, unknown> & { json: unknown } {
  return isPlainRecord(v) && v[SJ_MARKER_KEY] === SJ_MARKER_VALUE && Object.prototype.hasOwnProperty.call(v, 'json');
}

// ---------- formats ----------

function decodeSuperjson(record: Record<string, unknown> & { json: unknown }, source: string, ctx: Ctx): Decoded {
  const meta = record.meta;
  const metaOk = meta === undefined || isPlainRecord(meta);
  if (metaOk && !hasProtoKey(record)) {
    try {
      const payload = { json: record.json, ...(meta !== undefined ? { meta } : {}) } as SuperJSONResult;
      return jsonResult(sj.deserialize(payload), FORMAT.superjson, source, ctx);
    } catch {
      // Unknown custom recipe / registered class / symbol, or a malformed meta: fall through.
    }
  }
  return jsonResult(record.json, FORMAT.superjsonRaw, source, ctx);
}

/** Plain JSON that may be legacy TS (dbos_type markers) or pre-2.0 Python jsonpickle. */
function decodeUntypedJson(value: unknown, source: string, ctx: Ctx): Decoded {
  const dctx = newContext();
  const out = jsonResult(value, FORMAT.json, source, ctx, { reviveLegacyTs: true }, dctx);
  if (dctx.sawLegacyTsMarker) out.format = FORMAT.tsLegacy;
  else if (dctx.sawJsonPickleKey) out.format = FORMAT.jsonPickle;
  return out;
}

function isTextLike(s: string): boolean {
  // Control characters other than \t \n \r mean binary data (e.g. gob length prefixes).
  // eslint-disable-next-line no-control-regex
  return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(s);
}

/**
 * Go DBOS_JSON / DBOS_GOB stored text. Returns null when the text is not base64 at all (e.g. a plain
 * Go error string, golang:dbos/serialization.go serializeWorkflowError fallback).
 */
function decodeGoBase64(source: string, ctx: Ctx, gobOnly: boolean): Decoded | null {
  const text = ctx.text;
  if (text === GO_NIL_MARKER) return jsonResult(null, FORMAT.goNil, source, ctx);
  if (!isBase64Text(ctx)) return null;
  if (gobOnly) return opaqueResult(FORMAT.gob, source, ctx);
  if (base64ByteLength(text) > MAX_BASE64_DECODE_BYTES) return opaqueResult(`${FORMAT.goJson} (too large to decode)`, source, ctx);
  const str = utf8OrNull(base64Decode(text));
  if (str === null || !isTextLike(str)) return opaqueResult(FORMAT.gob, source, ctx);
  const parsed = parseJson(str);
  if (parsed) return jsonResult(parsed.value, FORMAT.goJson, source, ctx);
  return null;
}

function decodeNamed(name: string, ctx: Ctx): Decoded {
  const text = ctx.text;
  switch (name) {
    case 'portable_json': {
      const p = parseJson(text);
      return p ? jsonResult(p.value, FORMAT.portable, name, ctx) : textResult(`${FORMAT.portable} (unparseable, shown as text)`, name, ctx);
    }
    case 'js_superjson': {
      const p = parseJson(text);
      if (p && isBrandedSuperjson(p.value)) return decodeSuperjson(p.value, name, ctx);
      if (p) return jsonResult(p.value, `${FORMAT.superjson} (no marker, shown as JSON)`, name, ctx);
      return textResult(`${FORMAT.superjson} (unparseable, shown as text)`, name, ctx);
    }
    case 'py_pickle':
      return pickleResult(name, ctx);
    case 'DBOS_JSON':
      return decodeGoBase64(name, ctx, false) ?? textResult(FORMAT.text, name, ctx);
    case 'DBOS_GOB':
      return decodeGoBase64(name, ctx, true) ?? textResult(FORMAT.text, name, ctx);
    case 'java_jackson': {
      const p = parseJson(text);
      return p
        ? jsonResult(p.value, FORMAT.java, name, ctx, { hideJavaClassKeys: ctx.hideJavaClassKeys })
        : textResult(`${FORMAT.java} (unparseable, shown as text)`, name, ctx);
    }
    default:
      return opaqueResult(`Unknown serializer "${name}" (not decoded)`, name, ctx);
  }
}

/** NULL serialization with a language hint: that language's default serializer, or null if it does not fit. */
function decodeLanguageDefault(language: NonNullable<DecodeOptions['language']>, ctx: Ctx): Decoded | null {
  const source = `language default: ${language}`;
  switch (language) {
    case 'ts': {
      const p = parseJson(ctx.text);
      if (!p) return null;
      return isBrandedSuperjson(p.value) ? decodeSuperjson(p.value, source, ctx) : decodeUntypedJson(p.value, source, ctx);
    }
    case 'py':
      return pickleProtocol(ctx.text) !== null ? pickleResult(source, ctx) : null;
    case 'go':
      return decodeGoBase64(source, ctx, false);
    case 'java': {
      const p = parseJson(ctx.text);
      return p ? jsonResult(p.value, FORMAT.java, source, ctx, { hideJavaClassKeys: ctx.hideJavaClassKeys }) : null;
    }
  }
}

/** Probes only the first bytes of a base64 string for something that looks like JSON text. */
function looksLikeBase64Json(text: string): boolean {
  if (!isStrictBase64(text)) return false;
  // 64 bytes; a multi-byte UTF-8 char may be split at the end, so allow a cut sequence there.
  const head = base64Prefix(text, 64);
  let s = utf8OrNull(head);
  for (let drop = 1; s === null && drop <= 3 && drop < head.length; drop++) s = utf8OrNull(head.subarray(0, head.length - drop));
  if (s === null || !isTextLike(s)) return false;
  const c = firstNonSpace(s);
  return c !== undefined && JSON_START.has(c);
}

function sniff(ctx: Ctx): Decoded {
  const text = ctx.text;
  const p = parseJson(text);
  if (p) {
    if (isBrandedSuperjson(p.value)) return decodeSuperjson(p.value, 'sniffed: superjson marker', ctx);
    return decodeUntypedJson(p.value, 'sniffed: JSON', ctx);
  }
  if (text === GO_NIL_MARKER) return jsonResult(null, FORMAT.goNil, 'sniffed: Go nil marker', ctx);
  const proto = pickleProtocol(text);
  if (proto !== null) return pickleResult(`sniffed: pickle header (protocol ${proto})`, ctx);
  if (looksLikeBase64Json(text)) {
    const d = decodeGoBase64('sniffed: base64 JSON', ctx, false);
    if (d && d.kind === 'json') return d;
  }
  return textResult(FORMAT.text, 'sniffed: text', ctx);
}

function makeCtx(text: string, opts: DecodeOptions): Ctx {
  return {
    maxChars: Math.max(1, opts.maxChars ?? DEFAULT_MAX_CHARS),
    maxDepth: Math.max(1, opts.maxDepth ?? DEFAULT_MAX_DEPTH),
    hideJavaClassKeys: opts.hideJavaClassKeys ?? false,
    text,
    rawBytes: Buffer.byteLength(text, 'utf8'),
  };
}

// ---------- public API ----------

export function decodePayload(raw: RawPayload, opts: DecodeOptions = {}): Decoded {
  if (raw.text === null) {
    return { kind: 'null', format: 'No value', source: raw.serialization ?? 'NULL', display: '', truncated: false, rawBytes: 0 };
  }
  const ctx = makeCtx(raw.text, opts);
  if (raw.serialization) return decodeNamed(raw.serialization, ctx);
  // NULL (or Go's empty string, golang:dbos/serialization.go resolveDecoder): the writer's default.
  if (opts.language) {
    const d = decodeLanguageDefault(opts.language, ctx);
    if (d) return d;
  }
  return sniff(ctx);
}

const SUMMARY_MAX = 500;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

function nameAndMessage(name: string | undefined, message: string | undefined): string | null {
  if (name && message) return `${name}: ${message}`;
  return name ?? message ?? null;
}

/** Last segment of a Java/Python qualified type name ("a.b.Outer$Inner" → "Inner"). */
function simpleTypeName(t: string): string {
  return t.split(/[.$]/).filter(Boolean).pop() ?? t;
}

function errorSummary(d: Decoded): string | null {
  if (d.kind === 'text') return d.display.trim() || null;
  if (d.kind !== 'json') return null;
  const v = d.value;
  if (typeof v === 'string') return v || null;
  if (!isPlainRecord(v)) return null;
  // Java WireThrowable {v, type, message, causeType, stackPreview, ...} (java:.../json/WireThrowable.java)
  if (v.v === 1 && str(v.type) && 'base64bytes' in v) return nameAndMessage(simpleTypeName(v.type as string), str(v.message));
  // TS serialize-error records and portable {name, message, code, data} (ts:src/serialization.ts, all SDKs)
  if (str(v.name) || str(v.message)) return nameAndMessage(str(v.name), str(v.message));
  // Pre-2.0 Python jsonpickle exception: {"py/reduce": [{"py/type": "builtins.ValueError"}, {"py/tuple": ["msg", ...]}]}
  const reduce = v['py/reduce'];
  if (Array.isArray(reduce)) {
    const t = isPlainRecord(reduce[0]) ? str(reduce[0]['py/type']) : undefined;
    const args = isPlainRecord(reduce[1]) ? reduce[1]['py/tuple'] : undefined;
    const msg = Array.isArray(args) ? str(args[0]) : undefined;
    if (t) return nameAndMessage(simpleTypeName(t), msg);
  }
  return null;
}

export interface DecodedError extends Decoded {
  /** "Name: message" (or whichever part exists); null when nothing readable (e.g. gob, an empty pickle scan). */
  summary: string | null;
  /** True when `summary` was read from a pickle's opcodes without unpickling it. */
  fromPickleScan?: boolean;
}

/** For errors: "Name: message" summary plus full decoded detail. */
export function decodeError(raw: RawPayload, opts: DecodeOptions = {}): DecodedError {
  const d = decodePayload(raw, opts);
  let s = errorSummary(d);
  let fromPickleScan = false;
  if (s === null && d.pickle) {
    s = nameAndMessage(d.pickle.summary.errorClass, d.pickle.summary.message);
    fromPickleScan = s !== null;
  }
  const out: DecodedError = { ...d, summary: s === null ? null : s.length > SUMMARY_MAX ? `${safeSlice(s, SUMMARY_MAX)}…` : s };
  if (fromPickleScan) out.fromPickleScan = true;
  return out;
}

/**
 * True when the payload is a single string worth showing as text (multi-paragraph LLM output in agent
 * steps, plain text): a text payload, or a JSON payload whose value is a string, that is at least
 * `threshold` chars long or spans several lines.
 */
/** A string worth reading as text rather than as a JSON literal: long, or multi-line. */
export const isLongString = (v: unknown, threshold = 200): v is string => typeof v === 'string' && (v.length >= threshold || v.includes('\n'));

export function isLongText(d: Decoded, threshold = 200): boolean {
  return isLongString(d.kind === 'text' ? d.display : d.kind === 'json' ? d.value : undefined, threshold);
}
