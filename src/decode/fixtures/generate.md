# Decoder fixtures: how they were generated

The JSON files in this folder (`ts.json`, `py.json`, `go.json`, `java.json`) hold payloads written by
the real DBOS serializers, exactly as they are stored in the system database (`text`, `serialization`).
`src/decode/decode.test.ts` reads them. Regenerating is manual and never runs in CI.

Each entry: `{ "name", "generator", "serialization", "text" }`. `serialization: null` means the
column was NULL (rows written before the column existed).

Downloaded packages are untrusted: work in a scratch directory outside the repo, put each install in
its own empty directory, keep the scripts in another directory, and pass paths as arguments.

```sh
mkdir -p gen/ts57 gen/ts33 gen/scripts gen/out
```

## TypeScript (`ts.json`)

- `@dbos-inc/dbos-sdk@5.7.0`: `DBOSJSON` (`js_superjson`), `DBOSPortableJSON` (`portable_json`),
  `serializeResErrorWithSerializer` for errors (`src/serialization.ts`).
- `@dbos-inc/dbos-sdk@3.3.10`: the last release line before "Switch to SuperJSON for workflow inputs and
  all function outputs" (#1060, first released in v3.4). Its `DBOSJSON` is `JSON.stringify` with
  `DBOSReplacer` (`src/utils.ts`), which writes `{"dbos_type":"dbos_Date","dbos_data":ISO}` and
  `{"dbos_type":"dbos_BigInt","dbos_data":"123"}`; Buffers come out as Node's `{"type":"Buffer","data":[...]}`.
  Errors were `DBOSJSON.stringify(serializeError(e))`.

Stack traces are scrubbed to `/app/...` so the fixtures carry no machine paths.

```sh
(cd gen/ts57 && npm init -y && npm i --ignore-scripts @dbos-inc/dbos-sdk@5.7.0)
(cd gen/ts33 && npm init -y && npm i --ignore-scripts @dbos-inc/dbos-sdk@3.3.10)
node gen/scripts/gen-ts.cjs "$PWD/gen/ts57/node_modules" "$PWD/gen/ts33/node_modules" gen/out
```

`gen/scripts/gen-ts.cjs`:

```js
// Usage: node gen-ts.cjs <ts57 node_modules dir> <ts33 node_modules dir> <out dir>
const path = require('node:path');
const fs = require('node:fs');
const [nm57, nm33, out] = process.argv.slice(2);
const ser = require(path.join(nm57, '@dbos-inc/dbos-sdk/dist/src/serialization.js'));
const legacy = require(path.join(nm33, '@dbos-inc/dbos-sdk/dist/src/utils.js'));
const { serializeError: serializeError33 } = require(path.join(nm33, 'serialize-error'));
const v57 = require(path.join(nm57, '@dbos-inc/dbos-sdk/package.json')).version;
const v33 = require(path.join(nm33, '@dbos-inc/dbos-sdk/package.json')).version;

async function main() {
  const fx = [];
  const add = (name, generator, r) => fx.push({ name, generator, serialization: r.serialization, text: r.serializedValue });
  const sj = (name, value) => add(name, `dbos-sdk@${v57} serializeValue(native)`, { serializedValue: ser.DBOSJSON.stringify(value), serialization: ser.DBOSJSON.name() });
  const date = new Date('2026-01-02T03:04:05.678Z');
  sj('ts_sj_nested', { user: { id: 7, name: 'Ada', tags: ['a', 'b'], address: { city: 'Athens', geo: { lat: 37.98, lng: 23.72 } } }, ok: true, n: null });
  sj('ts_sj_date', { at: date, list: [date] });
  sj('ts_sj_bigint', { big: 12345678901234567890n });
  sj('ts_sj_map', new Map([['a', 1], ['b', { c: 2 }]]));
  sj('ts_sj_map_nonstring_keys', new Map([[1, 'one'], [{ k: 1 }, 'obj']]));
  sj('ts_sj_set', new Set([1, 'two', 3]));
  const err = new Error('outer failure', { cause: new TypeError('inner cause') });
  sj('ts_sj_error_value', { err });
  sj('ts_sj_long_string', 'Lorem ipsum dolor sit amet. '.repeat(200).slice(0, 5000));
  sj('ts_sj_undefined', undefined);
  sj('ts_sj_undefined_field', { a: undefined, b: 1 });
  sj('ts_sj_regexp', { re: /ab+c/gi });
  sj('ts_sj_buffer', { buf: Buffer.from('hello') });
  sj('ts_sj_proto_key', JSON.parse('{"__proto__":{"polluted":"yes"},"safe":1}'));
  sj('ts_sj_args', [{ orderId: 'o-1', at: date }, 42n]);
  // A custom recipe that Pulse does not know about.
  ser.registerSerializationRecipe({ name: 'Money', isApplicable: (v) => v instanceof Money, serialize: (v) => ({ cents: v.cents, ccy: v.ccy }), deserialize: (s) => new Money(s.cents, s.ccy) });
  sj('ts_sj_custom_recipe', { price: new Money(1999, 'EUR'), when: date });

  // Errors (workflow_status.error / operation_outputs.error)
  const e1 = new Error('payment declined', { cause: new RangeError('amount too large') });
  add('ts_sj_error', `dbos-sdk@${v57} serializeResErrorWithSerializer(js_superjson)`, await ser.serializeResErrorWithSerializer(e1, ser.DBOSJSON, 'js_superjson'));
  const agg = new AggregateError([new Error('first'), new TypeError('second')], 'many failed');
  add('ts_sj_aggregate_error', `dbos-sdk@${v57} serializeResErrorWithSerializer(js_superjson)`, await ser.serializeResErrorWithSerializer(agg, ser.DBOSJSON, 'js_superjson'));
  const pe = Object.assign(new Error('bad input'), { name: 'ValidationError', code: 400, data: { field: 'email' } });
  add('ts_portable_error', `dbos-sdk@${v57} serializeResErrorWithSerializer(portable_json)`, await ser.serializeResErrorWithSerializer(pe, ser.DBOSJSON, 'portable_json'));

  // Portable
  add('ts_portable_value', `dbos-sdk@${v57} serializeValue(portable)`, await ser.serializeValue({ at: date, big: 5n, m: new Map([['k', 'v']]), s: new Set([1, 2]) }, ser.DBOSJSON, 'portable'));
  add('ts_portable_args', `dbos-sdk@${v57} serializeArgs(portable)`, await ser.serializeArgs(['hello', 3], undefined, ser.DBOSJSON, 'portable'));

  // Legacy (pre-#1060) DBOSJSON with DBOSReplacer; serialization column did not exist (NULL).
  const lg = (name, value) => fx.push({ name, generator: `dbos-sdk@${v33} DBOSJSON.stringify (DBOSReplacer)`, serialization: null, text: legacy.DBOSJSON.stringify(value) });
  lg('ts_legacy_value', { at: date, big: 98765432109876543210n, buf: Buffer.from([1, 2, 3]), nested: { list: [1, 'x', null] } });
  lg('ts_legacy_args', ['plain', 1, { when: date }]);
  lg('ts_legacy_error', serializeError33(new TypeError('legacy boom')));

  // Scrub local paths from stack traces so fixtures carry no machine details.
  const scrub = (t) => (t === null ? t : t.split(__dirname).join('/app').replace(/\\n {4}at [^\\"]*node:internal[^\\"]*?(?=\\n|")/g, ''));
  for (const f of fx) f.text = scrub(f.text);
  fs.writeFileSync(path.join(out, 'ts.json'), JSON.stringify(fx, null, 2) + '\n');
  console.log(fx.length, 'TS fixtures');
}
class Money { constructor(c, ccy) { this.cents = c; this.ccy = ccy; } }
main();
```

## Python (`py.json`)

- `dbos==3.7.0`: `serialize_value` / `serialize_args` / `serialize_exception` from `dbos/_serialization.py`
  with `DBOSDefaultSerializer` (`py_pickle`, base64 of `pickle.dumps`) and the portable format.
  The pickle fixtures are only ever *detected* by Pulse, never unpickled.
- Before 2.0, dbos-transact-py stored `jsonpickle.encode(v, unpicklable=True)` with no serialization
  column (`git show 5f87a46^:dbos/_serialization.py`), reproduced with `jsonpickle==4.1.1`.

```sh
uv run --with dbos==3.7.0 --with jsonpickle==4.1.1 python -I gen/scripts/gen_py.py gen/out
```

`gen/scripts/gen_py.py`:

```python
# Usage: uv run --with dbos==3.7.0 --with jsonpickle==4.1.1 python -I gen_py.py <out dir>
import json, sys, datetime, decimal
from importlib.metadata import version
from dbos._serialization import (DBOSDefaultSerializer, DBOSPortableJSON, serialize_args, serialize_exception, serialize_value, WorkflowSerializationFormat)

out = sys.argv[1]
v = version("dbos")
fx = []
def add(name, gen, text, ser):
    fx.append({"name": name, "generator": f"dbos=={v} {gen}", "serialization": ser, "text": text})

class Order:  # a user class; pickled by reference, never unpickled by Pulse
    def __init__(self): self.id = "o-1"; self.total = decimal.Decimal("19.99")

t, s = serialize_value({"a": 1, "when": datetime.datetime(2026, 1, 2, 3, 4, 5)}, None, DBOSDefaultSerializer); add("py_pickle_dict", "serialize_value(default)", t, s)
t, s = serialize_value(None, None, DBOSDefaultSerializer); add("py_pickle_none", "serialize_value(None)", t, s)
t, s = serialize_value(7, None, DBOSDefaultSerializer); add("py_pickle_int", "serialize_value(7)", t, s)
t, s = serialize_value(Order(), None, DBOSDefaultSerializer); add("py_pickle_object", "serialize_value(user class)", t, s)
t, s = serialize_args((1, "x"), {"k": True}, None, DBOSDefaultSerializer); add("py_pickle_args", "serialize_args(default)", t, s)
t, s = serialize_exception(ValueError("py boom"), None, DBOSDefaultSerializer); add("py_pickle_error", "serialize_exception(default)", t, s)
t, s = serialize_value({"a": 1, "when": datetime.datetime(2026, 1, 2, 3, 4, 5), "price": decimal.Decimal("19.99"), "tags": {"x"}, "ñ": "ελληνικά"}, WorkflowSerializationFormat.PORTABLE, DBOSDefaultSerializer); add("py_portable_value", "serialize_value(portable)", t, s)
t, s = serialize_args((1, "x"), {"k": True}, WorkflowSerializationFormat.PORTABLE, DBOSDefaultSerializer); add("py_portable_args", "serialize_args(portable)", t, s)
class CodedError(Exception):
    def __init__(self, msg): super().__init__(msg); self.code = 409; self.data = {"conflict": "order"}
t, s = serialize_exception(CodedError("already exists"), "portable_json", DBOSDefaultSerializer); add("py_portable_error", "serialize_exception(portable)", t, s)
# Pre-2.0 dbos-transact-py stored jsonpickle.encode(data, unpicklable=True) (git show 5f87a46^:dbos/_serialization.py)
import jsonpickle
jv = version("jsonpickle")
fx.append({"name": "py_jsonpickle_args", "generator": f"jsonpickle=={jv} encode(unpicklable=True), as dbos<2.0", "serialization": None, "text": jsonpickle.encode({"args": (1, "x"), "kwargs": {"when": datetime.date(2026, 1, 2)}}, unpicklable=True)})
fx.append({"name": "py_jsonpickle_error", "generator": f"jsonpickle=={jv} encode(unpicklable=True), as dbos<2.0", "serialization": None, "text": jsonpickle.encode(ValueError("old boom"), unpicklable=True)})
json.dump(fx, open(f"{out}/py.json", "w"), indent=2, ensure_ascii=False)
open(f"{out}/py.json", "a").write("\n")
print(len(fx), "Python fixtures")
```

## Python pickles for the read-only scan (`py_pickle.json`)

Pickles written by `serialize_exception` / `serialize_args` / `serialize_value` of `dbos==3.7.0` and
`dbos==2.31.1` (Python 3.11, default pickle protocol 4), plus raw `pickle.dumps` at protocols 0, 2
and 5 and a hostile `__reduce__` → `os.system` payload (pickled as `posix.system`). Creating these
pickles runs nothing; Pulse only walks their opcodes (`src/decode/pickle-scan.ts`) and never unpickles.
Names are prefixed `dbos3_7_0_` / `dbos2_31_1_`; each run replaces its own prefix in the file.

```sh
uv run --with dbos==3.7.0 python -I gen/scripts/gen_pickle.py gen/out/py_pickle.json
uv run --with dbos==2.31.1 python -I gen/scripts/gen_pickle.py gen/out/py_pickle.json
```

`gen/scripts/gen_pickle.py`:

```python
# Usage: uv run --with dbos==<ver> python -I gen_pickle.py <out file>
# Pickles written by the real DBOS Python serializer (dbos/_serialization.py), plus raw
# pickle.dumps at explicit protocols, for the read-only pickle scan tests. Nothing here is ever
# unpickled by Pulse.
import base64, json, os, pickle, sys, types
from importlib.metadata import version
from dbos._serialization import DBOSDefaultSerializer, serialize_args, serialize_exception, serialize_value

v = version("dbos")
tag = "dbos" + v.replace(".", "_")
gen = f"dbos=={v} python {sys.version.split()[0]}"

# An application module, so pickles reference "shop.payments.PaymentError" as a real app would.
shop = types.ModuleType("shop")
mod = types.ModuleType("shop.payments")
shop.payments = mod
sys.modules["shop"] = shop
sys.modules["shop.payments"] = mod
class PaymentError(Exception):
    def __init__(self, message, order_id):
        super().__init__(message)
        self.order_id = order_id
        self.retryable = False
PaymentError.__module__ = "shop.payments"
mod.PaymentError = PaymentError

class Evil:  # __reduce__ pointing at os.system: the classic hostile pickle
    def __reduce__(self):
        return (os.system, ("touch /tmp/pulse-pwned",))

fx = []
def add(name, generator, text, ser="py_pickle"):
    fx.append({"name": f"{tag}_{name}", "generator": generator, "serialization": ser, "text": text})
def raw(obj, proto):
    return base64.b64encode(pickle.dumps(obj, protocol=proto)).decode()

err = PaymentError("Card declined for o-1a231554: insufficient funds", "o-1a231554")
t, s = serialize_exception(err, None, DBOSDefaultSerializer); add("error_app", f"{gen} serialize_exception", t, s)
t, s = serialize_exception(ValueError("Ungültige Eingabe: quantity must be > 0"), None, DBOSDefaultSerializer); add("error_builtin", f"{gen} serialize_exception", t, s)
t, s = serialize_args(({"order": {"id": "o-1", "items": [{"sku": "A-1", "qty": 2}, {"sku": "B-7", "qty": 1}], "note": "Παράδοση μετά τις 5 μ.μ. 😀"}},), {"dry_run": True}, None, DBOSDefaultSerializer); add("args_nested", f"{gen} serialize_args", t, s)
t, s = serialize_value("Here is the summary you asked for.\n\nThe order shipped on time.", None, DBOSDefaultSerializer); add("output_text", f"{gen} serialize_value", t, s)
if v.startswith("3."):
    for p in (0, 2, 5):
        add(f"error_app_protocol{p}", f"python {sys.version.split()[0]} base64(pickle.dumps(err, protocol={p}))", raw(err, p))
    add("hostile_os_system", f"python {sys.version.split()[0]} base64(pickle.dumps(Evil(), protocol=4)), a REDUCE of os.system", raw(Evil(), 4))
    add("hostile_os_system_protocol0", f"python {sys.version.split()[0]} base64(pickle.dumps(Evil(), protocol=0))", raw(Evil(), 0))

path = sys.argv[1]
existing = json.load(open(path)) if os.path.exists(path) else []
existing = [f for f in existing if not f["name"].startswith(tag + "_")] + fx
json.dump(existing, open(path, "w"), indent=2, ensure_ascii=False)
open(path, "a").write("\n")
print(len(fx), "fixtures for", tag)
```

## Go (`go.json`)

Building dbos-transact-golang needs Go 1.26 and its Postgres dependencies, so the formats are reproduced
with the standard library, following `dbos/serialization.go` line by line (cited in the program header):
`DBOS_JSON` = base64(`json.Marshal`), nil = `"__DBOS_NIL"`, `DBOS_GOB` = base64(gob of `&any`), errors of
non-portable workflows = base64(gob(err)) with `*Error` registered as `"*dbos.DBOSError"` or, when the
type cannot be gob-encoded (`fmt.Errorf`), the plain `err.Error()` string, portable errors =
`json.Marshal(PortableWorkflowError)`. `Error` mirrors `dbos/internal/models/errors.go`.

Note: `go_dbos_err_wf` / `go_plain_err_wf` are workflow names in `dbos/serialization_test.go`
(`TestGoToGoErrorTypePreservation`), not serialization names.

```sh
mkdir gen/go && cd gen/go && printf 'module gen\ngo 1.24\n' > go.mod   # then save main.go below
go run . ../out
```

`gen/go/main.go`:

```go
// Reproduces dbos-transact-golang's stored formats using only the stdlib, line for line:
//   - DBOS_JSON value: base64.StdEncoding(json.Marshal(v))       dbos/serialization.go:73-94
//   - nil marker "__DBOS_NIL"                                      dbos/serialization.go:20,74-81
//   - portable_json: json.Marshal(v) as text                       dbos/serialization.go:88-90
//   - error, non-portable: base64(gob(&any(err))) for gob-able      dbos/serialization.go:510-522
//     types (*Error registered as "*dbos.DBOSError"), else err.Error()
//   - error, portable: json.Marshal(PortableWorkflowError)         dbos/serialization.go:524-541
// Error mirrors dbos/internal/models/errors.go:102-123 (exported fields).
package main

import (
	"bytes"
	"encoding/base64"
	"encoding/gob"
	"encoding/json"
	"fmt"
	"os"
	"time"
)

type ErrorCode int

type Error struct {
	Message         string
	Code            ErrorCode
	WorkflowID      string
	DestinationID   string
	StepName        string
	QueueName       string
	DeduplicationID string
	StepID          int
	ExpectedName    string
	RecordedName    string
	MaxRetries      int
	CauseKind       string
}

func (e *Error) Error() string { return e.Message }

type PortableWorkflowError struct {
	Name    string `json:"name"`
	Message string `json:"message"`
	Code    any    `json:"code,omitempty"`
	Data    any    `json:"data,omitempty"`
}

type Order struct {
	ID       string            `json:"id"`
	Total    float64           `json:"total"`
	Items    []string          `json:"items"`
	Placed   time.Time         `json:"placed"`
	Meta     map[string]string `json:"meta"`
	internal int
}

type fixture struct {
	Name          string  `json:"name"`
	Generator     string  `json:"generator"`
	Serialization *string `json:"serialization"`
	Text          string  `json:"text"`
}

func s(v string) *string { return &v }

func dbosJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return base64.StdEncoding.EncodeToString(b)
}

func gobError(err error) string {
	var data any = err
	var buf bytes.Buffer
	if e := gob.NewEncoder(&buf).Encode(&data); e != nil {
		return err.Error()
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func gobAny(v any) string {
	var buf bytes.Buffer
	if e := gob.NewEncoder(&buf).Encode(&v); e != nil {
		panic(e)
	}
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func main() {
	gob.Register(map[string]int{})
	gob.RegisterName("*dbos.DBOSError", &Error{})
	placed := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	order := Order{ID: "o-1", Total: 19.99, Items: []string{"a", "b"}, Placed: placed, Meta: map[string]string{"k": "v"}}
	gen := "stdlib reproduction of dbos-transact-golang dbos/serialization.go"
	fx := []fixture{
		{"go_json_struct", gen + " jsonSerializer.Encode", s("DBOS_JSON"), dbosJSON(order)},
		{"go_json_string", gen + " jsonSerializer.Encode", s("DBOS_JSON"), dbosJSON("hello from go")},
		{"go_json_nil", gen + " jsonSerializer.Encode(nil)", s("DBOS_JSON"), "__DBOS_NIL"},
		{"go_portable_value", gen + " portable Encode", s("portable_json"), func() string { b, _ := json.Marshal(order); return string(b) }()},
		{"go_error_dbos_gob", gen + " serializeWorkflowError(*Error, DBOS_JSON)", s("DBOS_JSON"), gobError(&Error{Code: 2, Message: "boom", WorkflowID: "inner"})},
		{"go_error_plain", gen + " serializeWorkflowError(fmt.Errorf, DBOS_JSON)", s("DBOS_JSON"), gobError(fmt.Errorf("plain boom"))},
		{"go_gob_value", gen + " gobSerializer.Encode (dbos/serialization.go:139-152)", s("DBOS_GOB"), gobAny(map[string]int{"a": 1})},
		{"go_error_portable", gen + " serializeWorkflowError(portable_json)", s("portable_json"), func() string {
			b, _ := json.Marshal(PortableWorkflowError{Name: "Portable Error", Message: "portable boom"})
			return string(b)
		}()},
	}
	out, _ := json.MarshalIndent(fx, "", "  ")
	os.WriteFile(os.Args[1]+"/go.json", append(out, '\n'), 0o644)
	fmt.Println(len(fx), "Go fixtures")
}
```

## Java (`java.json`)

The real serializers from dbos-transact-java (`transact/src/main/java/dev/dbos/transact/json/*.java`,
copied unmodified) compiled with Jackson 3.1.4 (the repository pins 3.2.3; the type-info output is the
same), jackson-annotations 2.21, slf4j-api 2.x and jspecify 1.0, plus the `GenFixtures` class below in
the same package. `java_jackson` uses default typing (`@class` on objects, `["type", value]` wrapper
arrays for collections, arrays, `Long`, `Instant`...); errors are a `WireThrowable` record whose
`base64bytes` is Java serialization (never read by Pulse).

```sh
mkdir -p gen/java/src/dev/dbos/transact/json gen/java/classes
cp dbos-transact-java/transact/src/main/java/dev/dbos/transact/json/*.java gen/java/src/dev/dbos/transact/json/
# save GenFixtures.java below next to them; CP = the jars listed above
javac -d gen/java/classes -cp "$CP" $(find gen/java/src -name '*.java')
java -cp "gen/java/classes:$CP" dev.dbos.transact.json.GenFixtures gen/out
```

`GenFixtures.java`:

```java
// Runs the real DBOS Java serializers (dev.dbos.transact.json, copied unmodified) to produce fixtures.
package dev.dbos.transact.json;

import java.nio.file.*;
import java.time.Instant;
import java.util.*;

public class GenFixtures {
  public record Address(String city, String zip) {}
  public static class Person {
    public String name; public int age; public Address address; public Instant joined; public List<String> tags; public Map<String, Object> extra; public Long big;
  }
  static class OrderFailed extends RuntimeException {
    OrderFailed(String m, Throwable cause) { super(m, cause); }
  }

  public static void main(String[] args) throws Exception {
    var j = DBOSJavaSerializer.INSTANCE;
    var p = new DBOSPortableSerializer();
    var fx = new ArrayList<String[]>();
    var person = new Person();
    person.name = "Alice"; person.age = 30; person.address = new Address("Seattle", "98101");
    person.joined = Instant.parse("2026-01-02T03:04:05Z"); person.tags = new ArrayList<>(List.of("a", "b"));
    person.extra = new HashMap<>(Map.of("k", 1)); person.big = 1234567890123L;
    fx.add(new String[] {"java_pojo", "java_jackson", j.serialize(person)});
    fx.add(new String[] {"java_args", "java_jackson", j.serialize(new Object[] {"hello", 42, 7L, List.of(1, 2)})});
    fx.add(new String[] {"java_string", "java_jackson", j.serialize("plain string")});
    fx.add(new String[] {"java_long", "java_jackson", j.serialize(1234567890123L)});
    fx.add(new String[] {"java_null", "java_jackson", j.serialize(null)});
    var ex = new OrderFailed("order o-1 failed", new IllegalStateException("inventory empty"));
    ex.setStackTrace(new StackTraceElement[] {new StackTraceElement("com.example.Orders", "place", "Orders.java", 42)});
    fx.add(new String[] {"java_error", "java_jackson", j.serializeThrowable(ex)});
    fx.add(new String[] {"java_portable_value", "portable_json", p.serialize(person)});
    fx.add(new String[] {"java_portable_error", "portable_json", p.serializeThrowable(new PortableWorkflowException("bad input", "ValidationError", 400, Map.of("field", "email")))});
    var sb = new StringBuilder("[\n");
    for (int i = 0; i < fx.size(); i++) {
      var f = fx.get(i);
      sb.append("  {\n    \"name\": ").append(q(f[0])).append(",\n    \"generator\": ").append(q("dbos-transact-java (json package) " + f[1] + " serializer, Jackson 3.1.4"))
        .append(",\n    \"serialization\": ").append(q(f[1])).append(",\n    \"text\": ").append(f[2] == null ? "null" : q(f[2])).append("\n  }").append(i < fx.size() - 1 ? ",\n" : "\n");
    }
    sb.append("]\n");
    Files.writeString(Path.of(args[0], "java.json"), sb.toString());
    System.out.println(fx.size() + " Java fixtures");
  }
  static String q(String s) {
    var sb = new StringBuilder("\"");
    for (char c : s.toCharArray()) {
      if (c == '"' || c == '\\') sb.append('\\').append(c);
      else if (c == '\n') sb.append("\\n");
      else if (c < 0x20) sb.append(String.format("\\u%04x", (int) c));
      else sb.append(c);
    }
    return sb.append('"').toString();
  }
}
```

Finally copy `gen/out/*.json` into `src/decode/fixtures/` and check that no local paths leaked
(`grep -l "$USER" src/decode/fixtures/*.json` prints nothing).
