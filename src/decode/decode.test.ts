import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RawPayload } from '../sysdb/types.js';
import { DEPTH_LIMIT_MARKER, FORMAT, PROTO_KEY_RENAMED, decodeError, decodePayload, isLongText, type Decoded } from './index.js';

// Fixtures were produced by running the real serializers; see fixtures/generate.md.
interface Fixture extends RawPayload {
  name: string;
  generator: string;
}
function load(lang: string): Map<string, Fixture> {
  const list = JSON.parse(readFileSync(new URL(`./fixtures/${lang}.json`, import.meta.url), 'utf8')) as Fixture[];
  return new Map(list.map((f) => [f.name, f]));
}
const fixtures = new Map<string, Fixture>([...load('ts'), ...load('py'), ...load('go'), ...load('java')]);
function fx(name: string): Fixture {
  const f = fixtures.get(name);
  if (!f) throw new Error(`missing fixture ${name}`);
  return f;
}
const raw = (name: string): RawPayload => ({ text: fx(name).text, serialization: fx(name).serialization });
const nullSer = (name: string): RawPayload => ({ text: fx(name).text, serialization: null });

/** Every decoded result must be safe to render as JSON. */
function expectDisplaySafe(d: Decoded) {
  expect(() => JSON.stringify(d.value)).not.toThrow();
  if (d.kind === 'json') expect(JSON.parse(d.display)).toEqual(d.value);
}

describe('every fixture decodes with the expected kind and format', () => {
  const expected: Record<string, [Decoded['kind'], string]> = {
    ts_sj_nested: ['json', FORMAT.superjson],
    ts_sj_date: ['json', FORMAT.superjson],
    ts_sj_bigint: ['json', FORMAT.superjson],
    ts_sj_map: ['json', FORMAT.superjson],
    ts_sj_map_nonstring_keys: ['json', FORMAT.superjson],
    ts_sj_set: ['json', FORMAT.superjson],
    ts_sj_error_value: ['json', FORMAT.superjson],
    ts_sj_long_string: ['json', FORMAT.superjson],
    ts_sj_undefined: ['json', FORMAT.superjson],
    ts_sj_undefined_field: ['json', FORMAT.superjson],
    ts_sj_regexp: ['json', FORMAT.superjson],
    ts_sj_buffer: ['json', FORMAT.superjson],
    ts_sj_proto_key: ['json', FORMAT.superjson],
    ts_sj_args: ['json', FORMAT.superjson],
    ts_sj_custom_recipe: ['json', FORMAT.superjsonRaw],
    ts_sj_error: ['json', FORMAT.superjson],
    ts_sj_aggregate_error: ['json', FORMAT.superjson],
    ts_portable_error: ['json', FORMAT.portable],
    ts_portable_value: ['json', FORMAT.portable],
    ts_portable_args: ['json', FORMAT.portable],
    ts_legacy_value: ['json', FORMAT.tsLegacy],
    ts_legacy_args: ['json', FORMAT.tsLegacy],
    ts_legacy_error: ['json', FORMAT.json],
    py_pickle_dict: ['opaque', FORMAT.pickleScanned],
    py_pickle_none: ['opaque', FORMAT.pickle],
    py_pickle_int: ['opaque', FORMAT.pickle],
    py_pickle_object: ['opaque', FORMAT.pickleScanned],
    py_pickle_args: ['opaque', FORMAT.pickleScanned],
    py_pickle_error: ['opaque', FORMAT.pickleScanned],
    py_portable_value: ['json', FORMAT.portable],
    py_portable_args: ['json', FORMAT.portable],
    py_portable_error: ['json', FORMAT.portable],
    py_jsonpickle_args: ['json', FORMAT.jsonPickle],
    py_jsonpickle_error: ['json', FORMAT.jsonPickle],
    go_json_struct: ['json', FORMAT.goJson],
    go_json_string: ['json', FORMAT.goJson],
    go_json_nil: ['json', FORMAT.goNil],
    go_portable_value: ['json', FORMAT.portable],
    go_error_dbos_gob: ['opaque', FORMAT.gob],
    go_error_plain: ['text', FORMAT.text],
    go_gob_value: ['opaque', FORMAT.gob],
    go_error_portable: ['json', FORMAT.portable],
    java_pojo: ['json', FORMAT.java],
    java_args: ['json', FORMAT.java],
    java_string: ['json', FORMAT.java],
    java_long: ['json', FORMAT.java],
    java_null: ['json', FORMAT.java],
    java_error: ['json', FORMAT.java],
    java_portable_value: ['json', FORMAT.portable],
    java_portable_error: ['json', FORMAT.portable],
  };

  it('covers all fixtures', () => {
    expect(Object.keys(expected).sort()).toEqual([...fixtures.keys()].sort());
  });

  for (const [name, [kind, format]] of Object.entries(expected)) {
    it(name, () => {
      const d = decodePayload(raw(name));
      expect(d.kind).toBe(kind);
      expect(d.format).toBe(format);
      expect(d.source).toBe(fx(name).serialization ?? 'sniffed: JSON');
      expect(d.rawBytes).toBe(Buffer.byteLength(fx(name).text!, 'utf8'));
      expect(d.truncated).toBe(false);
      expectDisplaySafe(d);
    });
  }
});

describe('TS superjson (js_superjson)', () => {
  it('nested objects', () => {
    expect(decodePayload(raw('ts_sj_nested')).value).toEqual({
      user: { id: 7, name: 'Ada', tags: ['a', 'b'], address: { city: 'Athens', geo: { lat: 37.98, lng: 23.72 } } },
      ok: true,
      n: null,
    });
  });
  it('Date → ISO string (including referential equalities)', () => {
    expect(decodePayload(raw('ts_sj_date')).value).toEqual({ at: '2026-01-02T03:04:05.678Z', list: ['2026-01-02T03:04:05.678Z'] });
  });
  it('BigInt → exact decimal string', () => {
    expect(decodePayload(raw('ts_sj_bigint')).value).toEqual({ big: '12345678901234567890' });
  });
  it('Map with string keys → object; other keys → entries', () => {
    expect(decodePayload(raw('ts_sj_map')).value).toEqual({ a: 1, b: { c: 2 } });
    expect(decodePayload(raw('ts_sj_map_nonstring_keys')).value).toEqual([
      [1, 'one'],
      [{ k: 1 }, 'obj'],
    ]);
  });
  it('Set → array', () => {
    expect(decodePayload(raw('ts_sj_set')).value).toEqual([1, 'two', 3]);
  });
  it('Error value → {name, message} without a fabricated stack', () => {
    expect(decodePayload(raw('ts_sj_error_value')).value).toEqual({ err: { name: 'Error', message: 'outer failure' } });
  });
  it('undefined → null', () => {
    expect(decodePayload(raw('ts_sj_undefined')).value).toBeNull();
    expect(decodePayload(raw('ts_sj_undefined_field')).value).toEqual({ a: null, b: 1 });
  });
  it('RegExp → string', () => {
    expect(decodePayload(raw('ts_sj_regexp')).value).toEqual({ re: '/ab+c/gi' });
  });
  it('DBOS Buffer recipe → {type: "Buffer", data}', () => {
    expect(decodePayload(raw('ts_sj_buffer')).value).toEqual({ buf: { type: 'Buffer', data: [104, 101, 108, 108, 111] } });
  });
  it('workflow args array with Date and BigInt', () => {
    expect(decodePayload(raw('ts_sj_args')).value).toEqual([{ orderId: 'o-1', at: '2026-01-02T03:04:05.678Z' }, '42']);
  });
  it('unknown custom recipe falls back to the json part', () => {
    const d = decodePayload(raw('ts_sj_custom_recipe'));
    expect(d.format).toBe('TS superjson (custom types shown raw)');
    expect(d.value).toEqual({ price: { cents: 1999, ccy: 'EUR' }, when: '2026-01-02T03:04:05.678Z' });
  });
  it('a 5,000-char string is long text', () => {
    const d = decodePayload(raw('ts_sj_long_string'));
    expect(typeof d.value).toBe('string');
    expect((d.value as string).length).toBe(5000);
    expect(isLongText(d)).toBe(true);
  });
  it('a js_superjson row without the marker is still shown as JSON', () => {
    const d = decodePayload({ text: '{"a":1}', serialization: 'js_superjson' });
    expect(d.kind).toBe('json');
    expect(d.format).toBe('TS superjson (no marker, shown as JSON)');
    expect(d.value).toEqual({ a: 1 });
  });
  it('malformed meta falls back instead of throwing', () => {
    for (const meta of ['"x"', '{"values":{"a":["symbol"]}}', '{"values":{"a":[["class","Foo"]]}}', '{"values":{"a":["nope"]}}']) {
      const d = decodePayload({ text: `{"json":{"a":"x"},"meta":${meta},"__dbos_serializer":"superjson"}`, serialization: 'js_superjson' });
      expect(d.format).toBe(FORMAT.superjsonRaw);
      expect(d.value).toEqual({ a: 'x' });
    }
  });
  it('superjson cycles are cut', () => {
    const d = decodePayload({
      // Exactly what superjson.serialize writes for `a.self = a` and `b.x.back = b.x`.
      text: '{"json":{"name":"root","self":null},"meta":{"referentialEqualities":[["self"]],"v":1},"__dbos_serializer":"superjson"}',
      serialization: 'js_superjson',
    });
    expect(d).toMatchObject({ format: FORMAT.superjson, value: { name: 'root', self: '[Circular]' } });
    const nested = decodePayload({
      text: '{"json":{"x":{"back":null}},"meta":{"referentialEqualities":{"x":["x.back"]},"v":1},"__dbos_serializer":"superjson"}',
      serialization: 'js_superjson',
    });
    expect(nested.value).toEqual({ x: { back: '[Circular]' } });
  });
  it('NaN / Infinity become strings', () => {
    const d = decodePayload({
      text: '{"json":{"a":"NaN","b":"Infinity"},"meta":{"values":{"a":["number"],"b":["number"]}},"__dbos_serializer":"superjson"}',
      serialization: 'js_superjson',
    });
    expect(d.value).toEqual({ a: 'NaN', b: 'Infinity' });
  });
});

describe('legacy TS (pre-superjson DBOSReplacer, NULL serialization)', () => {
  it('revives dbos_Date and dbos_BigInt markers, keeps Buffer JSON', () => {
    const d = decodePayload(raw('ts_legacy_value'));
    expect(d.source).toBe('sniffed: JSON');
    expect(d.value).toEqual({
      at: '2026-01-02T03:04:05.678Z',
      big: '98765432109876543210',
      buf: { type: 'Buffer', data: [1, 2, 3] },
      nested: { list: [1, 'x', null] },
    });
    expect(decodePayload(raw('ts_legacy_args')).value).toEqual(['plain', 1, { when: '2026-01-02T03:04:05.678Z' }]);
  });
  it('markers are not revived in explicit portable_json', () => {
    const d = decodePayload({ text: fx('ts_legacy_value').text, serialization: 'portable_json' });
    expect((d.value as Record<string, unknown>).at).toEqual({ dbos_type: 'dbos_Date', dbos_data: '2026-01-02T03:04:05.678Z' });
  });
});

describe('Python', () => {
  it('py_pickle is never decoded, only sized', () => {
    const d = decodePayload(raw('py_pickle_object'));
    expect(d.kind).toBe('opaque');
    expect(d.value).toBeUndefined();
    expect(d.display).toBe(fx('py_pickle_object').text);
    expect(d.binaryBytes).toBe(Buffer.from(fx('py_pickle_object').text!, 'base64').length);
  });
  it('pickled None and small ints stay opaque', () => {
    expect(decodePayload(raw('py_pickle_none'))).toMatchObject({ kind: 'opaque', binaryBytes: 4 });
    expect(decodePayload(raw('py_pickle_int'))).toMatchObject({ kind: 'opaque', binaryBytes: 5 });
  });
  it('portable JSON keeps non-ASCII text', () => {
    expect(decodePayload(raw('py_portable_value')).value).toEqual({
      a: 1,
      when: '2026-01-02T03:04:05.000Z',
      price: '19.99',
      tags: ['x'],
      ñ: 'ελληνικά',
    });
  });
});

describe('Go', () => {
  it('DBOS_JSON is base64 of JSON', () => {
    expect(decodePayload(raw('go_json_struct')).value).toEqual({
      id: 'o-1',
      total: 19.99,
      items: ['a', 'b'],
      placed: '2026-01-02T03:04:05Z',
      meta: { k: 'v' },
    });
    expect(decodePayload(raw('go_json_string')).value).toBe('hello from go');
  });
  it('__DBOS_NIL is a nil value', () => {
    expect(decodePayload(raw('go_json_nil'))).toMatchObject({ kind: 'json', value: null, display: 'null' });
    expect(decodePayload({ text: '__DBOS_NIL', serialization: 'DBOS_GOB' })).toMatchObject({ kind: 'json', value: null });
  });
  it('gob (DBOS_GOB values, gob-encoded errors under DBOS_JSON) is opaque with byte size', () => {
    expect(decodePayload(raw('go_gob_value'))).toMatchObject({ kind: 'opaque', binaryBytes: Buffer.from(fx('go_gob_value').text!, 'base64').length });
    expect(decodePayload(raw('go_error_dbos_gob'))).toMatchObject({ kind: 'opaque', format: FORMAT.gob });
  });
  it('the empty serialization string is treated like NULL', () => {
    expect(decodePayload({ text: fx('go_json_struct').text, serialization: '' }).format).toBe(FORMAT.goJson);
  });
});

describe('Java', () => {
  it('keeps @class keys and type wrappers by default', () => {
    const d = decodePayload(raw('java_pojo'));
    expect((d.value as Record<string, unknown>)['@class']).toBe('dev.dbos.transact.json.GenFixtures$Person');
    expect((d.value as Record<string, unknown>).big).toEqual(['java.lang.Long', 1234567890123]);
  });
  it('hideJavaClassKeys strips @class and unwraps ["type", value]', () => {
    const opts = { hideJavaClassKeys: true };
    expect(decodePayload(raw('java_pojo'), opts).value).toEqual({
      address: { city: 'Seattle', zip: '98101' },
      age: 30,
      big: 1234567890123,
      extra: { k: 1 },
      joined: '2026-01-02T03:04:05Z',
      name: 'Alice',
      tags: ['a', 'b'],
    });
    expect(decodePayload(raw('java_args'), opts).value).toEqual(['hello', 42, 7, [1, 2]]);
    expect(decodePayload(raw('java_long'), opts).value).toBe(1234567890123);
    expect(decodePayload(raw('java_string'), opts).value).toBe('plain string');
  });
  it('hideJavaClassKeys does not touch other formats', () => {
    const d = decodePayload({ text: '{"@class":"x.Y","a":["java.lang.Long",1]}', serialization: 'portable_json' }, { hideJavaClassKeys: true });
    expect(d.value).toEqual({ '@class': 'x.Y', a: ['java.lang.Long', 1] });
  });
});

describe('NULL serialization: sniffing', () => {
  const cases: [string, string, string][] = [
    ['ts_sj_date', FORMAT.superjson, 'sniffed: superjson marker'],
    ['ts_sj_custom_recipe', FORMAT.superjsonRaw, 'sniffed: superjson marker'],
    ['ts_legacy_value', FORMAT.tsLegacy, 'sniffed: JSON'],
    ['ts_portable_value', FORMAT.json, 'sniffed: JSON'],
    ['py_jsonpickle_args', FORMAT.jsonPickle, 'sniffed: JSON'],
    ['py_pickle_dict', FORMAT.pickleScanned, 'sniffed: pickle header (protocol 4)'],
    ['py_pickle_none', FORMAT.pickle, 'sniffed: pickle header (protocol 4)'],
    ['go_json_struct', FORMAT.goJson, 'sniffed: base64 JSON'],
    ['go_json_string', FORMAT.goJson, 'sniffed: base64 JSON'],
    ['go_json_nil', FORMAT.goNil, 'sniffed: Go nil marker'],
    ['go_error_plain', FORMAT.text, 'sniffed: text'],
    ['go_gob_value', FORMAT.text, 'sniffed: text'],
    ['java_pojo', FORMAT.json, 'sniffed: JSON'],
  ];
  for (const [name, format, source] of cases) {
    it(`${name} → ${format}`, () => {
      const d = decodePayload(nullSer(name));
      expect(d.format).toBe(format);
      expect(d.source).toBe(source);
      expectDisplaySafe(d);
    });
  }
  it('pickle protocols 2, 3 and 5 are detected; other 0x80 prefixes are not', () => {
    const b64 = (bytes: number[]) => Buffer.from(bytes).toString('base64');
    for (const p of [2, 3, 5]) expect(decodePayload({ text: b64([0x80, p, 0x4e, 0x2e]), serialization: null }).format).toBe(FORMAT.pickle);
    expect(decodePayload({ text: b64([0x80, 6, 0x4e, 0x2e]), serialization: null }).format).toBe(FORMAT.text);
  });
  it('plain words that happen to be valid base64 stay text', () => {
    expect(decodePayload({ text: 'abcd', serialization: null }).kind).toBe('text');
    expect(decodePayload({ text: 'timeout reached', serialization: null }).kind).toBe('text');
  });
});

describe('NULL serialization: language hint', () => {
  it('ts: superjson or legacy JSON', () => {
    expect(decodePayload(nullSer('ts_sj_date'), { language: 'ts' })).toMatchObject({ format: FORMAT.superjson, source: 'language default: ts' });
    expect(decodePayload(nullSer('ts_legacy_value'), { language: 'ts' }).format).toBe(FORMAT.tsLegacy);
  });
  it('py: pickle, falling back to sniffing for pre-2.0 jsonpickle rows', () => {
    expect(decodePayload(nullSer('py_pickle_dict'), { language: 'py' })).toMatchObject({ format: FORMAT.pickleScanned, source: 'language default: py' });
    expect(decodePayload(nullSer('py_jsonpickle_args'), { language: 'py' }).format).toBe(FORMAT.jsonPickle);
  });
  it('go: base64 JSON, gob or plain error text', () => {
    expect(decodePayload(nullSer('go_json_struct'), { language: 'go' })).toMatchObject({ format: FORMAT.goJson, source: 'language default: go' });
    expect(decodePayload(nullSer('go_gob_value'), { language: 'go' }).format).toBe(FORMAT.gob);
    expect(decodePayload(nullSer('go_error_plain'), { language: 'go' })).toMatchObject({ kind: 'text', source: 'sniffed: text' });
  });
  it('java: Jackson, honouring hideJavaClassKeys', () => {
    const d = decodePayload(nullSer('java_long'), { language: 'java', hideJavaClassKeys: true });
    expect(d).toMatchObject({ format: FORMAT.java, value: 1234567890123 });
  });
});

describe('other cases', () => {
  it('a null text is kind null', () => {
    expect(decodePayload({ text: null, serialization: null })).toMatchObject({ kind: 'null', display: '', rawBytes: 0, truncated: false });
    expect(decodePayload({ text: null, serialization: 'portable_json' }).kind).toBe('null');
  });
  it('unknown serialization names are opaque and labelled', () => {
    const d = decodePayload({ text: '{"a":1}', serialization: 'custom_serializer' });
    expect(d).toMatchObject({ kind: 'opaque', source: 'custom_serializer', display: '{"a":1}' });
    expect(d.format).toContain('custom_serializer');
    expect(d.value).toBeUndefined();
  });
  it('invalid portable JSON is shown as text', () => {
    expect(decodePayload({ text: '{oops', serialization: 'portable_json' })).toMatchObject({ kind: 'text', display: '{oops' });
  });
  it('integers beyond 2^53 keep their exact digits', () => {
    const d = decodePayload({ text: '{"id":9007199254740993,"f":1.5,"small":-3}', serialization: 'portable_json' });
    expect(d.value).toEqual({ id: '9007199254740993', f: 1.5, small: -3 });
    const go = decodePayload({ text: Buffer.from('[12345678901234567890]').toString('base64'), serialization: 'DBOS_JSON' });
    expect(go.value).toEqual(['12345678901234567890']);
  });
});

describe('prototype pollution', () => {
  const payloads: RawPayload[] = [
    { text: '{"__proto__":{"polluted":"yes"},"a":1}', serialization: 'portable_json' },
    { text: '{"\\u005f_proto__":{"polluted":"yes"},"a":1}', serialization: 'portable_json' },
    { text: '{"a":{"__proto__":{"polluted":"yes"}}}', serialization: null },
    { text: '{"@class":"x.Y","__proto__":{"polluted":"yes"}}', serialization: 'java_jackson' },
    { text: '{"json":{"__proto__":{"polluted":"yes"},"a":1},"__dbos_serializer":"superjson"}', serialization: 'js_superjson' },
    {
      text: '{"json":{"__proto__":{"polluted":"2020-01-01T00:00:00.000Z"},"a":1},"meta":{"values":{"__proto__.polluted":["Date"]}},"__dbos_serializer":"superjson"}',
      serialization: 'js_superjson',
    },
    {
      text: '{"json":{"a":1},"meta":{"referentialEqualities":{"a":["constructor.prototype.polluted"]}},"__dbos_serializer":"superjson"}',
      serialization: 'js_superjson',
    },
    {
      text: '{"json":[["__proto__",{"polluted":"yes"}]],"meta":{"values":["map"]},"__dbos_serializer":"superjson"}',
      serialization: 'js_superjson',
    },
    { text: Buffer.from('{"__proto__":{"polluted":"yes"}}').toString('base64'), serialization: 'DBOS_JSON' },
  ];

  for (const [i, p] of payloads.entries()) {
    it(`payload ${i} cannot pollute and keeps __proto__ as visible data`, () => {
      const d = decodePayload(p);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect((Object.prototype as unknown as Record<string, unknown>).polluted).toBeUndefined();
      // No object in the result has a non-standard prototype or an own __proto__ key.
      const stack: unknown[] = [d.value];
      while (stack.length) {
        const v = stack.pop();
        if (typeof v !== 'object' || v === null) continue;
        expect([Object.prototype, Array.prototype]).toContain(Object.getPrototypeOf(v));
        expect(Object.prototype.hasOwnProperty.call(v, '__proto__')).toBe(false);
        // "polluted" may only appear as the renamed key's own data, never inherited.
        if ('polluted' in v) expect(Object.prototype.hasOwnProperty.call(v, 'polluted')).toBe(true);
        stack.push(...Object.values(v));
      }
      // Spreading / assigning the result into another object is safe as well.
      const target = Object.assign({}, d.value);
      expect(Object.getPrototypeOf(target)).toBe(Object.prototype);
      expectDisplaySafe(d);
    });
  }

  it('the renamed key carries the data', () => {
    const d = decodePayload(payloads[0]!);
    expect(d.value).toEqual({ [PROTO_KEY_RENAMED]: { polluted: 'yes' }, a: 1 });
    const sj = decodePayload(payloads[4]!);
    expect(sj.format).toBe(FORMAT.superjsonRaw);
    expect(sj.value).toEqual({ [PROTO_KEY_RENAMED]: { polluted: 'yes' }, a: 1 });
  });
});

describe('limits', () => {
  it('maxChars truncates display (and long strings inside value)', () => {
    const d = decodePayload(raw('ts_sj_long_string'), { maxChars: 100 });
    expect(d.truncated).toBe(true);
    expect(d.display.length).toBe(100);
    expect(d.value as string).toMatch(/^Lorem ipsum.*…\[4900 more chars\]$/);
    const t = decodePayload({ text: 'x'.repeat(500), serialization: null }, { maxChars: 10 });
    expect(t).toMatchObject({ kind: 'text', display: 'x'.repeat(10), truncated: true, rawBytes: 500 });
    const o = decodePayload(raw('py_pickle_dict'), { maxChars: 8 });
    expect(o).toMatchObject({ kind: 'opaque', display: 'gASVOwAA', truncated: true, binaryBytes: 70 });
  });
  it('truncation never splits a surrogate pair', () => {
    const d = decodePayload({ text: 'a😀😀', serialization: null }, { maxChars: 2 });
    expect(d.display).toBe('a');
  });
  it('deep values are cut at maxDepth', () => {
    const deep = '['.repeat(100) + '1' + ']'.repeat(100);
    const d = decodePayload({ text: deep, serialization: 'portable_json' }, { maxDepth: 3 });
    expect(d.value).toEqual([[[DEPTH_LIMIT_MARKER]]]);
    expect(d.truncated).toBe(true);
    expect(decodePayload({ text: deep, serialization: 'portable_json' }).display).toContain(DEPTH_LIMIT_MARKER);
  });
  it('extremely deep JSON does not overflow the stack', () => {
    const n = 200_000;
    const deep = '['.repeat(n) + ']'.repeat(n);
    for (const serialization of ['portable_json', null]) {
      const d = decodePayload({ text: deep, serialization });
      expect(d.kind).not.toBe('opaque');
      expect(d.display.length).toBeLessThanOrEqual(200_000);
    }
    const sj = decodePayload({ text: `{"json":${deep},"__dbos_serializer":"superjson"}`, serialization: 'js_superjson' });
    expect(sj.kind).toBe('json');
  });
  it('large base64 payloads are sniffed from their first bytes only', () => {
    // ~68 MB of base64 (51 MB decoded): pickle detection and the Go size cap must not decode it.
    const body = 'A'.repeat(68 * 1024 * 1024);
    const started = Date.now();
    const pickle = decodePayload({ text: `gASV${body}`, serialization: null }, { maxChars: 1000 });
    expect(pickle).toMatchObject({ kind: 'opaque', format: FORMAT.pickle, truncated: true });
    expect(pickle.binaryBytes).toBe(((body.length + 4) / 4) * 3);
    const go = decodePayload({ text: body, serialization: 'DBOS_JSON' }, { maxChars: 1000 });
    expect(go).toMatchObject({ kind: 'opaque', format: 'Go JSON (too large to decode)' });
    const sniffed = decodePayload({ text: body, serialization: null }, { maxChars: 1000 });
    expect(sniffed.kind).toBe('text');
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('decodeError', () => {
  const summaries: [string, string | null][] = [
    ['ts_sj_error', 'Error: payment declined'],
    ['ts_sj_aggregate_error', 'AggregateError: many failed'],
    ['ts_portable_error', 'ValidationError: bad input'],
    ['ts_legacy_error', 'TypeError: legacy boom'],
    ['py_portable_error', 'CodedError: already exists'],
    ['py_pickle_error', 'ValueError: py boom'],
    ['py_jsonpickle_error', 'ValueError: old boom'],
    ['go_error_portable', 'Portable Error: portable boom'],
    ['go_error_plain', 'plain boom'],
    ['go_error_dbos_gob', null],
    ['java_error', 'OrderFailed: order o-1 failed'],
    ['java_portable_error', 'ValidationError: bad input'],
  ];
  for (const [name, summary] of summaries) {
    it(`${name} → ${summary}`, () => {
      expect(decodeError(raw(name)).summary).toBe(summary);
      expect(decodeError(raw(name), { hideJavaClassKeys: true }).summary).toBe(summary);
    });
  }
  it('keeps the full detail: TS cause chain and AggregateError errors', () => {
    const d = decodeError(raw('ts_sj_error'));
    expect(d.value).toMatchObject({ name: 'Error', message: 'payment declined', cause: { name: 'RangeError', message: 'amount too large' } });
    expect((d.value as { stack: string }).stack).toContain('Error: payment declined');
    const agg = decodeError(raw('ts_sj_aggregate_error'));
    expect((agg.value as { errors: { name: string }[] }).errors.map((e) => e.name)).toEqual(['Error', 'TypeError']);
  });
  it('Java WireThrowable keeps the stack preview; base64 Java serialization is never read', () => {
    const d = decodeError(raw('java_error'), { hideJavaClassKeys: true });
    expect(d.value).toMatchObject({ causeType: 'java.lang.IllegalStateException', stackPreview: ['com.example.Orders.place(Orders.java:42)'] });
  });
  it('a thrown string and a null error', () => {
    const s = decodeError({ text: '{"json":"just a string","__dbos_serializer":"superjson"}', serialization: 'js_superjson' });
    expect(s.summary).toBe('just a string');
    expect(decodeError({ text: null, serialization: null }).summary).toBeNull();
  });
  it('summaries are capped', () => {
    const d = decodeError({ text: JSON.stringify({ name: 'E', message: 'm'.repeat(2000) }), serialization: 'portable_json' });
    expect(d.summary!.length).toBeLessThanOrEqual(501);
  });
});

describe('isLongText', () => {
  it('long or multi-line strings are text; objects and short strings are not', () => {
    expect(isLongText(decodePayload(raw('ts_sj_long_string')))).toBe(true);
    expect(isLongText(decodePayload({ text: '"line 1\\nline 2"', serialization: 'portable_json' }))).toBe(true);
    expect(isLongText(decodePayload(raw('go_json_string')))).toBe(false);
    expect(isLongText(decodePayload(raw('ts_sj_nested')))).toBe(false);
    expect(isLongText(decodePayload(raw('py_pickle_dict')))).toBe(false);
    expect(isLongText(decodePayload({ text: 'x'.repeat(300), serialization: null }))).toBe(true);
    expect(isLongText(decodePayload(raw('go_json_string')), 5)).toBe(true);
  });
});
