// Read-only scan of a Python pickle: walks the opcode stream and collects class names and strings.
//
// This is NOT unpickling. Nothing is executed, no class is looked up, no object is built: the walker
// only steps over each opcode's argument bytes (layout per CPython Lib/pickletools.py, protocols 0–5)
// and copies out GLOBAL / STACK_GLOBAL names and unicode strings. REDUCE, BUILD, INST, OBJ, NEWOBJ,
// EXT*, PERSID and every other opcode are skipped without interpretation. Iterative, bounded input,
// bounded output, and no allocation from an untrusted length beyond the bytes actually present.

export interface PickleScanLimits {
  /** Bytes scanned from the start of the pickle. Default 64 KiB. */
  maxBytes?: number;
  /** Strings (and classes) collected. Default 200. */
  maxStrings?: number;
  /** Chars kept per string. Default 2,000. */
  maxStringChars?: number;
}

export interface PickleScan {
  /** "module.name" of every GLOBAL / STACK_GLOBAL / INST reference, in order, deduplicated. */
  classes: string[];
  /** Unicode (and short/bin byte-) strings in order, deduplicated, without the ones used as class names. */
  strings: string[];
  /** The scan stopped early: unknown opcode, a length past the buffer, or a limit was hit. */
  truncated: boolean;
}

export interface PickleSummary {
  /** Simple class name of the last exception-looking global, e.g. "PaymentError". */
  errorClass?: string;
  /** First human-looking string (letters and spaces; not an identifier or module path). */
  message?: string;
}

// Argument layouts (pickletools ArgumentDescriptor names).
type Arg =
  | { k: 'none' }
  | { k: 'fixed'; n: number }
  | { k: 'line'; lines: 1 | 2 }
  | { k: 'len'; size: 1 | 4 | 8; signed?: boolean };

const NONE: Arg = { k: 'none' };
const fixed = (n: number): Arg => ({ k: 'fixed', n });
const LINE: Arg = { k: 'line', lines: 1 };
const LINE2: Arg = { k: 'line', lines: 2 };
const len = (size: 1 | 4 | 8, signed = false): Arg => ({ k: 'len', size, signed });

// Every opcode of pickletools.opcodes (Python 3.14), keyed by byte.
const OPS = new Map<number, Arg>([
  [0x49, LINE], // I INT
  [0x4a, fixed(4)], // J BININT
  [0x4b, fixed(1)], // K BININT1
  [0x4d, fixed(2)], // M BININT2
  [0x4c, LINE], // L LONG
  [0x8a, len(1)], // LONG1
  [0x8b, len(4, true)], // LONG4
  [0x53, LINE], // S STRING
  [0x54, len(4, true)], // T BINSTRING
  [0x55, len(1)], // U SHORT_BINSTRING
  [0x42, len(4)], // B BINBYTES
  [0x43, len(1)], // C SHORT_BINBYTES
  [0x8e, len(8)], // BINBYTES8
  [0x96, len(8)], // BYTEARRAY8
  [0x97, NONE], // NEXT_BUFFER
  [0x98, NONE], // READONLY_BUFFER
  [0x4e, NONE], // N NONE
  [0x88, NONE], // NEWTRUE
  [0x89, NONE], // NEWFALSE
  [0x56, LINE], // V UNICODE
  [0x8c, len(1)], // SHORT_BINUNICODE
  [0x58, len(4)], // X BINUNICODE
  [0x8d, len(8)], // BINUNICODE8
  [0x46, LINE], // F FLOAT
  [0x47, fixed(8)], // G BINFLOAT
  [0x5d, NONE], // ] EMPTY_LIST
  [0x61, NONE], // a APPEND
  [0x65, NONE], // e APPENDS
  [0x6c, NONE], // l LIST
  [0x29, NONE], // ) EMPTY_TUPLE
  [0x74, NONE], // t TUPLE
  [0x85, NONE], // TUPLE1
  [0x86, NONE], // TUPLE2
  [0x87, NONE], // TUPLE3
  [0x7d, NONE], // } EMPTY_DICT
  [0x64, NONE], // d DICT
  [0x73, NONE], // s SETITEM
  [0x75, NONE], // u SETITEMS
  [0x8f, NONE], // EMPTY_SET
  [0x90, NONE], // ADDITEMS
  [0x91, NONE], // FROZENSET
  [0x30, NONE], // 0 POP
  [0x32, NONE], // 2 DUP
  [0x28, NONE], // ( MARK
  [0x31, NONE], // 1 POP_MARK
  [0x67, LINE], // g GET
  [0x68, fixed(1)], // h BINGET
  [0x6a, fixed(4)], // j LONG_BINGET
  [0x70, LINE], // p PUT
  [0x71, fixed(1)], // q BINPUT
  [0x72, fixed(4)], // r LONG_BINPUT
  [0x94, NONE], // MEMOIZE
  [0x82, fixed(1)], // EXT1
  [0x83, fixed(2)], // EXT2
  [0x84, fixed(4)], // EXT4
  [0x63, LINE2], // c GLOBAL
  [0x93, NONE], // STACK_GLOBAL
  [0x52, NONE], // R REDUCE
  [0x62, NONE], // b BUILD
  [0x69, LINE2], // i INST
  [0x6f, NONE], // o OBJ
  [0x81, NONE], // NEWOBJ
  [0x92, NONE], // NEWOBJ_EX
  [0x80, fixed(1)], // PROTO
  [0x2e, NONE], // . STOP
  [0x95, fixed(8)], // FRAME
  [0x50, LINE], // P PERSID
  [0x51, NONE], // Q BINPERSID
]);

const OP = {
  STOP: 0x2e,
  GLOBAL: 0x63,
  INST: 0x69,
  STACK_GLOBAL: 0x93,
  UNICODE: 0x56,
  SHORT_BINUNICODE: 0x8c,
  BINUNICODE: 0x58,
  BINUNICODE8: 0x8d,
  SHORT_BINSTRING: 0x55,
  BINSTRING: 0x54,
  MEMOIZE: 0x94,
  PUT: 0x70,
  BINPUT: 0x71,
  LONG_BINPUT: 0x72,
  GET: 0x67,
  BINGET: 0x68,
  LONG_BINGET: 0x6a,
} as const;

const MAX_MEMO_ENTRIES = 4096;
const utf8 = new TextDecoder('utf-8'); // non-fatal: invalid bytes become U+FFFD
const latin1 = new TextDecoder('latin1');

function readUint(b: Uint8Array, at: number, size: number): number {
  let v = 0;
  for (let i = size - 1; i >= 0; i--) v = v * 256 + b[at + i]!;
  return v; // size 8 may exceed 2^53; only ever compared against the remaining length
}

function cutChars(s: string, n: number): string {
  if (s.length <= n) return s;
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

/** Protocol 0 UNICODE argument: raw-unicode-escape (latin-1 plus \uXXXX / \UXXXXXXXX). */
function rawUnicodeEscape(bytes: Uint8Array): string {
  return latin1.decode(bytes).replace(/\\u([0-9a-fA-F]{4})|\\U([0-9a-fA-F]{8})/g, (m, u4?: string, u8?: string) => {
    const cp = parseInt((u4 ?? u8)!, 16);
    return cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
  });
}

/**
 * Returns null when the input is empty or does not start with a pickle opcode; otherwise whatever
 * could be collected, with `truncated` set when the walk did not reach STOP cleanly.
 */
export function scanPickle(input: Uint8Array, limits: PickleScanLimits = {}): PickleScan | null {
  const maxBytes = limits.maxBytes ?? 64 * 1024;
  const maxStrings = limits.maxStrings ?? 200;
  const maxChars = limits.maxStringChars ?? 2000;
  // Bytes needed to produce maxChars characters (UTF-8 is at most 4 bytes per char).
  const maxDecodeBytes = maxChars * 4;

  const bytes = input.subarray(0, Math.max(0, maxBytes));
  const end = bytes.length;
  if (end === 0 || !OPS.has(bytes[0]!)) return null;
  const classes: string[] = [];
  const strings: string[] = [];
  const seenStrings = new Set<string>();
  let truncated = false;

  // Just enough state to resolve STACK_GLOBAL operands: the last two strings pushed (directly or
  // via a memo GET of a string), and a memo of which memo slots hold strings.
  let recent: string[] = [];
  let lastPushedString: string | null = null;
  let memoCounter = 0;
  const memo = new Map<number, string>();

  const addString = (s: string) => {
    if (seenStrings.has(s)) return;
    if (strings.length >= maxStrings) {
      truncated = true;
      return;
    }
    seenStrings.add(s);
    strings.push(s);
  };
  const addClass = (c: string) => {
    if (classes.includes(c)) return;
    if (classes.length >= maxStrings) {
      truncated = true;
      return;
    }
    classes.push(c);
  };
  const pushString = (s: string, fresh: boolean) => {
    if (fresh) addString(s);
    recent = [recent[recent.length - 1] ?? '', s];
    lastPushedString = s;
  };
  const remember = (idx: number) => {
    if (lastPushedString !== null && memo.size < MAX_MEMO_ENTRIES) memo.set(idx, lastPushedString);
  };
  const recall = (idx: number) => {
    const s = memo.get(idx);
    if (s !== undefined) pushString(s, false);
    else lastPushedString = null;
  };

  let pos = 0;
  while (pos < end) {
    const op = bytes[pos]!;
    const arg = OPS.get(op);
    if (arg === undefined) {
      break; // stops early: reported as truncated below
    }
    pos++;
    let a = pos; // argument start
    let b = pos; // argument end (exclusive)
    let b2 = pos; // second line end for two-line args
    if (arg.k === 'fixed') {
      if (end - pos < arg.n) {
        break; // stops early: reported as truncated below
      }
      b = pos + arg.n;
      pos = b;
    } else if (arg.k === 'line') {
      const nl = bytes.indexOf(0x0a, pos);
      if (nl < 0 || nl >= end) {
        break; // stops early: reported as truncated below
      }
      b = nl;
      pos = nl + 1;
      if (arg.lines === 2) {
        const nl2 = bytes.indexOf(0x0a, pos);
        if (nl2 < 0 || nl2 >= end) {
          break; // stops early: reported as truncated below
        }
        b2 = nl2;
        pos = nl2 + 1;
      }
    } else if (arg.k === 'len') {
      if (end - pos < arg.size) {
        break; // stops early: reported as truncated below
      }
      let n = readUint(bytes, pos, arg.size);
      if (arg.signed && arg.size === 4 && n >= 0x80000000) n = -1;
      pos += arg.size;
      if (n < 0 || n > end - pos) {
        break; // stops early: reported as truncated below
      }
      a = pos;
      b = pos + n;
      pos = b;
    }

    const stringPushed: string | null = lastPushedString;
    lastPushedString = null;
    switch (op) {
      case OP.SHORT_BINUNICODE:
      case OP.BINUNICODE:
      case OP.BINUNICODE8:
        pushString(cutChars(utf8.decode(bytes.subarray(a, Math.min(b, a + maxDecodeBytes))), maxChars), true);
        break;
      case OP.UNICODE:
        pushString(cutChars(rawUnicodeEscape(bytes.subarray(a, Math.min(b, a + maxDecodeBytes))), maxChars), true);
        break;
      case OP.SHORT_BINSTRING:
      case OP.BINSTRING:
        pushString(cutChars(latin1.decode(bytes.subarray(a, Math.min(b, a + maxChars))), maxChars), true);
        break;
      case OP.GLOBAL:
      case OP.INST: {
        const mod = cutChars(utf8.decode(bytes.subarray(a, Math.min(b, a + maxDecodeBytes))), maxChars);
        const name = cutChars(utf8.decode(bytes.subarray(b + 1, Math.min(b2, b + 1 + maxDecodeBytes))), maxChars);
        addClass(`${mod}.${name}`);
        recent = [];
        break;
      }
      case OP.STACK_GLOBAL: {
        const [mod, name] = recent;
        if (mod !== undefined && name !== undefined && recent.length === 2) {
          addClass(`${mod}.${name}`);
          // The operands are class-name parts, not readable data: drop them from `strings`
          // when they were the last two strings collected.
          for (const s of [name, mod]) {
            if (strings[strings.length - 1] === s && !strings.slice(0, -1).includes(s)) {
              strings.pop();
              seenStrings.delete(s);
            }
          }
        }
        recent = [];
        break;
      }
      case OP.MEMOIZE:
        lastPushedString = stringPushed;
        remember(memoCounter++);
        break;
      case OP.BINPUT:
      case OP.LONG_BINPUT:
        lastPushedString = stringPushed;
        remember(readUint(bytes, a, b - a));
        break;
      case OP.PUT:
        lastPushedString = stringPushed;
        remember(Number(latin1.decode(bytes.subarray(a, b))));
        break;
      case OP.BINGET:
      case OP.LONG_BINGET:
        recall(readUint(bytes, a, b - a));
        break;
      case OP.GET:
        recall(Number(latin1.decode(bytes.subarray(a, b))));
        break;
      case OP.STOP:
        return { classes, strings, truncated };
      default:
        // Every other opcode (REDUCE, BUILD, INST args, OBJ, NEWOBJ, EXT*, PERSID, numbers, ...)
        // is stepped over without interpretation.
        break;
    }
  }
  // Stopped before STOP: unknown opcode, cut data, or the 64 KiB scan window ended.
  return { classes, strings, truncated: true };
}

const BUILTIN_EXCEPTIONS = new Set([
  'BaseException',
  'BaseExceptionGroup',
  'ExceptionGroup',
  'GeneratorExit',
  'KeyboardInterrupt',
  'SystemExit',
  'StopIteration',
  'StopAsyncIteration',
]);

function isExceptionClass(qualified: string): boolean {
  const dot = qualified.lastIndexOf('.');
  const mod = qualified.slice(0, dot);
  const name = qualified.slice(dot + 1);
  return /(Error|Exception|Warning)$/.test(name) || ((mod === 'builtins' || mod === 'exceptions') && BUILTIN_EXCEPTIONS.has(name));
}

/** Not an identifier / dotted path, has letters and a space. */
function isHumanLooking(s: string): boolean {
  return /\p{L}/u.test(s) && /\s/.test(s.trim()) && !/^[\w.]+$/.test(s);
}

export function pickleSummary(scan: PickleScan): PickleSummary {
  const out: PickleSummary = {};
  for (let i = scan.classes.length - 1; i >= 0; i--) {
    const c = scan.classes[i]!;
    if (isExceptionClass(c)) {
      out.errorClass = c.slice(c.lastIndexOf('.') + 1);
      break;
    }
  }
  const message = scan.strings.find(isHumanLooking);
  if (message !== undefined) out.message = message.trim();
  return out;
}
