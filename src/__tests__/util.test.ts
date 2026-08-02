import { describe, it, expect } from "vitest";
// The ORACLE for the randomized parity block at the foot of this file: real Node, not the
// polyfill. Vitest runs under Node and nothing aliases `node:util`, which that block asserts.
import nodeUtil from "node:util";

import { Buffer } from "../polyfills/buffer";
import type { InspectOptions } from "../polyfills/util";
import * as namedExports from "../polyfills/util";
import utilDefault from "../polyfills/util";
import {
  aborted,
  diff,
  format,
  formatWithOptions,
  getCallSites,
  getSystemErrorMap,
  getSystemErrorMessage,
  getSystemErrorName,
  inspect,
  isBuffer,
  isDeepStrictEqual,
  MIMEParams,
  MIMEType,
  parseEnv,
  setTraceSigInt,
  toUSVString,
  transferableAbortController,
  transferableAbortSignal,
  types,
} from "../polyfills/util";
// The Linux errno tables the pod actually ships — the only correct cross-check for
// util.ts's table (the HOST is macOS and disagrees on several values).
import * as constantsModule from "../polyfills/constants";
import { constants as osConstants } from "../polyfills/os";

describe("util.format", () => {
  // Regression guard for the formatImpl extraction: `format` must behave exactly
  // as it did before options were threaded through.
  it("handles every specifier it supports", () => {
    // NOTE: `%d` here is parseInt where Node uses Number() — a pre-existing,
    // deliberate deviation of this polyfill. Asserted as the polyfill behaves.
    expect(format("%s %d %i %f %j %%", "hi", "42", "7", "3.5", { a: 1 })).toBe(
      'hi 42 7 3.5 {"a":1} %',
    );
    expect(format("%d", "3.9")).toBe("3"); // deviates from Node's 3.9
    expect(format("%o %O", { x: 1 }, { y: 2 })).toBe("{ x: 1 } { y: 2 }");
  });

  it("leaves specifiers untouched once the values run out", () => {
    expect(format("%s %s", "only")).toBe("only %s");
  });

  it("appends arguments the specifiers did not consume", () => {
    expect(format("a %s", "b", "extra", { k: 1 })).toBe("a b extra { k: 1 }");
  });

  it("inspects everything when the first argument is not a string", () => {
    expect(format({ a: 1 }, "b")).toBe("{ a: 1 } b");
  });

  it("renders a circular structure passed to %j as [Circular]", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(format("%j", circular)).toBe("[Circular]");
  });
});

describe("util.formatWithOptions", () => {
  const nested = () => ({ a: { b: { c: { d: 1 } } } });

  it("is exported as a function", () => {
    // The symbol whose absence broke `debug`, and therefore every `vite build`.
    expect(typeof formatWithOptions).toBe("function");
  });

  it("formats identically to Node for the documented pin", () => {
    expect(formatWithOptions({ colors: false }, "%s %d %o", "a", 1, { x: 1 })).toBe(
      "a 1 { x: 1 }",
    );
  });

  it("threads depth through to %o and %O", () => {
    // If formatImpl accepted options and ignored them, both of these would be
    // the depth-2 default and this test would be the only thing to notice.
    expect(formatWithOptions({ depth: 0 }, "%o", nested())).toBe("{ a: [Object] }");
    expect(formatWithOptions({ depth: 5 }, "%o", nested())).toBe(
      "{ a: { b: { c: { d: 1 } } } }",
    );
    expect(formatWithOptions({ depth: 0 }, "%O", nested())).toBe("{ a: [Object] }");
  });

  it("threads depth through to trailing arguments and the non-string first arg", () => {
    expect(formatWithOptions({ depth: 0 }, "x", nested())).toBe("x { a: [Object] }");
    expect(formatWithOptions({ depth: 5 }, "x", nested())).toBe(
      "x { a: { b: { c: { d: 1 } } } }",
    );
    expect(formatWithOptions({ depth: 0 }, nested())).toBe("{ a: [Object] }");
  });

  it("degrades to {} instead of throwing on a bad options bag", () => {
    /*
     * Deliberate deviation from Node (ERR_INVALID_ARG_TYPE): throwing inside a logger is the exact
     * failure this export exists to fix.
     *
     * ⚠️ The payload is DEEPLY NESTED on purpose. An earlier version used `{x:1}`, which renders
     * identically at every depth — so a fallback of `{depth:99}` (or any other wrong bag) passed,
     * and the test proved only "does not throw" rather than "degrades to `{}`". Found by mutation.
     */
    const deep = () => ({ a: { b: { c: { d: 1 } } } });
    const bad = [null, undefined, "nope", 7] as unknown as InspectOptions[];

    for (const opts of bad) {
      expect(formatWithOptions(opts, "%o", deep())).toBe("{ a: { b: { c: [Object] } } }");
    }
  });

  it("has `format` delegate with an EMPTY options bag, not a populated one", () => {
    /*
     * The other half of the same gap: nothing pinned WHICH bag `format` passes. Every `%o` fixture
     * elsewhere is one level deep, so `formatImpl({depth:0}, …)` — a plausible slip — passed the whole
     * suite. A depth-4 value distinguishes the empty bag from any non-default one.
     */
    expect(format("%o", { a: { b: { c: { d: 1 } } } })).toBe(inspect({ a: { b: { c: { d: 1 } } } }));
    expect(format("%o", { a: { b: { c: { d: 1 } } } })).toBe("{ a: { b: { c: [Object] } } }");
  });
});

describe("util.inspect depth", () => {
  const nested = () => ({ a: { b: { c: { d: 1 } } } });

  it("truncates at depth 2 by default", () => {
    expect(inspect(nested())).toBe("{ a: { b: { c: [Object] } } }");
  });

  it("treats depth: null as unlimited", () => {
    expect(inspect(nested(), { depth: null })).toBe(
      "{ a: { b: { c: { d: 1 } } } }",
    );
  });
});

describe("util.isBuffer", () => {
  it("returns true only for Buffer instances", () => {
    expect(isBuffer(Buffer.from("x"))).toBe(true);
    expect(isBuffer(new Uint8Array(1))).toBe(false);
  });
});

describe("util.isDeepStrictEqual", () => {
  it("treats NaN as equal", () => {
    expect(isDeepStrictEqual(NaN, NaN)).toBe(true);
  });

  it("treats +0 and -0 as unequal", () => {
    expect(isDeepStrictEqual(0, -0)).toBe(false);
  });

  it("compares Dates by time", () => {
    const t = Date.UTC(2020, 0, 1);
    expect(isDeepStrictEqual(new Date(t), new Date(t))).toBe(true);
    expect(isDeepStrictEqual(new Date(t), new Date(t + 1))).toBe(false);
  });

  it("compares Maps and Sets by contents", () => {
    expect(
      isDeepStrictEqual(new Map([["a", 1]]), new Map([["a", 1]])),
    ).toBe(true);
    expect(
      isDeepStrictEqual(new Map([["a", 1]]), new Map([["a", 2]])),
    ).toBe(false);
    expect(isDeepStrictEqual(new Set([1, 2]), new Set([2, 1]))).toBe(true);
    expect(isDeepStrictEqual(new Set([1]), new Set([1, 2]))).toBe(false);
  });

  it("handles cyclic structures", () => {
    const a: Record<string, unknown> = {};
    a.self = a;
    const b: Record<string, unknown> = {};
    b.self = b;
    expect(isDeepStrictEqual(a, b)).toBe(true);
  });
});

describe("util export surfaces", () => {
  // `require('node:util')` (CJS) receives the DEFAULT object; ESM importers get the
  // named exports. A symbol present on only one surface is the reported bug — it
  // looks fixed in the diff and is still broken for half the consumers.
  //
  // Derived, never hand-listed: a hand-written list of symbol names reproduces the
  // exact fragility being guarded against (add a symbol to the source and to neither
  // the default object nor the list, and the test still passes).
  const namedKeys = Object.keys(namedExports)
    .filter((k) => k !== "default")
    .sort();
  const defaultKeys = Object.keys(utilDefault).sort();

  it("derives a non-trivial set of named exports at runtime", () => {
    // Guards the derivation itself: if the namespace ever came back empty (bad
    // import, transform change), every assertion below would vacuously pass.
    expect(namedKeys.length).toBeGreaterThan(20);
    expect(namedKeys).toContain("formatWithOptions");
    // `interface InspectOptions` is a TYPE — erased at compile time, so it must not
    // appear at runtime. Confirmed rather than assumed: if it ever did, it would be
    // demanded on the default object below and could never be satisfied.
    expect(namedKeys).not.toContain("InspectOptions");
  });

  it("exposes every named export on the default (CJS) object", () => {
    const missing = namedKeys.filter(
      (k) => !Object.prototype.hasOwnProperty.call(utilDefault, k),
    );
    expect(
      missing,
      `named export(s) missing from the default export object (broken for CJS \`require('node:util')\`): ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("exposes every default-object key as a named export", () => {
    // The same defect mirrored: a symbol reachable only via CJS is invisible to
    // every ESM importer.
    const missing = defaultKeys.filter(
      (k) => !Object.prototype.hasOwnProperty.call(namedExports, k),
    );
    expect(
      missing,
      `default export key(s) with no matching named export (invisible to ESM importers): ${missing.join(", ")}`,
    ).toEqual([]);
  });

  it("binds each shared symbol to the same value on both surfaces", () => {
    // Presence is not enough — a default entry pointing at a stale/other value is a
    // silent divergence. Not every export is a function: `types` is an object,
    // `TextEncoder`/`TextDecoder` are constructors off globalThis, and `debug`
    // aliases `debuglog`. Identity comparison handles all of them uniformly.
    const divergent = namedKeys.filter(
      (k) =>
        (utilDefault as Record<string, unknown>)[k] !==
        (namedExports as Record<string, unknown>)[k],
    );
    expect(
      divergent,
      `symbol(s) bound to different values on the two surfaces: ${divergent.join(", ")}`,
    ).toEqual([]);
  });

  it("carries the non-function exports correctly", () => {
    expect(typeof utilDefault.types).toBe("object");
    expect(utilDefault.types.isMap(new Map())).toBe(true);
    expect(utilDefault.TextEncoder).toBe(globalThis.TextEncoder);
    expect(utilDefault.TextDecoder).toBe(globalThis.TextDecoder);
    expect(utilDefault.debug).toBe(utilDefault.debuglog);
  });

  it("serves formatWithOptions off the CJS surface — the reported bug", () => {
    // `debug` calls `util.formatWithOptions(exports.inspectOpts, ...args)` off the
    // object `require('node:util')` returns. This is that exact call shape.
    expect(typeof utilDefault.formatWithOptions).toBe("function");
    expect(
      utilDefault.formatWithOptions({ colors: false }, "%s %d %o", "a", 1, {
        x: 1,
      }),
    ).toBe("a 1 { x: 1 }");
    expect(
      utilDefault.formatWithOptions({ colors: false }, "%s %d %o", "a", 1, {
        x: 1,
      }),
    ).toBe(formatWithOptions({ colors: false }, "%s %d %o", "a", 1, { x: 1 }));
  });
});

describe("util.types", () => {
  it("exposes Node-shaped type helpers", () => {
    expect(types.isMap(new Map())).toBe(true);
    expect(types.isSet(new Set())).toBe(true);
    expect(types.isTypedArray(new Uint8Array(1))).toBe(true);
    expect(types.isUint8Array(new Uint8Array(1))).toBe(true);
    expect(types.isArrayBuffer(new ArrayBuffer(1))).toBe(true);
    expect(types.isDataView(new DataView(new ArrayBuffer(1)))).toBe(true);
    expect(types.isPromise(Promise.resolve(1))).toBe(true);
    expect(types.isDate(new Date())).toBe(true);
    expect(types.isRegExp(/x/)).toBe(true);
    expect(types.isNativeError(new Error("x"))).toBe(true);
    expect(types.isAsyncFunction(async () => {})).toBe(true);
    expect(types.isBoxedPrimitive(Object(true))).toBe(true);
  });
});

describe("util.toUSVString", () => {
  it("replaces a lone high surrogate with U+FFFD", () => {
    expect(toUSVString("ab\uD800c")).toBe("ab�c");
  });

  it("replaces a lone low surrogate with U+FFFD", () => {
    expect(toUSVString("a\uDC00b")).toBe("a�b");
  });

  it("leaves a well-formed surrogate pair intact", () => {
    expect(toUSVString("a😀b")).toBe("a😀b");
    expect(toUSVString("plain")).toBe("plain");
  });

  it("stringifies non-string input", () => {
    expect(toUSVString(42)).toBe("42");
  });
});

describe("util.MIMEParams", () => {
  /*
   * ⚠️ This test used to assert the OPPOSITE — that the container lowercases — and pinned it as
   * though Node-verified. It is not: Node's MIMEParams is case-SENSITIVE, and folding here had three
   * silent consequences, all confirmed against Node v24. Lowercasing belongs in the MIMEType parser
   * (where the wire format defines it), never in the container.
   */
  it("is case-SENSITIVE on set, get, has and delete", () => {
    const p = new MIMEParams();
    p.set("Charset", "UTF-8");

    // Was: invented a hit for a name that was never set.
    expect(p.get("charset")).toBe(null);
    expect(p.get("CHARSET")).toBe(null);
    expect(p.get("Charset")).toBe("UTF-8");

    expect(p.has("ChArSeT")).toBe(false);
    expect(p.has("Charset")).toBe(true);

    // Was: renamed the caller's parameter to `charset`.
    expect([...p.keys()]).toEqual(["Charset"]);

    // Was: silently deleted a parameter Node keeps.
    p.delete("CHARSET");
    expect(p.has("Charset")).toBe(true);

    p.delete("Charset");
    expect(p.has("Charset")).toBe(false);
  });

  it("still lowercases parameter names when PARSING a MIME string", () => {
    // The fold is the parser's job, and removing it from the container must not remove it here.
    expect([...new MIMEType("text/plain; Foo=Bar").params.keys()]).toEqual(["foo"]);
  });

  /*
   * 🔴 `set()` validates the VALUE, not just the name. Checking only the name quoted a CR/LF straight
   * into the output, and the result re-parses — in Node AND here — back to a bare essence with the
   * parameter GONE. Setting `boundary`/`filename` from a variable is the ordinary use of this API,
   * and a CR/LF in that variable is the classic header-injection shape, so this is not exotic input.
   *
   * The kept cases are asserted alongside because the rule is a code-point RANGE: NBSP, `é` and tab
   * are all legal, and a fix written as "reject anything whitespace-ish" would break them.
   */
  it("rejects a parameter VALUE containing a code point Node rejects", () => {
    for (const bad of ["b\nc", "b\rc", "b\vc", "b\fc", "b\0c", "b\x7fc", "b\u{FEFF}c", "b\u{1F600}c"]) {
      expect(() => new MIMEParams().set("x", bad)).toThrow(TypeError);
    }

    // The injection shape, spelled out: it must not be possible to build this string at all.
    expect(() => new MIMEType("multipart/form-data").params.set("boundary", "----X\r\nInjected: 1")).toThrow(
      TypeError,
    );

    // Inside the range — must still be accepted.
    for (const ok of ["b\tc", "b\u{A0}c", "b\u{E9}c", "b\u{FF}c", "plain", ""]) {
      expect(() => new MIMEParams().set("x", ok)).not.toThrow();
    }
  });

  it("returns null — not undefined — for a missing key", () => {
    const p = new MIMEParams();
    expect(p.get("nope")).toBe(null);
  });

  it("keeps the case of the VALUE", () => {
    const p = new MIMEParams();
    p.set("foo", "BaR");
    expect(p.get("foo")).toBe("BaR");
  });

  it("throws TypeError on an invalid parameter name", () => {
    const p = new MIMEParams();
    expect(() => p.set("bad name", "x")).toThrow(TypeError);
    expect(() => p.set("a/b", "x")).toThrow(TypeError);
  });

  it("iterates entries, keys and values, and is itself iterable", () => {
    const p = new MIMEParams();
    p.set("a", "1");
    p.set("b", "2");
    expect([...p.entries()]).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);
    expect([...p.keys()]).toEqual(["a", "b"]);
    expect([...p.values()]).toEqual(["1", "2"]);
    expect([...p]).toEqual([
      ["a", "1"],
      ["b", "2"],
    ]);
  });

  it("quotes a value that is not a bare token so the result re-parses", () => {
    const p = new MIMEParams();
    p.set("a", "has space");
    expect(p.toString()).toBe('a="has space"');
  });
});

describe("util.MIMEType", () => {
  // Pinned against real Node v24 output.
  it("normalises type/subtype and parameter NAMES to lowercase, keeping VALUE case", () => {
    const m = new MIMEType("text/html; charset=UTF-8; Foo=Bar");
    expect(m.toString()).toBe("text/html;charset=UTF-8;foo=Bar");
    expect(m.essence).toBe("text/html");
    expect(m.params.get("charset")).toBe("UTF-8");
    expect(m.params.get("foo")).toBe("Bar");
  });

  it("lowercases a bare type/subtype", () => {
    const m = new MIMEType("TEXT/HTML");
    expect(m.toString()).toBe("text/html");
    expect(m.type).toBe("text");
    expect(m.subtype).toBe("html");
  });

  it("throws TypeError on input with no slash", () => {
    expect(() => new MIMEType("nope")).toThrow(TypeError);
    expect(() => new MIMEType("text/")).toThrow(TypeError);
    expect(() => new MIMEType("/html")).toThrow(TypeError);
  });

  it("validates and lowercases the type and subtype setters", () => {
    const m = new MIMEType("text/html");
    m.type = "APPLICATION";
    m.subtype = "JSON";
    expect(m.essence).toBe("application/json");
    expect(() => {
      m.type = "bad type";
    }).toThrow(TypeError);
    expect(() => {
      m.subtype = "bad/type";
    }).toThrow(TypeError);
  });

  it("unwraps a quoted parameter value", () => {
    const m = new MIMEType('text/plain; boundary="a b"');
    expect(m.params.get("boundary")).toBe("a b");
  });

  it("keeps the FIRST of duplicate parameters", () => {
    // 🔴 Was last-wins — the exact OPPOSITE answer, with no error: this returned
    // `text/plain;a=c`. WHATWG/Node keep the first occurrence.
    expect(new MIMEType("text/plain; a=b; a=c").toString()).toBe("text/plain;a=b");
    expect(new MIMEType("text/plain; a=b; a=c").params.get("a")).toBe("b");
  });

  it("drops a bare empty value but KEEPS an explicitly quoted empty one", () => {
    // These two must differ, and that distinction IS the fix — asserting only one of them
    // is satisfied by an implementation that gets the other backwards.
    // Previously `a=""` was discarded along with `a=`, yielding `text/plain` for both.
    expect(new MIMEType("text/plain; a=").toString()).toBe("text/plain");
    expect(new MIMEType('text/plain; a=""').toString()).toBe('text/plain;a=""');
  });

  it("keeps a `;` inside a QUOTED parameter value", () => {
    /*
     * 🔴 The parser used to `rest.split(";")` BEFORE honouring quotes, so a quoted value containing
     * a semicolon was truncated at it: `a="b;c"` came back as `text/plain;a=b` with
     * `params.get('a') === 'b'`. No throw — a plausible wrong answer.
     */
    const m = new MIMEType('text/plain; a="b;c"');
    expect(m.toString()).toBe('text/plain;a="b;c"');
    expect(m.params.get("a")).toBe("b;c");
  });

  it("keeps a semicolon-bearing multipart boundary whole", () => {
    // The real-world shape of the split-first bug: multipart boundaries and Content-Disposition
    // filenames routinely carry `;`. This used to yield the boundary `a`, so every part parsed
    // against it would have been mis-framed.
    const m = new MIMEType('multipart/form-data; boundary="a;b;c"');
    expect(m.toString()).toBe('multipart/form-data;boundary="a;b;c"');
    expect(m.params.get("boundary")).toBe("a;b;c");
  });

  it("DROPS a parameter whose name has whitespace before the `=`, but keeps a leading-space one", () => {
    /*
     * Whitespace BEFORE the `=` is part of the name, and `"a  "` is not a valid MIME token, so Node
     * discards the parameter entirely. Trimming the name here — the natural thing to write — would
     * silently resurrect it as `text/plain;a=b`, inventing a parameter the input does not have.
     *
     * The contrasting case is the point of the pair: whitespace AFTER the `;` and before the name is
     * merely separator and IS skipped, so `a=b` survives there. Assert only one and an implementation
     * that trims (or one that never skips) still passes.
     */
    expect(new MIMEType("  text/plain  ;  a  =  b  ").toString()).toBe("text/plain");
    expect(new MIMEType("text/plain; a=b").toString()).toBe("text/plain;a=b");
  });

  it("keeps LEADING whitespace in an unquoted parameter value and trims TRAILING", () => {
    /*
     * ⚠️ Asymmetric, and verified against real Node v24. `a= v` keeps the space (and `toString()`
     * then has to QUOTE the value, since a leading space makes it a non-token), while `a=v\t`
     * drops the tab.
     *
     * Getting only the trailing half wrong is invisible in isolation: the value merely gains a
     * tab, `toString()` quotes it, and `x=v` silently becomes `x="v\t"` — output that still
     * re-parses, so nothing downstream complains. Both halves are asserted for that reason.
     */
    expect(new MIMEType("a/b;x=v\t;y=z").toString()).toBe("a/b;x=v;y=z");
    expect(new MIMEType("a/b;x= v").toString()).toBe('a/b;x=" v"');
  });

  it("allows TRAILING whitespace on the subtype but REJECTS leading whitespace", () => {
    /*
     * 🔴 `text/ plain` is not a MIME type and Node throws. A full `subtype.trim()` — the obvious
     * way to tolerate `text/plain ; a=b` — silently ACCEPTED it and invented `text/plain` from
     * malformed input, which is a plausible wrong answer handed to whatever routes on content type.
     *
     * Pinned against the valid case so a parser that trims nothing (and would reject
     * `text/plain  ;`) cannot pass either.
     */
    expect(new MIMEType("  text/plain  ;  a  =  b  ").toString()).toBe("text/plain");
    expect(() => new MIMEType("text/ plain")).toThrow(TypeError);
  });

  it("REJECTS a leading BOM or NBSP — `trim()` strips them and Node does not", () => {
    /*
     * 🔴 Verified against real Node v24: all three of these THROW.
     *
     * The constructor used to open with `String(input).trim()`, which strips U+FEFF (BOM),
     * U+00A0 (NBSP), `\f` and `\v` — none of which Node treats as whitespace. So a BOM-prefixed
     * content type (the ordinary Windows-editor / fetched-header case) was silently manufactured
     * into a perfectly valid `text/plain`, and code routing on content type acted on a value the
     * platform it emulates would have rejected outright. No error anywhere.
     */
    expect(() => new MIMEType(`${String.fromCharCode(0xfeff)}text/plain`)).toThrow(
      TypeError,
    );
    expect(() => new MIMEType(`${String.fromCharCode(0x00a0)}text/plain`)).toThrow(
      TypeError,
    );
    expect(() => new MIMEType("text/plain\f")).toThrow(TypeError);
    expect(() => new MIMEType("text/plain\v")).toThrow(TypeError);
    expect(() => new MIMEType("\ftext/plain")).toThrow(TypeError);

    /*
     * The CONTROL. A constructor that simply stopped skipping leading whitespace altogether would
     * satisfy every throw above and break every one of these — which are Node's real whitespace
     * set (space, tab, LF, CR) and must keep working.
     */
    expect(new MIMEType("  text/plain  ").toString()).toBe("text/plain");
    expect(new MIMEType("\ttext/plain\t").toString()).toBe("text/plain");
    expect(new MIMEType("\ntext/plain\n").toString()).toBe("text/plain");
  });

  it("keeps trailing whitespace that belongs to an unterminated quoted parameter", () => {
    /*
     * The second half of the same defect. Trimming the TAIL of the input is not merely stricter
     * than Node — it is WRONG: the trailing space here is inside an unterminated quoted value, so
     * Node reads `z="a ` as the parameter `z` = `"a "`. A `.trim()` deleted a byte out of the
     * middle of a value and produced `z="a"`, which still re-parses, so nothing downstream ever
     * complains. Verified against real Node v24.
     */
    expect(new MIMEType('text/plain;z="a ').toString()).toBe('text/plain;z="a "');
  });

  /*
   * 🔴 Found by the randomized parity block once its atoms were widened to include control
   * characters — unreachable before, so this shipped through four rounds of review.
   *
   * Node DROPS a parameter whose value contains a code point outside {tab, 0x20-0x7E, 0x80-0xFF}.
   * The polyfill used to keep it and re-quote the control character straight back out of
   * `toString()`, producing a MIME string Node would never emit and could not re-parse.
   *
   * It is a code-point RANGE, not a whitespace rule, which is why NBSP and `é` are asserted as KEPT:
   * a fix written as "strip whitespace-ish things" passes the dropped cases and corrupts these.
   */
  it("drops a parameter whose VALUE has a code point outside Node's allowed range", () => {
    for (const bad of ["\v", "\f", "\0", "\x7f", "\x1f", "\n", "\r", "\u{FEFF}", "\u{100}"]) {
      expect(new MIMEType(`a/b;x=${bad}`).toString()).toBe("a/b");
      expect(new MIMEType(`a/b;x="${bad}"`).toString()).toBe("a/b");
    }

    // Inside the range — must survive. Tab and space are legal when QUOTED.
    expect(new MIMEType('a/b;x="\t"').toString()).toBe('a/b;x="\t"');
    expect(new MIMEType('a/b;x=" "').toString()).toBe('a/b;x=" "');
    expect(new MIMEType("a/b;x=~").toString()).toBe("a/b;x=~");
    expect(new MIMEType("a/b;x=\u{A0}").toString()).toBe('a/b;x="\u{A0}"');
    expect(new MIMEType("a/b;x=\u{E9}").toString()).toBe('a/b;x="\u{E9}"');
    expect(new MIMEType("a/b;x=\u{FF}").toString()).toBe('a/b;x="\u{FF}"');
  });

  /*
   * 🔴 Node skips exactly ONE character after a closing quote and resumes parsing PARAMETERS.
   * Discarding to the next `;` — the obvious thing to write — silently LOST a whole parameter, and
   * `Content-Disposition`-shaped headers are exactly where stray text follows a quoted value.
   */
  /*
   * 🔴 A `\n` or `\r` between `;` and a parameter name is RFC 7230 obs-fold — a folded HTTP header
   * on the wire. The separator skip used to accept only space and tab, so every parameter after the
   * fold vanished with no error, and the two that vanish in practice are `charset` and `boundary`.
   *
   * `\f`/`\v` are asserted as still REJECTED: Node does not treat those as whitespace here, so a fix
   * written as "skip anything whitespace-ish" over-corrects and this pair is what catches it.
   */
  it("skips a folded newline between `;` and a parameter name, but not \\f or \\v", () => {
    expect(new MIMEType("multipart/form-data;\r\n boundary=----X").toString()).toBe(
      "multipart/form-data;boundary=----X",
    );
    expect(new MIMEType("text/html;\r\n charset=utf-8").toString()).toBe(
      "text/html;charset=utf-8",
    );
    expect(new MIMEType("text/html; charset=utf-8;\n q=0.9").toString()).toBe(
      "text/html;charset=utf-8;q=0.9",
    );

    expect(new MIMEType("a/b;\f x=1").toString()).toBe("a/b");
    expect(new MIMEType("a/b;\v x=1").toString()).toBe("a/b");
  });

  it("resumes parameter parsing one character after a closing quote", () => {
    expect(new MIMEType('a/b;x="v"ab=cd;e=f').toString()).toBe("a/b;x=v;b=cd;e=f");
    expect(new MIMEType('a/b;x=""name="f.txt"').toString()).toBe('a/b;x="";ame=f.txt');

    // The ordinary shape must be untouched: a `;` straight after the quote loses nothing.
    expect(new MIMEType('a/b;x="v";y=z').toString()).toBe("a/b;x=v;y=z");
  });

  it("has toJSON identical to toString", () => {
    const m = new MIMEType("text/html; charset=UTF-8");
    expect(m.toJSON()).toBe(m.toString());
    expect(JSON.parse(JSON.stringify({ m }))).toEqual({
      m: "text/html;charset=UTF-8",
    });
  });
});

describe("util.aborted", () => {
  it("resolves — never rejects — when the signal aborts", async () => {
    const ac = new AbortController();
    const promise = aborted(ac.signal);
    let settled = false;
    void promise.then(() => {
      settled = true;
    });
    expect(settled).toBe(false);
    ac.abort(new Error("boom"));
    await expect(promise).resolves.toBeUndefined();
  });

  it("resolves immediately for an already-aborted signal", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(aborted(ac.signal)).resolves.toBeUndefined();
  });

  it("throws TypeError for a non-signal", () => {
    expect(() => aborted(undefined as unknown as AbortSignal)).toThrow(TypeError);
    expect(() => aborted({} as unknown as AbortSignal)).toThrow(TypeError);
  });
});

describe("util transferable abort helpers (DEGRADED)", () => {
  // Documented deviation: a browser AbortSignal is not structured-cloneable, so these
  // return a working-but-not-transferable controller/signal rather than throwing.
  it("returns a working AbortController", () => {
    const ac = transferableAbortController();
    expect(ac).toBeInstanceOf(AbortController);
    expect(ac.signal.aborted).toBe(false);
    ac.abort();
    expect(ac.signal.aborted).toBe(true);
  });

  it("returns the signal unchanged", () => {
    const ac = new AbortController();
    expect(transferableAbortSignal(ac.signal)).toBe(ac.signal);
  });
});

describe("util system error table", () => {
  // 🔴 The table uses LINUX numbering because the pod emulates Linux. It must NOT be
  // compared against the host's own `require('util')` — the dev machine is macOS, where
  // ENOTEMPTY is -66 and EAGAIN is -35. The load-bearing assertion is agreement with the
  // fork's OWN Linux tables (os.ts / constants.ts), which is what actually ships.
  const table = getSystemErrorMap();
  const nameToCode = new Map<string, number>(
    [...table].map(([code, [name]]) => [name, code]),
  );

  it("matches Node v24 for the documented pins", () => {
    expect(getSystemErrorName(-2)).toBe("ENOENT");
    expect(getSystemErrorMessage(-2)).toBe("no such file or directory");
    expect(table.get(-2)).toEqual(["ENOENT", "no such file or directory"]);
  });

  it("reports unknown codes without throwing", () => {
    expect(getSystemErrorName(-999999)).toBe("Unknown system error -999999");
    expect(getSystemErrorMessage(-999999)).toBe("Unknown system error -999999");
  });

  it("carries at least 80 entries", () => {
    expect(table.size).toBeGreaterThanOrEqual(80);
  });

  it("is internally consistent: all negative, no duplicate codes or names", () => {
    const codes = [...table.keys()];
    expect(codes.filter((c) => c >= 0)).toEqual([]);
    expect(new Set(codes).size).toBe(codes.length);
    const names = [...table.values()].map(([n]) => n);
    expect(new Set(names).size).toBe(names.length);
  });

  it("agrees with os.ts `constants.errno` on every shared symbol, both directions", () => {
    const osErrno = osConstants.errno as Record<string, number>;
    const shared = Object.keys(osErrno).filter((name) => nameToCode.has(name));

    // Guards the derivation: an empty overlap would make every assertion below vacuous.
    expect(shared.length).toBeGreaterThanOrEqual(40);

    // name → number
    const byName = shared
      .filter((name) => nameToCode.get(name) !== osErrno[name])
      .map((name) => `${name}: util=${nameToCode.get(name)} os=${osErrno[name]}`);
    expect(byName, `errno name→code disagreement(s): ${byName.join(", ")}`).toEqual(
      [],
    );

    // number → name (catches a code reused under a different symbol)
    const byCode = shared
      .filter((name) => table.get(osErrno[name])?.[0] !== name)
      .map(
        (name) =>
          `${osErrno[name]}: util=${table.get(osErrno[name])?.[0] ?? "<absent>"} os=${name}`,
      );
    expect(byCode, `errno code→name disagreement(s): ${byCode.join(", ")}`).toEqual(
      [],
    );
  });

  it("agrees with constants.ts errno exports, both directions", () => {
    const fromConstants: Record<string, number> = {
      EACCES: constantsModule.EACCES,
      EEXIST: constantsModule.EEXIST,
      EISDIR: constantsModule.EISDIR,
      EMFILE: constantsModule.EMFILE,
      ENOENT: constantsModule.ENOENT,
      ENOTDIR: constantsModule.ENOTDIR,
      ENOTEMPTY: constantsModule.ENOTEMPTY,
      EPERM: constantsModule.EPERM,
      EBADF: constantsModule.EBADF,
    };
    for (const [name, code] of Object.entries(fromConstants)) {
      expect(nameToCode.get(name), `${name} name→code`).toBe(code);
      expect(table.get(code)?.[0], `${code} code→name`).toBe(name);
    }
  });

  it("returns a FRESH map each call, so a caller cannot poison later lookups", () => {
    const first = getSystemErrorMap();
    first.delete(-2);
    first.set(-1, ["HACKED", "hacked"]);
    const second = getSystemErrorMap();
    expect(second.get(-2)).toEqual(["ENOENT", "no such file or directory"]);
    expect(second.get(-1)?.[0]).toBe("EPERM");
    expect(getSystemErrorName(-1)).toBe("EPERM");

    /*
     * ⚠️ The INNER arrays must be fresh too, which Node also guarantees (`m1.get(-2) !== m2.get(-2)`).
     * A shallow `new Map(SYSTEM_ERROR_MAP)` passes every assertion above and still lets a caller
     * PERMANENTLY poison the module: one `map.get(-2)[0] = 'X'` and `getSystemErrorName(-2)` is
     * wrong for the life of the process. Found as a surviving mutant, not by reading the code.
     */
    const third = getSystemErrorMap();
    expect(third.get(-2)).not.toBe(second.get(-2));

    third.get(-2)![0] = "POISONED";
    expect(getSystemErrorName(-2)).toBe("ENOENT");
    expect(getSystemErrorMap().get(-2)?.[0]).toBe("ENOENT");
  });

  it("pins the MESSAGE, not just the name, for a spread of errno codes", () => {
    // Only ENOENT's message was pinned, so any other message could be edited freely — the table is
    // hand-transcribed from libuv, which is exactly the kind of data that rots silently.
    expect(getSystemErrorMessage(-1)).toBe("operation not permitted");
    expect(getSystemErrorMessage(-9)).toBe("bad file descriptor");
    expect(getSystemErrorMessage(-13)).toBe("permission denied");
    expect(getSystemErrorMessage(-21)).toBe("illegal operation on a directory");
    expect(getSystemErrorMessage(-39)).toBe("directory not empty");
    expect(getSystemErrorMessage(-4095)).toBe("end of file");
  });
});

describe("util.parseEnv", () => {
  it("matches Node v24 for the documented pin", () => {
    expect(parseEnv("export A=1\nB='sq'\nEMPTY=\nD=a#notcomment")).toEqual({
      A: "1",
      B: "sq",
      EMPTY: "",
      D: "a",
    });
  });

  it("unwraps double quotes and keeps a `#` inside them", () => {
    expect(parseEnv('A="a#b"')).toEqual({ A: "a#b" });
  });

  it("returns an empty object for empty and comment-only input", () => {
    expect(parseEnv("")).toEqual({});
    expect(parseEnv("# just a comment\n\n   \n# another")).toEqual({});
  });

  it("skips lines with no `=` and lines with an empty key", () => {
    expect(parseEnv("NOEQUALS\nA=1\n=novalue")).toEqual({ A: "1" });
  });

  it("handles CRLF line endings", () => {
    expect(parseEnv("A=1\r\nB=2")).toEqual({ A: "1", B: "2" });
  });

  it("keeps a multiline quoted value whole", () => {
    // 🔴 The line-oriented parser this replaced returned `{ A: '"line1' }` — the value
    // TRUNCATED at the newline AND carrying the stray opening quote. No throw, no warning.
    expect(parseEnv('A="line1\nline2"')).toEqual({ A: "line1\nline2" });
  });

  it("keeps a PEM block whole and still parses the key AFTER it", () => {
    // The real-world shape of the bug: a private key / certificate / JSON blob in a `.env`.
    // A scanner that loses its place after the multiline value would drop `AFTER` entirely,
    // so both halves are asserted — the truncation alone is not the whole defect.
    expect(
      parseEnv(
        'MULTI="-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----"\nAFTER=yes',
      ),
    ).toEqual({
      MULTI: "-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----",
      AFTER: "yes",
    });
  });

  it("unwraps backtick quoting", () => {
    // Previously only `"` and `'` were unwrapped, so this came back as '`tick`'.
    expect(parseEnv("A=`tick`")).toEqual({ A: "tick" });
  });

  it("does NO escape processing inside quotes — it reads to the next matching quote", () => {
    // Node stops at the first closing quote, backslash or not: `A="say \"hi\""` is the
    // value `say \`. An implementation that "helpfully" unescaped would return `say "hi"`.
    expect(parseEnv('A="say \\"hi\\""')).toEqual({ A: "say \\" });
  });

  it("treats `exportFOO=1` as a KEY, not an `export ` prefix", () => {
    // The prefix strip requires the trailing space; matching `export` alone would have
    // silently produced `{ FOO: '1' }` — a real key renamed out from under the caller.
    expect(parseEnv("exportFOO=1")).toEqual({ exportFOO: "1" });
  });

  it("treats an UNTERMINATED quote as a literal character, not as an opening quote", () => {
    /*
     * 🔴 The scanner used to hunt for the closing quote all the way to EOF. With none to find it
     * consumed the ENTIRE remaining file as one value, so every later assignment ceased to exist —
     * `parseEnv('A="never closed')` was fine, but the multi-line shapes below returned `{A: ...}`
     * and NOTHING ELSE. That is strictly worse than the truncation the scanner replaced: it DELETES
     * keys instead of mangling one value, and it does it silently.
     *
     * Node's rule: an unterminated quote is not a quote. It stays a literal character in a
     * single-line value — note the `"` / `'` is RETAINED below — and the next line parses normally.
     */
    expect(parseEnv('A="never closed')).toEqual({ A: '"never closed' });
    expect(parseEnv("A='never closed\nB=2")).toEqual({
      A: "'never closed",
      B: "2",
    });
  });

  it("does not let one stray quote swallow the rest of the file", () => {
    /*
     * The realistic data-loss shape, and the actual defect: one unmatched `"` on the FIRST line.
     * The EOF-hunting scanner returned `{ NAME: 'Acme\nDB_URL=postgres://x\nAPI_KEY=secret' }` —
     * a single bogus key, with DB_URL and API_KEY gone. Asserting the mangled `NAME` alone would
     * pass against that bug; the survival of the LATER KEYS is what this test defends.
     */
    expect(
      parseEnv('NAME="Acme\nDB_URL=postgres://x\nAPI_KEY=secret'),
    ).toEqual({
      NAME: '"Acme',
      DB_URL: "postgres://x",
      API_KEY: "secret",
    });
  });

  it("strips `\\r` from inside a quoted value", () => {
    // A CRLF-authored PEM block used to round-trip with the carriage returns still embedded
    // (`'-----BEGIN-----\r\nAAAA\r\n-----END-----'`), so every signature made with the key failed
    // — a wrong answer that looks byte-for-byte correct when printed.
    expect(
      parseEnv('PEM="-----BEGIN-----\r\nAAAA\r\n-----END-----"'),
    ).toEqual({ PEM: "-----BEGIN-----\nAAAA\n-----END-----" });
  });

  it("is ASYMMETRIC about whitespace after `=` — space/tab continues, newline means empty", () => {
    /*
     * ⚠️ This looks like a bug and is NOT one — verified against real Node v24. Do not "fix" it.
     *
     *   - a SPACE or TAB after `=` is skipped ALONG WITH any newlines that follow, so the value is
     *     allowed to start on a LATER line: `A=   \nB=2` gives A the text `B=2`, and there is no B.
     *   - a NEWLINE sitting DIRECTLY after `=` terminates the assignment: `A=\nB=2` gives A the
     *     empty string and B parses normally.
     *
     * Both are pinned together because either one alone is satisfied by a parser that applies the
     * other rule uniformly — which is exactly what "tidying up" this asymmetry produces.
     */
    expect(parseEnv("A=   \nB=2")).toEqual({ A: "B=2" });
    expect(parseEnv("A=\nB=2")).toEqual({ A: "", B: "2" });
  });

  it("strips the `export ` prefix AT MOST ONCE", () => {
    // A `continue`/loop back to the prefix check would strip both and invent the key `A`,
    // returning `{ A: '1' }`. Node strips one and keeps the rest of the text in the key name.
    expect(parseEnv("export export A=1")).toEqual({ "export A": "1" });
  });

  it("DELETES `\\r` everywhere — it is not a line terminator to this parser", () => {
    /*
     * 🔴 An earlier fix stripped `\r` inside the QUOTED branch only, which is invisible on the
     * CRLF case everyone tests (`A=1\r\nB=2` is right either way, because the `\n` does the work)
     * and wrong on every other one. Node deletes the carriage return from the whole input before
     * parsing, so a lone `\r` joins the text either side of it rather than ending the assignment:
     * `A=1\rB=2` is the single key `A` with the value `1B=2`, and there is no `B`.
     *
     * All three are pinned together deliberately. The CRLF case alone passes against a parser that
     * treats `\r` as a terminator, which is the natural thing to write and gives `{A:'1',B:'2'}`
     * for the middle case — a plausible wrong answer that invents a key.
     */
    expect(parseEnv("A=x\ry")).toEqual({ A: "xy" });
    expect(parseEnv("A=1\rB=2")).toEqual({ A: "1B=2" });
    expect(parseEnv("A=1\r\nB=2")).toEqual({ A: "1", B: "2" });
  });

  it("trims ASCII space/tab ONLY — never `String.trim()`", () => {
    /*
     * 🔴 `String.prototype.trim()` also strips U+FEFF (BOM) and U+00A0 (NBSP); Node's `.env` parser
     * treats neither as whitespace. Using `trim()` therefore SILENTLY RENAMED the first key of any
     * BOM-prefixed `.env` — the ordinary Windows-editor case — from `﻿DB_URL` to `DB_URL`, so
     * a lookup of the name the file appears to contain missed, with no error anywhere.
     *
     * The contrast is the whole test: ordinary spaces and tabs ARE trimmed from both the key and
     * the value. Assert only the BOM half and a parser that trims NOTHING passes; assert only the
     * space half and `trim()` passes. Neither alone pins the rule.
     */
    // Written as escapes on purpose: a literal BOM/NBSP is invisible in a diff, and this whole
    // test is about characters that look exactly like the ones Node DOES trim.
    expect(parseEnv("\uFEFFA=1")).toEqual({ "\uFEFFA": "1" });
    expect(parseEnv("A=v\uFEFF")).toEqual({ A: "v\uFEFF" });
    expect(parseEnv("\u00A0A=1")).toEqual({ "\u00A0A": "1" });
    expect(parseEnv("A=\u00A0v")).toEqual({ A: "\u00A0v" });
    expect(parseEnv("A=v\u00A0")).toEqual({ A: "v\u00A0" });
    expect(parseEnv("  SPACED   =   value   ")).toEqual({ SPACED: "value" });
    expect(parseEnv(" A=1")).toEqual({ A: "1" });
    expect(parseEnv("A=v\t")).toEqual({ A: "v" });
  });

  it("RE-SCANS from just past the `=` on an empty key instead of discarding the line", () => {
    /*
     * 🔴 `=x=y` is `{x:'y'}` in Node. Skipping to end-of-line on an empty key — the obvious way to
     * "ignore a malformed line" — returns `{}` and SILENTLY LOSES `x`, and the closely-related
     * variant `{'': 'x=y'}` invents a key nobody wrote. The parser must rewind to just after the
     * first `=` and carry on scanning.
     */
    expect(parseEnv("=x=y")).toEqual({ x: "y" });

    /*
     * And an empty key with an empty value is not one state but two, which is why these four are
     * pinned together: `=` and `==` STORE the empty key, while `=v` and `= \nBKEY ` do not.
     * "Empty because the line ended" stores; "empty because there was a value we then rewound
     * past" does not.
     */
    expect(parseEnv("=")).toEqual({ "": "" });
    expect(parseEnv("==")).toEqual({ "": "" });
    expect(parseEnv("=v")).toEqual({});
    expect(parseEnv("= \nBKEY ")).toEqual({});

    // ⚠️ And "empty because a COMMENT started" is a THIRD state, distinct from `=`: no key stored.
    expect(parseEnv("=#c")).toEqual({});
  });

  it("strips `export ` only when a NON-EMPTY key follows it", () => {
    /*
     * In `export =1` there is no key after the prefix, so `export` IS the key — the word is the
     * assignment, not a prefix. An unconditional strip yields `{'': '1'}`, or (with the empty-key
     * re-scan above) `{}`: either way the key `export` vanishes. Pinned against the ordinary case
     * so a parser that simply never strips cannot pass.
     */
    expect(parseEnv("export =1")).toEqual({ export: "1" });
    expect(parseEnv("export A=1")).toEqual({ A: "1" });
  });

  it("does NOT start a comment at `#` after an UNTERMINATED quote", () => {
    /*
     * 🔴 Credential truncation. Once a value opens with a quote Node stops looking for a comment,
     * and that holds even when the quote is never closed — so `PASSWORD="p#ss` keeps `#ss`. A
     * parser that falls back to unquoted rules on an unterminated quote silently returns the
     * password `"p`, which is a plausible-looking string that simply is not the secret.
     *
     * The second key is asserted for the same reason as the stray-quote test above: the value must
     * be truncated at the NEWLINE, not swallowed to EOF.
     */
    expect(parseEnv('PASSWORD="p#ss\nB=2')).toEqual({
      PASSWORD: '"p#ss',
      B: "2",
    });
    expect(parseEnv("A='a#b")).toEqual({ A: "'a#b" });
  });

  /*
   * 🔴 THE TWO TESTS BELOW WERE FOUND BY THE RANDOMIZED PARITY BLOCK AT THE FOOT OF THIS FILE, ON
   * ITS FIRST RUN, AFTER THREE ROUNDS OF HAND-PICKED CASES HAD DECLARED `parseEnv` CORRECT.
   *
   * They are ONE mechanism wearing two hats. Node decides "this assignment has no value text at
   * all" BEFORE it looks at the value — the moment it has consumed the `=` and any space/tab — and
   * that early-out path behaves differently from the value-parsing path in two ways:
   *
   *   1. it stores the key VERBATIM, without removing an `export ` prefix; and
   *   2. it stores the key even when the key is EMPTY.
   *
   * The polyfill used to decide emptiness AFTER parsing a value (`value === ""`), which is a
   * different question and gave a different answer on exactly the inputs below. It now computes
   * `hasValueText` before parsing, so these are FIXED and these tests are what keep them fixed.
   */
  it("does NOT strip `export ` when the assignment has no value text", () => {
    /*
     * 🔴 `export DEBUG=` is an ordinary line in an ordinary `.env` — an exported-but-empty
     * variable — and Node reads its key as `export DEBUG`, not `DEBUG`. The polyfill used to strip
     * the prefix and SILENTLY RENAME THE KEY, the same failure shape as the BOM bug above: a lookup
     * of the name Node would give you misses, and nothing throws.
     *
     * The contrast lines are what make it a rule rather than an anecdote: the moment there is any
     * value text — even a bare `#`, even an explicitly quoted empty string — the prefix IS
     * stripped, so a parser that simply stopped stripping would fail these instead.
     */
    expect(parseEnv("export DEBUG=")).toEqual({ "export DEBUG": "" });
    expect(parseEnv("export A= ")).toEqual({ "export A": "" });
    expect(parseEnv("export A=\t")).toEqual({ "export A": "" });
    expect(parseEnv("export A=\nB=2")).toEqual({ "export A": "", B: "2" });

    // ...and with value text present, the prefix is stripped as usual.
    expect(parseEnv("export A=v")).toEqual({ A: "v" });
    expect(parseEnv("export A=#c")).toEqual({ A: "" });
    expect(parseEnv('export A=""')).toEqual({ A: "" });
    expect(parseEnv("export A==")).toEqual({ A: "=" });
  });

  it("stores the empty key ONLY when there was no value text at all", () => {
    /*
     * 🔴 The same early-out, seen from the empty-key side. `=` stores `{'': ''}` because the line
     * simply ended; `=""` does NOT, because a quoted empty string is value TEXT — it takes the
     * value path, where an empty key is discarded and the scan rewinds past the `=`.
     *
     * The polyfill used to compare the PARSED value to `""`, so it could not tell those apart and
     * invented a `''` key for `=""`, `=''` and backtick-quoted empties.
     *
     * The rewind is asserted too (`=""=y`): "discarded" must not become "line skipped", or the
     * later key is lost — the defect this file already pins for `=x=y`.
     */
    expect(parseEnv('=""')).toEqual({});
    expect(parseEnv("=''")).toEqual({});
    expect(parseEnv("=``")).toEqual({});
    expect(parseEnv('=""\nB=2')).toEqual({ B: "2" });
    expect(parseEnv('=""=y')).toEqual({ '""': "y" });

    // ...while a genuinely value-less assignment still stores the empty key.
    expect(parseEnv("=")).toEqual({ "": "" });
    expect(parseEnv("=\t")).toEqual({ "": "" });
    expect(parseEnv("=  \t")).toEqual({ "": "" });
  });

  /*
   * 🔴 Node's parser round-trips the file through UTF-8, so a lone surrogate becomes U+FFFD. Without
   * that normalisation the polyfill silently RENAMED the key: a lookup of the name Node would hand
   * you misses, and nothing throws. Same failure shape as the BOM bug, a different alphabet.
   */
  it("normalises lone surrogates to U+FFFD in keys and values", () => {
    expect(parseEnv("\uD800K=1")).toEqual({ "�K": "1" });
    expect(parseEnv("K=\uD800")).toEqual({ K: "�" });
    expect(parseEnv("K=\uDC00v")).toEqual({ K: "�v" });

    // A VALID surrogate pair is not a lone surrogate and must survive intact.
    expect(parseEnv("K=\u{1F600}")).toEqual({ K: "\u{1F600}" });
    expect(parseEnv("\u{1F600}K=1")).toEqual({ "\u{1F600}K": "1" });
  });

  it("keeps trailing whitespace on an UNTERMINATED-quote value ended by a newline", () => {
    /*
     * 🔴 Also found by the randomized block, at greater depth than the 2,000-case CI run reaches.
     *
     * Node's unterminated-quote branch takes the rest of the LINE verbatim — trailing whitespace
     * included — where the polyfill used to trim it. And the same value at END OF INPUT *is* trimmed,
     * which is why this is pinned as a pair: a parser that simply stopped trimming would get the
     * EOF case wrong instead, and one that always trims (today's behaviour) gets the newline case
     * wrong. Neither half alone expresses the rule.
     *
     * The unquoted contrast lines matter for the same reason: there, trailing whitespace is
     * trimmed in BOTH positions, so this quirk is specific to the unterminated-quote path.
     */
    expect(parseEnv("A='abc \nB=2")).toEqual({ A: "'abc ", B: "2" });
    expect(parseEnv("A='abc\t\nB=2")).toEqual({ A: "'abc\t", B: "2" });
    expect(parseEnv("A='abc ")).toEqual({ A: "'abc" });

    // Unquoted: trimmed either way.
    expect(parseEnv("A=abc \nB=2")).toEqual({ A: "abc", B: "2" });
    expect(parseEnv("A=abc ")).toEqual({ A: "abc" });

    // Properly terminated: the whitespace is INSIDE the quotes and is never at issue.
    expect(parseEnv("A='abc ' ")).toEqual({ A: "abc " });
  });

  it("expands `\\n` inside DOUBLE quotes only — the single-line PEM form", () => {
    /*
     * 🔴 THE PRIVATE-KEY BUG. Verified against real Node v24, every line below.
     *
     * `KEY="-----BEGIN-----\nMIIE...\n-----END-----"` is by far the most common way a private key
     * or certificate appears in a real `.env` — it is the only way to write one on a single line.
     * Left unexpanded the value LOOKS right in every log and inspector, and every signature made
     * with it fails, with nothing anywhere reporting why.
     *
     * The quote character decides it: single and backtick quotes expand NOTHING, and an unquoted
     * value expands nothing either.
     */
    expect(parseEnv('A="x\\ny"')).toEqual({ A: "x\ny" }); // a REAL newline
    expect(parseEnv("A='x\\ny'")).toEqual({ A: "x\\ny" }); // literal backslash-n
    expect(parseEnv("A=`x\\ny`")).toEqual({ A: "x\\ny" });
    expect(parseEnv("A=x\\ny")).toEqual({ A: "x\\ny" });

    /*
     * ONLY `\n`. Node expands no other escape even inside double quotes, so a parser that reached
     * for a general unescape routine (the obvious "tidy" version of this fix) would silently
     * corrupt any value containing a Windows path, a tab, or an escaped backslash.
     */
    expect(parseEnv('A="x\\ty"')).toEqual({ A: "x\\ty" });
    expect(parseEnv('A="x\\ry"')).toEqual({ A: "x\\ry" });
    expect(parseEnv('A="x\\\\y"')).toEqual({ A: "x\\\\y" });
    expect(parseEnv('A="x\\0y"')).toEqual({ A: "x\\0y" });

    // The realistic case, end to end: two real newlines in the value.
    expect(parseEnv('PEM="-----BEGIN-----\\nMIIE\\n-----END-----"')).toEqual({
      PEM: "-----BEGIN-----\nMIIE\n-----END-----",
    });
  });

  it("treats `#` as a comment — matching Node except for its cross-line state leak", () => {
    // Every one of these agrees with real Node v24.
    expect(parseEnv("A=1\n\t#x=y")).toEqual({ A: "1" });
    expect(parseEnv("#x=y")).toEqual({});
    expect(parseEnv("\t#=")).toEqual({});
    expect(parseEnv("x=1\n#y=2")).toEqual({ x: "1" });

    /*
     * ⚠️ DOCUMENTED DEVIATION — deliberate, and pinned so it is a recorded decision rather than an
     * oversight discovered later.
     *
     * Node's parser LEAKS STATE ACROSS LINES: an indented `#k=v` becomes a real key named `#k`
     * whenever the previous line was a comment, OR an assignment whose value was EMPTY or QUOTED.
     * Only a previous PLAIN unquoted value behaves sanely (the first case above).
     *
     * ⚠️ This test previously pinned only the comment-preceded shape and its comment claimed that was
     * the whole trigger. It is about 11% of it. The empty-valued case below is ordinary `.env`
     * authoring — commenting a setting out under a key you left blank — so the deviation is asserted
     * across ALL FOUR predecessors, or its real breadth stays hidden behind one tidy example.
     *
     * We keep our answer deliberately: nobody intends a key named `# PORT`. A "comment only at line
     * start" rule was tried and is strictly worse — it reproduces the anomaly AND breaks the ordinary
     * cases above, turning `A=1\n\t#comment` into a spurious key.
     */
    // Node: {'#x':'y'}
    expect(parseEnv("#c\n\t#x=y")).toEqual({});
    // Node: {'# PORT':'3000', DEBUG:'', HOST:'h'}
    expect(parseEnv("DEBUG=\n  # PORT=3000\nHOST=h")).toEqual({
      DEBUG: "",
      HOST: "h",
    });
    // Node: {'# PORT':'3000', NAME:'app', HOST:'h'}
    expect(parseEnv('NAME="app"\n  # PORT=3000\nHOST=h')).toEqual({
      NAME: "app",
      HOST: "h",
    });
    // ...while a plain unquoted predecessor agrees with Node exactly.
    expect(parseEnv("NAME=app\n  # PORT=3000\nHOST=h")).toEqual({
      NAME: "app",
      HOST: "h",
    });
  });

  it("returns [] for diff of the SAME reference, zeros for equal-but-distinct arrays", () => {
    /*
     * Node has two separate empty-result rules and conflating them is easy: reference identity
     * (`diff(a, a)`) short-circuits to `[]`, while two DISTINCT equal arrays give a run of zeros.
     * Nothing covered `diff(arr, arr)` before, so the divergence sat unpinned and undocumented.
     */
    const arr = ["a", "b"];
    expect(diff(arr, arr)).toEqual([]);
    expect(diff(arr, ["a", "b"])).toEqual([
      [0, "a"],
      [0, "b"],
    ]);

    const str = "ab";
    expect(diff(str, str)).toEqual([]);
  });

  it("parses a pathological all-`=` input in linear time, not quadratic", () => {
    /*
     * 🔴 A PERFORMANCE CONTRACT, not a micro-benchmark. The empty-key early-out in `parseEnv` sits
     * BEFORE the value is parsed. Moving it below the value parse — which reads as harmless tidying,
     * since the value is discarded either way — makes every `=` re-scan the remainder of the input:
     * O(n²). Measured on the input below before the fix: **37 SECONDS** on the main thread, i.e. a
     * frozen tab at pod startup, from a 200KB `.env`. After: ~6ms.
     *
     * The threshold is deliberately loose (2s against a ~6ms real cost) so a slow or loaded CI box
     * can never make this flake, while still being three orders of magnitude below the regression
     * it is defending against.
     *
     * The RESULT is asserted alongside the time — a "fast" parser that stopped parsing would pass a
     * timing-only test.
     */
    const budgetMs = 2_000;

    const timed = <T,>(fn: () => T): [T, number] => {
      const started = performance.now();
      const value = fn();
      return [value, performance.now() - started];
    };

    const [allEquals, allEqualsMs] = timed(() => parseEnv("=".repeat(200_000)));
    expect(allEquals).toEqual({ "": "" });
    expect(allEqualsMs).toBeLessThan(budgetMs);

    const [equalsSpace, equalsSpaceMs] = timed(() => parseEnv("= ".repeat(100_000)));
    expect(equalsSpace).toEqual({ "": "" });
    expect(equalsSpaceMs).toBeLessThan(budgetMs);

    // Interleaved real assignments: an empty key on every other `=`, so the early-out is hit
    // ~50,000 times with a non-trivial remainder behind it each time.
    const [interleaved, interleavedMs] = timed(() => parseEnv("=x=y".repeat(50_000)));
    expect(Object.keys(interleaved)).toEqual(["x"]);
    expect(interleavedMs).toBeLessThan(budgetMs);
  });
});

describe("util.diff", () => {
  // Pinned against real Node v24: 1 = actual-only, -1 = expected-only, 0 = common.
  it("matches Node for the documented string pin", () => {
    expect(diff("abc", "abd")).toEqual([
      [0, "a"],
      [0, "b"],
      [1, "c"],
      [-1, "d"],
    ]);
  });

  it("matches Node for the documented array pin", () => {
    expect(diff(["a", "b"], ["a", "c"])).toEqual([
      [0, "a"],
      [1, "b"],
      [-1, "c"],
    ]);
  });

  /*
   * ⚠️ The empty-result shortcut is STRING-ONLY, and this test used to claim otherwise: it asserted
   * `diff(["a","b"],["a","b"])` was `[]` as though that had been checked against Node. It had not —
   * Node returns a full run of zeros for identical ARRAYS. Both halves are pinned here now so the
   * asymmetry cannot be "tidied up" into a single rule again.
   */
  it("returns EMPTY for two identical STRINGS", () => {
    expect(diff("abc", "abc")).toEqual([]);
    expect(diff("", "")).toEqual([]);
  });

  it("returns a run of zeros for identical ARRAYS — not empty", () => {
    expect(diff(["a", "b"], ["a", "b"])).toEqual([
      [0, "a"],
      [0, "b"],
    ]);
  });

  it("reports a pure insertion as actual-only", () => {
    expect(diff("ab", "a")).toEqual([
      [0, "a"],
      [1, "b"],
    ]);
  });

  it("reports a pure deletion as expected-only", () => {
    expect(diff("a", "ab")).toEqual([
      [0, "a"],
      [-1, "b"],
    ]);
  });

  it("splits a string by CODE UNIT, so a surrogate pair spans two entries", () => {
    // 🔴 Was `[...str]`, which iterates code POINTS and kept "😀" whole — returning
    // `[[1,'😀'],[0,'a']]` and quietly disagreeing with Node on any string with an emoji.
    expect(diff("😀a", "a")).toEqual([
      [1, "\ud83d"],
      [1, "\ude00"],
      [0, "a"],
    ]);
  });

  it("THROWS TypeError on a non-string array element instead of stringifying it", () => {
    /*
     * 🔴 Non-string elements used to be coerced with String(), so `diff([1,2,3],[1,3])` returned a
     * confident, fully-formed diff of the STRINGIFIED values — a fabricated answer about data the
     * function was never given. `[1,'1']` vs `['1',1]` is the sharp end of it: those are four
     * DIFFERENT values that all stringify to "1", so the old code reported them as identical.
     * Node rejects the input (`The "actual[0]" argument must be of type string`).
     */
    expect(() => diff([1 as never, 2 as never, 3 as never], [1 as never, 3 as never])).toThrow(
      TypeError,
    );
    expect(() => diff([1 as never, "1"], ["1", 1 as never])).toThrow(TypeError);
  });

  it("still diffs an ordinary string array — the guard is not over-broad", () => {
    // The control for the test above. A guard that rejected every array (or every array whose
    // elements are not identical) would satisfy the throws and break the real use case silently.
    expect(diff(["a", "b"], ["a", "c"])).toEqual([
      [0, "a"],
      [1, "b"],
      [-1, "c"],
    ]);
  });

  it("returns [] for two empty ARRAYS — a deliberate DEVIATION from Node", () => {
    /*
     * ⚠️ NOT a parity bug and not to be "fixed". Real Node v24 THROWS here:
     *   TypeError: Cannot convert undefined or null to object
     * That is an internal crash in Node's own implementation, not a documented contract. Two empty
     * inputs genuinely have no differences, so we return the empty diff. Reproducing a bug is not
     * parity — this line exists so the deviation is a recorded decision rather than an oversight.
     */
    expect(diff([], [])).toEqual([]);
  });

  it("handles an empty input on either side", () => {
    expect(diff("", "ab")).toEqual([
      [-1, "a"],
      [-1, "b"],
    ]);
    expect(diff("ab", "")).toEqual([
      [1, "a"],
      [1, "b"],
    ]);
  });
});

describe("util.setTraceSigInt (DEGRADED)", () => {
  it("is an explicit no-op — a browser has no SIGINT", () => {
    // Documented behaviour: never throws, whatever it is handed. A tool calling this
    // during setup must not be taken down by it.
    expect(setTraceSigInt()).toBeUndefined();
    expect(setTraceSigInt(true)).toBeUndefined();
    expect(setTraceSigInt(false)).toBeUndefined();
  });
});

describe("util.getCallSites (BEST-EFFORT)", () => {
  it("returns an array of Node-shaped frames on a V8 engine", () => {
    const sites = getCallSites();
    expect(Array.isArray(sites)).toBe(true);
    // Vitest runs on V8, so prepareStackTrace is available and frames are expected.
    expect(sites.length).toBeGreaterThan(0);
    for (const site of sites) {
      expect(typeof site.functionName).toBe("string");
      expect(typeof site.scriptName).toBe("string");
      // Documented deviation: a V8 debugger id has no browser equivalent.
      expect(site.scriptId).toBe("0");
      expect(typeof site.lineNumber).toBe("number");
      expect(site.column).toBe(site.columnNumber);
    }
  });

  it("honours a frame count", () => {
    expect(getCallSites(1).length).toBeLessThanOrEqual(1);
    expect(getCallSites(3).length).toBeLessThanOrEqual(3);
  });

  it("returns [] rather than fabricated frames on an engine with no captureStackTrace", () => {
    const previous = Error.captureStackTrace;
    try {
      (Error as { captureStackTrace?: unknown }).captureStackTrace = undefined;
      expect(getCallSites()).toEqual([]);
    } finally {
      Error.captureStackTrace = previous;
    }
  });

  it("restores Error.prepareStackTrace and stackTraceLimit", () => {
    const prepare = Error.prepareStackTrace;
    const limit = Error.stackTraceLimit;
    getCallSites(5);
    expect(Error.prepareStackTrace).toBe(prepare);
    expect(Error.stackTraceLimit).toBe(limit);
  });
});

/*
 * 🔴 THE STANDING PARITY CHECK — the most important block in this file.
 *
 * Two prior rounds of hand-picked cases both declared `parseEnv` correct. A randomized
 * differential run against real Node then disagreed on 11.3% of inputs across several separate
 * mechanisms, TWO OF WHICH SILENTLY DELETED A KEY. Hand-picked cases test the rules somebody
 * already thought of; this tests the ones nobody did.
 *
 * Deliberate properties:
 *   - the oracle is the REAL `node:util`, imported here (vitest runs under Node, and the polyfill
 *     is NOT aliased over it — the probe at the top of the block proves both);
 *   - the PRNG is a seeded LCG, never `Math.random()`, so a failure is reproducible by seed and CI
 *     can never be flaky;
 *   - key ORDER is normalised away — Node's insertion order is not part of the contract;
 *   - "both throw" counts as a match; a mismatch is one throwing and the other not, or different
 *     values;
 *   - the case count is modest (2,000 each) so the suite stays fast. The 120,000-case run that
 *     found the original defects is a manual exercise, not a CI cost.
 */
describe("util Node parity (randomized)", () => {
  /** How many random inputs each function is checked against real Node with. */
  const CASES = 2_000;

  /**
   * A 32-bit LCG (Numerical Recipes constants). Inline and seeded on purpose: `Math.random()`
   * would make a real parity failure appear and vanish between CI runs, which is indistinguishable
   * from an infra flake and gets a test quarantined rather than a bug fixed.
   */
  function makeRandom(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x1_0000_0000;
    };
  }

  /**
   * Atoms chosen to REACH the interesting states, not to look like a plausible `.env`.
   *
   * 🔴 AN ATOM SET IS A REACHABILITY CLAIM, AND THIS ONE WAS FALSE. The list carried `"\\"` and no
   * atom containing the letter `n`, so the two-character sequence `\` + `n` was UNREACHABLE at any
   * case count — a 360,000-case run could not have produced it. The `\n`-expansion defect (the
   * single-line PEM bug) therefore sat behind a green randomized parity block for two rounds, and
   * the block reported perfect parity in good faith the whole time.
   *
   * `"n"` below is the load-bearing entry; the escape sequences and the realistic fragments widen
   * the reachable set around it. Adding an atom is cheap — a whole class of input being unreachable
   * is INVISIBLE, which is why the reachability control in each parity test now asserts that the
   * corpus actually CONTAINS the sequences that matter, rather than merely being varied.
   */
  const ENV_ATOMS = [
    "A",
    "KEY",
    "=",
    '"',
    "'",
    "`",
    "#",
    " ",
    "\t",
    "\n",
    "\r",
    "export ",
    "\\",
    "v",
    "\uFEFF", // BOM — `String.trim()` strips it and Node does not
    "\u00A0", // NBSP — same trap
    "\\n", // the escape whose expansion is DOUBLE-QUOTE ONLY
    "\\t", // the neighbouring escape that must stay LITERAL
    "\\\\",
    "n", // 🔴 without a letter `n` anywhere, `\` + `n` cannot be generated at all
    // 🔴 Lone surrogates. Node round-trips the file through UTF-8, replacing these with U+FFFD;
    // without them in the corpus the "silently renamed key" class is unreachable at any case count.
    String.fromCharCode(0xd800),
    String.fromCharCode(0xdc00),
    // 🔴 Reaches Node's `#` cross-line state leak — the ONE deviation this block excludes. Without
    // these the exclusion is dead code: it never fires, so nothing proves the carve-out still
    // describes the behaviour it claims to. An exclusion nobody exercises is an unchecked claim.
    "DEBUG=\n  # PORT=3000\n",
    'NAME="app"\n  # K=V\n',
    "#c\n\t#x=y",
    // Realistic fragments — the shapes a real `.env` value actually takes.
    "MIIEvQ",
    "DEBUG",
    "-----BEGIN KEY-----",
    '{"k":1}',
    "https://h/#f",
    /*
     * 🔴 COMPLETE assignments, not just characters — and that is the point, not laziness.
     *
     * Measured on this generator: with single-character atoms only, a TERMINATED double-quoted
     * value containing \n occurred **0 times in 20,000 cases** (an ordered run of `=`, `"`,
     * `\\n`, `"` inside 8 atoms is ~1e-5 likely). So merely adding the letter `n` made the
     * sequence possible without making it REACHABLE, which is the same failure one step further
     * on. These fragments put the whole construct in reach in a single draw; the surrounding
     * random atoms still supply the noise, nesting and junk around it.
     */
    'K="a\\nb"',
    "K='a\\nb'",
    "K=`a\\nb`",
  ];

  /**
   * Same reachability rule as `ENV_ATOMS`. This set omitted every character that
   * `String.prototype.trim()` strips but Node does NOT treat as whitespace — BOM, NBSP, `\f`, `\v`
   * — so the constructor's `.trim()` could not be caught manufacturing a valid MIME type out of
   * input Node rejects, at any case count.
   *
   * ⚠️ BOM and NBSP are written as `String.fromCharCode(...)`. A previous attempt pasted the
   * literal TEXT `\uFEFF` — a backslash and five characters — into the source, which made those
   * atoms ordinary printable ASCII and the parity check silently vacuous. Only mutation testing
   * noticed.
   */
  const MIME_ATOMS = [
    "text",
    "/",
    "plain",
    ";",
    "=",
    '"',
    " ",
    "\t",
    "a",
    "charset",
    "UTF-8",
    "+",
    "-",
    ".",
    "\\",
    String.fromCharCode(0xfeff), // BOM — Node rejects it, `trim()` deletes it
    String.fromCharCode(0x00a0), // NBSP — same trap
    "\f",
    "\v",
    "\n",
    // 🔴 Text immediately AFTER a closing quote. Node skips exactly one character and keeps parsing
    // parameters; discarding to the next `;` silently loses one. Unreachable without these.
    'name="f.txt"',
    '"v"ab=cd',
    // 🔴 RFC 7230 obs-fold. Without `\r` in the alphabet AND a fragment that puts `;`+fold+`name=`
    // in reach, the "every parameter after a fold is dropped" class is unreachable at any count.
    "\r",
    ";\r\n boundary=b",
    ";\n q=0.9",
    "boundary",
    '\\"',
  ];

  function generate(random: () => number, atoms: string[], maxAtoms: number): string {
    const count = 1 + Math.floor(random() * maxAtoms);
    let out = "";
    for (let i = 0; i < count; i++) {
      out += atoms[Math.floor(random() * atoms.length)];
    }
    return out;
  }

  /** Non-printables rendered as escapes — an unreadable failure message is a failure you re-derive. */
  const show = (value: string): string =>
    JSON.stringify(value).replace(/[^\x20-\x7e]/g, (c) =>
      `\\u${c.codePointAt(0)!.toString(16).padStart(4, "0")}`,
    );

  /** Both threw → a match. Otherwise compare the settled value. */
  type Outcome = { threw: true } | { threw: false; value: string };

  const attempt = (fn: () => unknown): Outcome => {
    try {
      return { threw: false, value: JSON.stringify(fn()) ?? "undefined" };
    } catch {
      return { threw: true };
    }
  };

  const same = (a: Outcome, b: Outcome): boolean =>
    a.threw && b.threw
      ? true
      : !a.threw && !b.threw && a.value === b.value;

  const describeOutcome = (o: Outcome): string => (o.threw ? "<throw>" : o.value);

  it("has the REAL node:util as its oracle, not the polyfill", () => {
    /*
     * The block's single load-bearing assumption. If `node:util` ever resolved to the polyfill —
     * one `resolve.alias` entry away — every parity assertion below would compare the polyfill
     * with itself and report a perfect score forever, in good faith.
     */
    expect(typeof nodeUtil.parseEnv).toBe("function");
    expect(typeof nodeUtil.MIMEType).toBe("function");
    expect(nodeUtil.parseEnv).not.toBe(parseEnv);
    expect(nodeUtil.MIMEType).not.toBe(MIMEType);
    // A behavioural check too, in case the identity check is ever satisfied by a re-export:
    // this is the exact `\r` rule the polyfill got wrong, so the oracle is proven to be Node's.
    expect(nodeUtil.parseEnv("A=1\rB=2")).toEqual({ A: "1B=2" });
  });

  it("agrees with real Node on randomized parseEnv input", () => {
    const random = makeRandom(0x5eed_1);
    const mismatches: string[] = [];
    const distinct = new Set<string>();
    let sawNonEmptyParse = false;
    /*
     * 🔴 REACHABILITY, tracked as the corpus is generated. See the note on ENV_ATOMS: the previous
     * atom set could not produce `\` followed by `n` at ANY case count, so the \n-expansion bug
     * was structurally invisible here while the block reported perfect parity.
     */
    let sawBackslashN = false;
    let sawTerminatedDoubleQuotedBackslashN = false;
    let sawOracleExpandANewline = false;
    let sawLoneSurrogate = false;
    let excludedStateLeaks = 0;

    for (let i = 0; i < CASES; i++) {
      const input = generate(random, ENV_ATOMS, 8);
      distinct.add(input);

      if (/\\n/.test(input)) sawBackslashN = true;
      // A lone surrogate — Node normalises it to U+FFFD, so a key containing one is RENAMED.
      if (
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(input)
      ) {
        sawLoneSurrogate = true;
      }
      // A CLOSED double-quoted value containing the escape — the only shape Node expands.
      if (/="[^"]*\\n[^"]*"/.test(input)) sawTerminatedDoubleQuotedBackslashN = true;
      /*
       * The strongest form of the control: the ORACLE itself produced a real newline out of an
       * input that contained none. Nothing about it is inferred from the atom list, so it stays
       * honest however the generator is rewritten.
       */
      if (!input.includes("\n")) {
        try {
          if (
            Object.values(nodeUtil.parseEnv(input)).some((v) => v?.includes("\n"))
          ) {
            sawOracleExpandANewline = true;
          }
        } catch {
          // An input Node rejects tells us nothing either way.
        }
      }

      // Key ORDER is not part of the contract — sort entries before comparing.
      // `string | undefined` because Node types this as `Dict<string>`; the polyfill's stricter
      // `Record<string, string>` is assignable to it, so one signature drives both.
      const normalise =
        (fn: (s: string) => Record<string, string | undefined>) => () =>
        Object.entries(fn(input)).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0));

      const want = attempt(normalise(nodeUtil.parseEnv));
      const got = attempt(normalise(parseEnv));

      /*
       * ⚠️ THE ONE DOCUMENTED DEVIATION, excluded NARROWLY and never with a blanket "ignore
       * mismatches". Node's parser leaks state across lines: after a COMMENT line, a following
       * `\t#K=v` is read as the KEY `#K` rather than as another comment (verified: real Node
       * returns `{'#K':'v'}` for `"#c\n #K=v"`). We deliberately do not reproduce that — see the
       * `parseEnv` regression test above and the note in util.ts.
       *
       * The predicate is a key STARTING WITH `#` in NODE's output, which is the only way that
       * anomaly can manifest and cannot be produced by any input we agree on. Anything broader —
       * "skip inputs containing #" — would silence the ordinary comment handling too, which is a
       * large and genuinely tested part of this parser.
       */
      /*
       * ⚠️ Narrowed: a `#`-key in Node's output that WE DO NOT ALSO PRODUCE. The polyfill legitimately
       * emits `#`-keys of its own (e.g. after an `export ` prefix), and a bare "Node has a #-key"
       * predicate silently swallowed those as anomalies too — over-excluding is how a real mismatch
       * hides inside a carve-out written for something else.
       */
      const isNodeCommentStateLeak = (() => {
        if (want.threw || got.threw) return false;

        const nodeKeys = (JSON.parse(want.value) as Array<[string, string]>).map(([k]) => k);
        const ourKeys = new Set(
          (JSON.parse(got.value) as Array<[string, string]>).map(([k]) => k),
        );

        return nodeKeys.some((k) => k.startsWith("#") && !ourKeys.has(k));
      })();

      if (isNodeCommentStateLeak) {
        excludedStateLeaks++;
        continue;
      }

      if (!want.threw && want.value !== "[]") sawNonEmptyParse = true;
      if (!same(want, got)) {
        mismatches.push(
          `input ${show(input)}\n    got  ${describeOutcome(got)}\n    want ${describeOutcome(want)}`,
        );
      }
    }

    /*
     * ⚠️ ANTI-VACUITY — the single most important assertion in this block, and it comes FIRST.
     * A generator that silently produced `""` every time (one bad edit to `generate`) would report
     * 0 mismatches forever, and this suite's green would mean nothing at all.
     */
    expect(
      distinct.size,
      "generator produced too few distinct inputs — the parity score below is meaningless",
    ).toBeGreaterThan(500);
    expect(
      sawNonEmptyParse,
      "no generated input ever parsed to a non-empty object — the generator is not reaching real assignments",
    ).toBe(true);

    /*
     * 🔴 THE REACHABILITY CONTROL — the assertion that would have caught the atom-set defect.
     *
     * A distinct-input count only proves the corpus is VARIED. It cannot notice that an entire
     * class of input is unproducible, which is exactly how a green parity block coexisted with a
     * silent \n-expansion divergence. These assert that the specific sequences the parser branches
     * on were actually generated. If a future edit to ENV_ATOMS removes the letter `n`, this fails
     * loudly instead of the parity score quietly becoming meaningless.
     */
    expect(
      excludedStateLeaks,
      "the `#` cross-line state-leak exclusion never fired — it is DEAD CODE, so nothing proves the carve-out still describes real behaviour. An exclusion nobody exercises is an unchecked claim.",
    ).toBeGreaterThan(0);

    expect(
      sawLoneSurrogate,
      "no generated input contained a lone surrogate — Node normalises those to U+FFFD and RENAMES the key, so the parity score above proves nothing about it",
    ).toBe(true);

    expect(
      sawBackslashN,
      "no generated input contained a backslash followed by 'n' — the atom set cannot reach the \\n-expansion branch and the parity score above proves nothing about it",
    ).toBe(true);
    expect(
      sawTerminatedDoubleQuotedBackslashN,
      "no generated input contained \\n inside a CLOSED double-quoted value — the only shape Node expands, so the parity score above proves nothing about expansion",
    ).toBe(true);
    expect(
      sawOracleExpandANewline,
      "real Node never once expanded an escape into a newline across the whole corpus — the expansion branch was never executed by the oracle, so comparing against it is meaningless here",
    ).toBe(true);

    // Reported as {count, first} so a failure gives both the scale and diagnosable examples.
    expect({ count: mismatches.length, first: mismatches.slice(0, 5) }).toEqual({
      count: 0,
      first: [],
    });
  });

  it("agrees with real Node on randomized MIMEType input", () => {
    const random = makeRandom(0x5eed_2);
    const mismatches: string[] = [];
    const distinct = new Set<string>();
    let sawParsedType = false;
    /*
     * 🔴 REACHABILITY — see the ENV_ATOMS note. The previous MIME atom set contained none of the
     * characters `String.trim()` strips but Node rejects, so the constructor's `.trim()` could not
     * be caught here at any case count.
     */
    let sawTrimOnlyWhitespace = false;
    let sawTextAfterClosingQuote = false;
    let sawFoldedParameter = false;

    for (let i = 0; i < CASES; i++) {
      const input = generate(random, MIME_ATOMS, 10);
      distinct.add(input);

      // BOM, NBSP, form feed, vertical tab: whitespace to JS `trim()`, not to Node.
      if (/[\uFEFF\u00A0\f\v]/.test(input)) sawTrimOnlyWhitespace = true;

      // Text straight after a closing quote \u2014 Node skips ONE character and keeps parsing parameters.
      if (/"[^"]*"[^;"]/.test(input)) sawTextAfterClosingQuote = true;

      // An obs-fold between `;` and a parameter name \u2014 the shape that silently ate `boundary`.
      if (/;[ \t]*[\r\n][ \t]*[!#$%&'*+\-.^_`|~A-Za-z0-9]+=/.test(input)) {
        sawFoldedParameter = true;
      }

      // toString() folds essence + every parameter into one comparable string; type/subtype are
      // compared alongside it so a toString() that lost them both cannot pass.
      const summarise = (Ctor: typeof MIMEType) => () => {
        const m = new Ctor(input);
        return [m.type, m.subtype, m.toString()];
      };

      const want = attempt(summarise(nodeUtil.MIMEType as unknown as typeof MIMEType));
      const got = attempt(summarise(MIMEType));

      if (!want.threw) sawParsedType = true;
      if (!same(want, got)) {
        mismatches.push(
          `input ${show(input)}\n    got  ${describeOutcome(got)}\n    want ${describeOutcome(want)}`,
        );
      }
    }

    // ⚠️ ANTI-VACUITY. Most random MIME strings are invalid, so "both threw" is the common outcome:
    // without this, a generator emitting only garbage would score 100% parity while testing nothing
    // but the throw path.
    expect(
      distinct.size,
      "generator produced too few distinct inputs — the parity score below is meaningless",
    ).toBeGreaterThan(500);
    expect(
      sawParsedType,
      "no generated input ever parsed successfully — only the throw path is being compared",
    ).toBe(true);

    /*
     * 🔴 THE REACHABILITY CONTROL. Also guards the escaping hazard called out on MIME_ATOMS: if the
     * BOM/NBSP atoms are ever re-entered as literal backslash-u TEXT, they become ordinary ASCII,
     * this regex never matches, and the test fails rather than silently testing nothing.
     */
    /*
     * The repaired atom set immediately found a defect this block had never been able to reach:
     * MIMEType did not validate parameter VALUES. Node drops a parameter whose value contains any
     * code point outside {0x09, 0x20-0x7E, 0x80-0xFF} — `\v`, `\f`, NUL, DEL and BOM all cause a
     * drop, quoted or not — while the polyfill KEPT it and re-quoted it on `toString()`.
     *
     * FIXED (`isValidMimeParamValue`), and pinned by "drops a parameter whose VALUE has a code
     * point outside Node's allowed range" above. Recorded here because THIS control is the reason
     * it was findable at all: those characters only enter the corpus via the atoms this assertion
     * guards, and reverting them makes the whole class unreachable again while the parity score
     * still reads 0.
     */
    expect(
      sawFoldedParameter,
      "no generated input folded a parameter across a newline (`;\\r\\n name=v`) — the obs-fold shape that silently dropped `charset`/`boundary` is unreachable, so the parity score above proves nothing about it",
    ).toBe(true);

    expect(
      sawTextAfterClosingQuote,
      "no generated input had text immediately after a closing quote — the parameter Node keeps and a discard-to-`;` parser loses is unreachable, so the parity score above proves nothing about it",
    ).toBe(true);

    expect(
      sawTrimOnlyWhitespace,
      "no generated input contained BOM/NBSP/\\f/\\v — the characters JS trim() strips and Node rejects are unreachable, so the parity score above proves nothing about them",
    ).toBe(true);

    expect({ count: mismatches.length, first: mismatches.slice(0, 5) }).toEqual({
      count: 0,
      first: [],
    });
  });
});
