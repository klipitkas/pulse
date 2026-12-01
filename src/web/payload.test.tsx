import { describe, expect, it } from 'vitest';
import type { Child } from 'hono/jsx';
import { DEPTH_LIMIT_MARKER, PROTO_KEY_RENAMED, decodeError, decodePayload } from '../decode/index.js';
import { ErrorView, JsonView, PayloadView, argBlocks, tokenizeJson } from './components/index.js';
import { groupFrames, parseStack, shortenPath } from './stack.js';

const render = async (n: Child) => String(await (n as { toString(): string | Promise<string> }).toString());
const pj = (v: unknown) => decodePayload({ text: JSON.stringify(v), serialization: 'portable_json' });

describe('tokenizeJson', () => {
  it('tokenizes nesting with classes, keeps big ints as strings, unicode, markers', () => {
    const t = tokenizeJson({ a: [1, true, null], 'ü': 'x', big: '12345678901234567890', [PROTO_KEY_RENAMED]: DEPTH_LIMIT_MARKER });
    expect(t.map((x) => x.cls)).toEqual(['j-punc', 'j-key', 'j-punc', 'j-punc', 'j-num', 'j-punc', 'j-bool', 'j-punc', 'j-null', 'j-punc', 'j-punc', 'j-key', 'j-punc', 'j-str', 'j-punc', 'j-key', 'j-punc', 'j-str', 'j-punc', 'j-key', 'j-punc', 'j-str', 'j-punc']);
    expect(t.find((x) => x.text.includes('1234'))!.text).toBe('"12345678901234567890"');
    expect(t.some((x) => x.text === '"ü"')).toBe(true);
    expect(t.some((x) => x.text === JSON.stringify(PROTO_KEY_RENAMED))).toBe(true);
  });
});

describe('JsonView', () => {
  it('escapes everything', async () => {
    const html = await render(<JsonView value={{ '</span><script>': '</span><script>alert(1)</script>' }} stateKey="k" />);
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;/span&gt;&lt;script&gt;');
  });
  it('keys nodes by path and starts deep nodes closed for large values', async () => {
    const big = { list: Array.from({ length: 30 }, (_, i) => ({ i, deep: { x: i } })) };
    const html = await render(<JsonView value={big} stateKey="in" />);
    expect(html).toContain('data-key="in.list.0.deep"');
    expect(html).toMatch(/<details class="j-node" data-keep-open="" data-key="in" open=""/);
    expect(html).not.toMatch(/data-key="in\.list\.0" open=""/);
    expect(html).toContain('30 items');
    const small = await render(<JsonView value={{ a: { b: { c: 1 } } }} stateKey="s" />);
    expect(small).toMatch(/data-key="s\.a\.b" open=""/);
  });
  it('renders long strings inside objects as quoted JSON strings with real line breaks, clamped', async () => {
    const html = await render(<JsonView value={{ answer: 'line\n'.repeat(20) + '</span><script>' }} stateKey="p" />);
    expect(html).toMatch(/<span class="j-key">&quot;answer&quot;<\/span>[\s\S]*<span class="j-longwrap"><span class="j-str j-long">&quot;line\nline/);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('Show more'); // always in full
    expect(html).toContain('line\nline\nline\nline\nline\nline\nline\nline\nline\nline\nline');
  });
  it('keeps a literal backslash-n escaped and other controls escaped', async () => {
    const { jsonStringWithBreaks } = await import('./components/index.js');
    expect(jsonStringWithBreaks('a\n\nb\\nc"\t')).toBe('"a\n\nb\\\\nc\\"\\t"');
  });
});

describe('argBlocks', () => {
  it('splits TS positional arrays and Python {positionalArgs, namedArgs}', () => {
    expect(argBlocks([{ a: 1 }])).toEqual([{ label: 'arg 0', value: { a: 1 } }]);
    expect(argBlocks({ positionalArgs: [1, 'x'], namedArgs: { k: true } })).toEqual([
      { label: 'arg 0', value: 1 },
      { label: 'arg 1', value: 'x' },
      { label: 'k', value: true },
    ]);
    expect(argBlocks({ other: 1 })).toBeNull();
    expect(argBlocks('x')).toBeNull();
  });
});

describe('arguments', () => {
  it('labels and copies each argument only when there are several', async () => {
    const one = await render(<PayloadView decoded={pj([{ a: 1 }])} stateKey="i" args />);
    expect(one).not.toContain('arg-label');
    const two = await render(<PayloadView decoded={pj([{ a: 1 }, 'x'])} stateKey="i" args />);
    expect(two.match(/class="arg-label mono"/g)).toHaveLength(2);
    expect(two).toContain('aria-label="Copy arg 1"');
    const named = await render(<PayloadView decoded={pj({ positionalArgs: [1], namedArgs: { k: true } })} stateKey="i" args />);
    expect(named).toContain('<span class="arg-label mono">k</span>');
  });
  it('card placement leaves the tools to the card header', async () => {
    const html = await render(<PayloadView decoded={pj({ a: 1 })} stateKey="c" placement="card" />);
    expect(html).not.toContain('payload-tools');
  });
});

describe('PayloadView chrome', () => {
  it('moves the format into the size title; warns only for unhappy states', async () => {
    const html = await render(<PayloadView decoded={pj({ a: { b: { c: 1 } } })} stateKey="o" />);
    expect(html).toContain('title="Stored as Portable JSON');
    expect(html).not.toContain('payload-warn');
    expect(html).toContain('Expand all');
    expect(html).toContain('Copy value as JSON');
    const pickle = decodePayload({ text: Buffer.from([0x80, 0x04, 0x95, 1, 2, 3]).toString('base64'), serialization: 'py_pickle' });
    const p = await render(<PayloadView decoded={pickle} stateKey="p" />);
    expect(p).toMatch(/payload-warn">Python pickle · not decoded \(\d+ B\)/);
    expect(p).toContain('Copy the raw stored text');
  });
});

describe('parseStack', () => {
  it('parses V8 frames with and without names, async, and folds framework frames', () => {
    const st = [
      'Error: boom',
      '    at DBOS.runStep.name (/app/src/app.ts:88:15)',
      '    at async Object.run (/app/node_modules/@dbos-inc/dbos-sdk/dist/src/executor.js:10:2)',
      '    at node:internal/process/task_queues:95:5',
      '    at /app/src/other.ts:3:1',
    ].join('\n');
    const p = parseStack(st);
    expect(p.kind).toBe('v8');
    expect(p.header).toBe('Error: boom');
    expect(p.frames.map((f) => [f.fn, f.location, f.framework])).toEqual([
      ['DBOS.runStep.name', 'src/app.ts:88:15', false],
      ['Object.run', '@dbos-inc/dbos-sdk/…/executor.js:10:2', true],
      [null, 'node:internal/process/task_queues:95:5', true],
      [null, 'src/other.ts:3:1', false],
    ]);
    expect(p.frames[1]!.async).toBe(true);
    const g = groupFrames(p.frames);
    expect(g.map((x) => x.kind)).toEqual(['frame', 'framework', 'frame']);
    expect(g[0]).toMatchObject({ first: true });
  });
  it('parses Python tracebacks innermost first', () => {
    const p = parseStack('Traceback (most recent call last):\n  File "/app/main.py", line 10, in run\n    x()\n  File "/usr/lib/python3.12/site-packages/dbos/_core.py", line 5, in step\nValueError: bad');
    expect(p.kind).toBe('python');
    expect(p.header).toBe('ValueError: bad');
    expect(p.frames.map((f) => f.fn)).toEqual(['step', 'run']);
    expect(p.frames[0]!.framework).toBe(true);
  });
  it('falls back to text for anything else', () => {
    expect(parseStack('weird\nstuff').kind).toBe('text');
    expect(parseStack(undefined).frames).toEqual([]);
    expect(shortenPath('/app/src/a.ts:1:2')).toBe('src/a.ts:1:2');
  });
});

describe('ErrorView', () => {
  it('pill, message, facts, frames, cause chain, AggregateError, raw', async () => {
    const err = decodeError({
      text: JSON.stringify({
        name: 'PaymentError',
        message: 'declined <b>',
        code: 'card_declined',
        stack: 'PaymentError: declined\n    at charge (/app/src/pay.ts:5:1)',
        cause: { name: 'TimeoutError', message: 'upstream' },
        errors: [{ name: 'E1', message: 'one' }],
      }),
      serialization: 'portable_json',
    });
    const html = await render(<ErrorView decoded={err} stateKey="e" />);
    expect(html).toContain('<span class="err-pill mono">PaymentError</span>');
    expect(html).toContain('declined &lt;b&gt;');
    expect(html).toContain('card_declined');
    expect(html).toContain('class="frame is-culprit"');
    expect(html).toContain('Caused by');
    expect(html).toContain('TimeoutError');
    expect(html).toContain('1 errors');
    expect(html).toContain('Raw error');
    expect(html).toContain('Copy error and stack as text');
  });
  it('pickled Python errors say not decoded', async () => {
    const d = decodeError({ text: Buffer.from([0x80, 0x04, 0x95, 1, 2]).toString('base64'), serialization: 'py_pickle' });
    const html = await render(<ErrorView decoded={d} stateKey="e" />);
    expect(html).toContain('Python exception');
    expect(html).toContain('Not decoded: pickled by the Python SDK');
  });
});
