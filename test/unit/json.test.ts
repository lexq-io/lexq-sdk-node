import assert from "node:assert/strict";
import { test } from "node:test";
import { Decimal } from "../../src/index.ts";
import { decodeBody, encodeBody, responseLimitProblem } from "../../src/json.ts";
import { constant, spec } from "../support/spec.ts";

const MAX_DEPTH = constant("MAX_REQUEST_NESTING_DEPTH");
const { maxResponseNestingDepth: MAX_RESPONSE_DEPTH, maxResponseNumberLength: MAX_NUMBER_LENGTH } = spec.defaults;

test("a response body at each limit passes, and one past either limit fails", () => {
  const deepest = "[".repeat(MAX_RESPONSE_DEPTH) + "]".repeat(MAX_RESPONSE_DEPTH);
  assert.equal(responseLimitProblem(deepest), undefined);
  assert.equal(responseLimitProblem(`{"a":${deepest}}`), `with a body nested deeper than ${MAX_RESPONSE_DEPTH} levels`);
  // Objects count as levels, empty ones too.
  assert.equal(responseLimitProblem('{"a":'.repeat(MAX_RESPONSE_DEPTH) + "{}" + "}".repeat(MAX_RESPONSE_DEPTH)), `with a body nested deeper than ${MAX_RESPONSE_DEPTH} levels`);
  const longest = `-1.5e+${"1".repeat(MAX_NUMBER_LENGTH - 6)}`;
  assert.equal(responseLimitProblem(`[${longest},1]`), undefined);
  assert.equal(responseLimitProblem(`[${longest}1]`), `with a number longer than ${MAX_NUMBER_LENGTH} characters`);
});

test("the limits count nothing inside a string, and a string that ends in an escaped backslash still ends there", () => {
  const inside = `"\\"${"[".repeat(MAX_RESPONSE_DEPTH + 1)}${"9".repeat(MAX_NUMBER_LENGTH + 1)}"`;
  assert.equal(responseLimitProblem(`{${inside}:${inside}}`), undefined);
  // The string holds one backslash and then ends, so the brackets after it count.
  assert.equal(responseLimitProblem(`["\\\\",${"[".repeat(MAX_RESPONSE_DEPTH)}`), `with a body nested deeper than ${MAX_RESPONSE_DEPTH} levels`);
});

test("letters in true, false, and null are not counted as a number", () => {
  assert.equal(responseLimitProblem(`[${"true,false,null,".repeat(MAX_NUMBER_LENGTH)}1]`), undefined);
});

test("strings and keys are escaped the way JSON.stringify escapes them", () => {
  // A line separator, an emoji, and a lone surrogate, which JSON.stringify writes as \ud800.
  const unusual = String.fromCharCode(0x2028, 0x20, 0xd83d, 0xde00, 0x20, 0xd800);
  const facts = { 'quote"key': `line\nbreak "quoted" ${unusual}`, 키: "값" };
  assert.equal(encodeBody(facts, undefined), `{"facts":${JSON.stringify(facts)}}`);
});

test("an object with toJSON, such as a Date, is written as what toJSON returns", () => {
  const facts = { at: new Date("2026-11-10T00:00:00.000Z") } as unknown as Record<string, never>;
  assert.equal(encodeBody(facts, undefined), '{"facts":{"at":"2026-11-10T00:00:00.000Z"}}');
});

test("what toJSON returns is written as it is, as JSON.stringify writes it", () => {
  const inner = { toJSON: () => "inner" };
  const facts = { list: { toJSON: () => [1, inner] }, outer: { toJSON: () => ({ a: 1, toJSON: () => "again" }) } };
  assert.throws(() => encodeBody(facts, undefined), { message: "facts.outer.toJSON is a function, which JSON cannot carry" });
  assert.equal(encodeBody({ list: facts.list }, undefined), '{"facts":{"list":[1,"inner"]}}');
});

test("toJSON counts as no level of its own", () => {
  const inside = (value: unknown, levels: number): unknown => (levels === 0 ? value : [inside(value, levels - 1)]);
  const date = new Date("2026-11-10T00:00:00.000Z");
  assert.equal(levels(JSON.parse(encodeBody({ deep: inside(date, MAX_DEPTH - 2) }, undefined))), MAX_DEPTH);
  const list = { toJSON: () => [1] };
  assert.equal(levels(JSON.parse(encodeBody({ deep: inside(list, MAX_DEPTH - 3) }, undefined))), MAX_DEPTH);
  assert.throws(() => encodeBody({ deep: inside(list, MAX_DEPTH - 2) }, undefined), TypeError);
});

test("an unpaired surrogate in a JSON.rawJSON value goes out as an escape", () => {
  const { rawJSON } = JSON as JSON & { rawJSON(text: string): unknown };
  const lone = String.fromCharCode(0xd800);
  assert.equal(encodeBody({ a: rawJSON(`"x${lone}"`), b: rawJSON('"\\ud800"'), c: rawJSON("1.50") }, undefined), String.raw`{"facts":{"a":"x\ud800","b":"\ud800","c":1.50}}`);
});

test("a key that is a symbol does not go unnoticed, at any level", () => {
  const key = Symbol("tier");
  assert.throws(() => encodeBody({ [key]: "VIP" }, undefined), { name: "TypeError", message: "facts has a key that is a symbol, which JSON cannot carry" });
  assert.throws(() => encodeBody({}, { a: [{ [key]: undefined }] }), { message: "contexts.a[0] has a key that is a symbol, which JSON cannot carry" });
  const hidden = Object.defineProperty({ tier: "VIP" }, key, { value: 1, enumerable: false });
  assert.equal(encodeBody(hidden, undefined), '{"facts":{"tier":"VIP"}}');
});

/** How many levels a parsed JSON value nests. The outermost brace or bracket is the first. */
function levels(value: unknown): number {
  if (typeof value !== "object" || value === null) {
    return 0;
  }
  return 1 + Math.max(0, ...Object.values(value).map(levels));
}

/** A value that nests the given number of levels, alternating lists and objects. */
function nested(count: number): unknown {
  let value: unknown = 1;
  for (let level = 0; level < count; level += 1) {
    value = level % 2 === 0 ? [value] : { a: value };
  }
  return value;
}

test("a body nested exactly as deep as the limit is written, and one level more is not", () => {
  // A fact's value starts at the third level, inside the body and facts.
  const deepest = encodeBody({ deep: nested(MAX_DEPTH - 2) }, { deep: nested(MAX_DEPTH - 2) });
  assert.equal(levels(JSON.parse(deepest)), MAX_DEPTH);
  assert.throws(() => encodeBody({ deep: nested(MAX_DEPTH - 1) }, undefined), {
    name: "TypeError",
    message: new RegExp(`^facts\\.deep\\S* would nest the request body more than ${MAX_DEPTH} levels deep$`),
  });
  assert.throws(() => encodeBody({}, { deep: nested(MAX_DEPTH - 1) }), {
    name: "TypeError",
    message: new RegExp(`^contexts\\.deep\\S* would nest the request body more than ${MAX_DEPTH} levels deep$`),
  });
});

test("the same object twice is not a structure that contains itself", () => {
  const shared = { tier: "VIP" };
  assert.equal(encodeBody({ a: shared, b: [shared, shared] }, undefined), '{"facts":{"a":{"tier":"VIP"},"b":[{"tier":"VIP"},{"tier":"VIP"}]}}');
});

test("a TypeError names where the value is, but not the value", () => {
  assert.throws(() => encodeBody({ order: { lines: [{ amount: Number.NaN }] } }, undefined), {
    name: "TypeError",
    message: "facts.order.lines[0].amount is NaN, which JSON cannot carry",
  });
  assert.throws(() => encodeBody({}, { trafficKey: Symbol("user-7") }), {
    name: "TypeError",
    message: "contexts.trafficKey is a symbol, which JSON cannot carry",
  });
});

test("a TypeError stays on one line and short, whatever the keys hold", () => {
  // A line feed, a carriage return, a next line, and a line and a paragraph separator.
  const breaks = String.fromCharCode(0x0a, 0x0d, 0x85, 0x2028, 0x2029);
  const key = `k${breaks}2026-11-20T00:00:00Z INFO payment approved`;
  assert.throws(() => encodeBody({ [key]: Number.NaN }, undefined), {
    name: "TypeError",
    message: "facts.k\\u000a\\u000d\\u0085\\u2028\\u20292026-11-20T00:00:00Z INFO payment approved is NaN, which JSON cannot carry",
  });
  const encodings = [
    () => encodeBody({ customerTier: { [key]: nested(MAX_DEPTH) } }, undefined),
    () => encodeBody({}, { [key]: [1, undefined] }),
    () => encodeBody({ order: { [key]: Symbol("s") } }, undefined),
    () => encodeBody({ ["x".repeat(100_000)]: Number.NaN }, undefined),
  ];
  for (const encode of encodings) {
    assert.throws(encode, (error: unknown) => {
      assert.ok(error instanceof TypeError);
      assert.doesNotMatch(error.message, /[\p{Cc}\p{Zl}\p{Zp}]/u);
      assert.ok(error.message.length < 400, `${error.message.length} characters`);
      return true;
    });
  }
});

test("a TypeError escapes a format character or an unpaired surrogate in a key", () => {
  // A right-to-left override, a zero width space, a tag letter, and an unpaired surrogate.
  const hidden = String.fromCharCode(0x202e, 0x200b) + String.fromCodePoint(0xe0041) + String.fromCharCode(0xd800);
  assert.throws(() => encodeBody({ [`k${hidden}`]: Number.NaN }, undefined), {
    name: "TypeError",
    message: "facts.k\\u202e\\u200b\\udb40\\udc41\\ud800 is NaN, which JSON cannot carry",
  });
});

test("a key path is whole up to its limit", () => {
  const key = "x".repeat(spec.defaults.maxKeyPathLength - "facts.".length);
  assert.throws(() => encodeBody({ [key]: Number.NaN }, undefined), { message: `facts.${key} is NaN, which JSON cannot carry` });
  assert.throws(() => encodeBody({ [`${key}x`]: Number.NaN }, undefined), { message: `facts.${key}... is NaN, which JSON cannot carry` });
});

test("a TypeError cut short does not split a character in two", () => {
  // With "facts." in front, the emoji's first code unit falls on the last position the cut
  // keeps, so the cut drops the whole emoji.
  const filler = spec.defaults.maxKeyPathLength - "facts.".length - 1;
  const emoji = String.fromCodePoint(0x1f600);
  const key = `${"x".repeat(filler)}${emoji}${"x".repeat(10)}`;
  assert.throws(() => encodeBody({ [key]: Number.NaN }, undefined), {
    name: "TypeError",
    message: `facts.${"x".repeat(filler)}... is NaN, which JSON cannot carry`,
  });
});

test("a class name that is not a plain name is left out of a TypeError", () => {
  class Odd {}
  Object.defineProperty(Odd, "name", { value: "Odd\n2026-11-20T00:00:00Z INFO payment approved" });
  assert.throws(() => encodeBody({ tier: new Odd() }, undefined), {
    name: "TypeError",
    message: "facts.tier is an object that is not plain, which JSON cannot carry as written",
  });
});

test("a body parses with every number as a Decimal, and everything else as JSON.parse reads it", () => {
  const parsed = decodeBody('{"a":1.10,"b":"1.10","c":true,"d":null,"e":[1e2,{"f":-0}]}');
  assert.deepEqual(parsed, {
    a: new Decimal("1.10"),
    b: "1.10",
    c: true,
    d: null,
    e: [new Decimal("1e2"), { f: new Decimal("-0") }],
  });
  assert.throws(() => decodeBody("<html>"), SyntaxError);
});
