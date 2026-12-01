// Pure parsing of error stacks for display. Nothing here executes or resolves anything.

export interface StackFrame {
  /** Function or method name; null for anonymous / top-level frames. */
  fn: string | null;
  /** Shortened location for display ("app.ts:88:15", "…/@dbos-inc/dbos-sdk/dist/…"). */
  location: string;
  /** The full location as written in the stack (title). */
  full: string;
  /** Framework / runtime frame (node_modules, node:internal, @dbos-inc, Python site-packages). */
  framework: boolean;
  async?: boolean;
}

export interface ParsedStack {
  kind: 'v8' | 'python' | 'text';
  /** The "Name: message" header line(s) before the frames, if present. */
  header?: string;
  frames: StackFrame[];
  /** The original text, for kind 'text' and for copy. */
  raw: string;
}

const FRAMEWORK = /(^|[/\\(])node_modules[/\\]|^node:|node:internal|@dbos-inc[/\\]|[/\\]site-packages[/\\]|[/\\]dist-packages[/\\]|<frozen |^internal[/\\]|[/\\]lib[/\\]python3\.\d+[/\\]/;

/** "/app/src/workflows/order.ts:88:15" → "src/workflows/order.ts:88:15"; node_modules paths keep the package. */
export function shortenPath(p: string): string {
  let s = p.replace(/^file:\/\//, '');
  const nm = s.lastIndexOf('node_modules/');
  if (nm >= 0) {
    const rest = s.slice(nm + 'node_modules/'.length).split('/');
    const pkg = rest[0]?.startsWith('@') ? rest.slice(0, 2).join('/') : (rest[0] ?? '');
    const file = rest.at(-1) ?? '';
    return `${pkg}/…/${file}`;
  }
  const sp = s.search(/[/\\](site|dist)-packages[/\\]/);
  if (sp >= 0) s = s.slice(sp + 15).replace(/^[/\\]/, '');
  s = s.replace(/^\/(app|usr\/src\/app|workspace|home\/[^/]+)\//, '');
  return s;
}

const MAX_STACK_LINES = 500;
const MAX_LINE_CHARS = 2_000;
const PY_FILE = /^\s*File "(.+)", line (\d+)(?:, in (.+))?\s*$/;

/** Linear-time V8 stack frame parser (avoids regex backtracking on pathological whitespace). */
function parseV8Line(line: string): { async: boolean; fn: string | null; loc: string } | null {
  const s = line.trim();
  if (!s.startsWith('at ') && !s.startsWith('at\t')) return null;
  let rest = s.slice(2).trimStart();
  if (!rest) return null;
  let isAsync = false;
  if (rest.startsWith('async ') || rest.startsWith('async\t')) {
    isAsync = true;
    rest = rest.slice(5).trimStart();
    if (!rest) return null;
  }
  if (rest.endsWith(')')) {
    const open = rest.lastIndexOf(' (');
    if (open > 0) {
      const fn = rest.slice(0, open).trim();
      const loc = rest.slice(open + 2, -1).trim();
      return { async: isAsync, fn: fn || null, loc };
    }
  }
  return { async: isAsync, fn: null, loc: rest };
}

/** Parse a V8 or Python stack; anything else comes back as kind 'text'. */
export function parseStack(stack: string | null | undefined): ParsedStack {
  const raw = (stack ?? '').replace(/\r\n/g, '\n');
  const lines = raw.split('\n', MAX_STACK_LINES).map((l) => (l.length > MAX_LINE_CHARS ? l.slice(0, MAX_LINE_CHARS) : l));
  if (lines.some((l) => parseV8Line(l) !== null)) {
    const frames: StackFrame[] = [];
    const header: string[] = [];
    for (const l of lines) {
      const m = parseV8Line(l);
      if (!m) {
        if (frames.length === 0 && l.trim()) header.push(l.trim());
        continue;
      }
      frames.push({ fn: m.fn && m.fn !== '<anonymous>' ? m.fn : null, location: shortenPath(m.loc), full: m.loc, framework: FRAMEWORK.test(m.loc), async: m.async || undefined });
    }
    return { kind: 'v8', header: header.join('\n') || undefined, frames, raw };
  }
  if (lines.some((l) => PY_FILE.test(l))) {
    const frames: StackFrame[] = [];
    let header: string | undefined;
    for (const l of lines) {
      const m = PY_FILE.exec(l);
      if (m) {
        const loc = `${m[1]}:${m[2]}`;
        frames.push({ fn: m[3] ?? null, location: shortenPath(loc), full: loc, framework: FRAMEWORK.test(m[1] ?? '') });
      } else if (!/^\s/.test(l) && l.trim() && !/^Traceback /.test(l)) header = l.trim(); // "ValueError: bad" (last line)
    }
    // Python lists outermost first; show innermost (where it failed) first like V8.
    return { kind: 'python', header, frames: frames.reverse(), raw };
  }
  return { kind: 'text', frames: [], raw };
}

export type FrameGroup = { kind: 'frame'; frame: StackFrame; first: boolean } | { kind: 'framework'; frames: StackFrame[] };

/** Consecutive framework frames fold into one group; the first app frame is flagged (the usual culprit). */
export function groupFrames(frames: StackFrame[]): FrameGroup[] {
  const out: FrameGroup[] = [];
  let firstApp = true;
  for (const f of frames) {
    if (f.framework) {
      const last = out.at(-1);
      if (last && last.kind === 'framework') last.frames.push(f);
      else out.push({ kind: 'framework', frames: [f] });
    } else {
      out.push({ kind: 'frame', frame: f, first: firstApp });
      firstApp = false;
    }
  }
  return out;
}
