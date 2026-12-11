// The one reader of what a job hands back, and of the review in an agent's reply: JSON as
// serde_json reads it, in one pass, every limit enforced as its token is read.
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "@effect/vitest";
import * as Result from "effect/Result";
import * as Json from "../src/json.ts";
import { bounded, MAX_MARKER_VALUE } from "../src/markers.ts";

const read = (text: string, limits: Partial<Json.Limits> = {}, shape: Json.Shape = Json.ANY) =>
  Json.read(text, { depth: 127, ...limits }, shape);
const refusal = (text: string, limits: Partial<Json.Limits> = {}, shape?: Json.Shape) => {
  const r = read(text, limits, shape);
  return Result.isFailure(r) ? r.failure._tag : "read";
};
const readValue = (text: string, limits: Partial<Json.Limits> = {}, shape?: Json.Shape) => {
  const r = read(text, limits, shape);
  if (Result.isFailure(r)) throw new Error(r.failure._tag);
  return r.success;
};

describe("the reader", () => {
  it("keeps an object's last key in its first place, reads a fraction, an exponent or -0 as a float", () => {
    const v = readValue('{"a":1,"b":[true,null,"x"],"f":[1.0,1e2,-0,7],"a":2}');
    expect(v).toEqual({ a: 2, b: [true, null, "x"], f: [Json.FLOAT, Json.FLOAT, Json.FLOAT, 7] });
    expect(Object.keys(v as object)).toEqual(["a", "b", "f"]);
  });

  it("a key that names a prototype is only a key", () => {
    const v = readValue('{"__proto__":{"x":1},"toString":2}') as Record<string, unknown>;
    expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
    expect(Object.hasOwn(v, "__proto__")).toBe(true);
    expect(v.toString).toBe(2);
  });

  it("refuses what serde_json does not read", () => {
    for (const text of [
      "",
      " ",
      "{} x",
      "{}{}",
      "/*c*/{}",
      "﻿{}",
      "{'a':1}",
      '{"a":1,}',
      "[1,]",
      '{"a"}',
      '{"a":}',
      "01",
      ".5",
      "1.",
      "+1",
      "-",
      "NaN",
      "True",
      '"a\tb"',
      '"\\x"',
      '"\\u12"',
      '"unterminated',
    ]) {
      expect(refusal(text), JSON.stringify(text)).toBe("NotJson");
    }
    // JSON, but not what serde_json reads: a lone surrogate.
    for (const text of [
      '"\\ud800"',
      '"\\udc00"',
      '"\\ud800a"',
      '"\\ud800\\u0041"',
      `"${"\ud800"}"`,
    ]) {
      expect(refusal(text), JSON.stringify(text)).toBe("Serde");
    }
    for (const text of [
      '"\\ud83d\\ude00"',
      '"\\b\\f\\n\\r\\t\\"\\\\\\/"',
      "-0",
      "1e400",
      '"é😀"',
      " [ ] ",
    ]) {
      expect(refusal(text), text).toBe("read");
    }
    expect(readValue('"a\\ud83d\\ude00b\\n"')).toBe("a😀b\n");
  });

  it("refuses a key or string past its bytes, and a NUL, as it reads them", () => {
    expect(refusal('{"abcd":1}', { stringMax: 4 })).toBe("read");
    expect(refusal('{"abcde":1}', { stringMax: 4 })).toBe("TooLong");
    expect(refusal('["é€"]', { stringMax: 5 })).toBe("read");
    expect(refusal('["é€a"]', { stringMax: 5 })).toBe("TooLong");
    expect(refusal('["\\u00e9\\u20ac"]', { stringMax: 5 })).toBe("read");
    expect(refusal('["😀"]', { stringMax: 3 })).toBe("TooLong");
    expect(refusal('["😀"]', { stringMax: 4 })).toBe("read");
    // A key given twice hides nothing: its second string is read, and refused.
    expect(refusal('{"a":"x","a":"toolong"}', { stringMax: 4 })).toBe("TooLong");
    expect(refusal('{"a\\u0000":1}', { noNul: true })).toBe("Nul");
    expect(refusal('["a\\u0000"]', { noNul: true })).toBe("Nul");
    expect(refusal('["a\\u0000"]')).toBe("read");
    // Refused at the limit, before the rest of the string is read.
    expect(refusal(`["${"a".repeat(10)}`, { stringMax: 4 })).toBe("TooLong");
  });

  it("keeps a string value only as far as it is kept, which keeps what keeping the whole would", () => {
    const keep = { bytes: MAX_MARKER_VALUE, keep: bounded };
    const pieces = ["a", "é", "€", "😀", "\\u0000", "\\n", "\\ud83d\\ude00", "\\u00e9"];
    for (let seed = 1; seed <= 300; seed++) {
      let s = seed;
      const next = () => {
        s = (s * 48_271) % 2_147_483_647;
        return s;
      };
      const n = MAX_MARKER_VALUE / 4 - 50 + (next() % 200);
      let body = "";
      for (let k = 0; k < n; k++) body += pieces[next() % pieces.length];
      const whole = readValue(`["${body}"]`) as Array<string>;
      const kept = readValue(`["${body}"]`, { kept: keep }) as Array<string>;
      expect(kept[0], `seed ${seed}`).toBe(bounded(whole[0] as string));
    }
    // No more is held than is kept, a character whole.
    const upTo = (bytes: number) => ({ kept: { bytes, keep: (x: string) => x } });
    expect(readValue('["abcdef"]', upTo(4))).toEqual(["abcd"]);
    expect(readValue('["ab\\ncd"]', upTo(4))).toEqual(["ab\nc"]);
    expect(readValue('["ab\\n\\ncd"]', upTo(3))).toEqual(["ab\n"]);
    expect(readValue('["a\u00e9€"]', upTo(4))).toEqual(["aé"]);
    expect(readValue('["a😀b"]', upTo(4))).toEqual(["a"]);
    expect(readValue('["a\\ud83d\\ude00b"]', upTo(4))).toEqual(["a"]);
    // Keys are kept whole.
    expect(
      Object.keys(readValue('{"abc":"abc"}', { kept: { bytes: 1, keep: (x) => x } }) as object),
    ).toEqual(["abc"]);
    // A large text and its reads: past the default timeout under load.
  }, 60_000);

  it("refuses nesting past its bound, and takes it up to the bound", () => {
    expect(refusal(`${"[".repeat(127)}${"]".repeat(127)}`)).toBe("read");
    expect(refusal(`${"[".repeat(128)}${"]".repeat(128)}`)).toBe("TooDeep");
    expect(refusal(`${"[".repeat(100_000)}`)).toBe("TooDeep");
  });

  it("refuses a number past a double's range when asked, or where the Rust buffers it", () => {
    expect(refusal("1e400")).toBe("read");
    expect(refusal("1e400", { finite: true })).toBe("Serde");
    expect(refusal(`1${"0".repeat(400)}`, { finite: true })).toBe("Serde");
    expect(refusal("-1e308", { finite: true })).toBe("read");
    const tagged: Json.Shape = {
      _tag: "Struct",
      fields: {
        o: { _tag: "Tagged", tag: "type", variants: { done: {} } },
        b: { _tag: "Buffered" },
        s: { _tag: "Struct", fields: { n: Json.ANY } },
      },
    };
    expect(refusal('{"o":{"type":"done","x":1e400}}', {}, tagged)).toBe("Serde");
    expect(refusal('{"o":{"type":"done","x":[{"y":-1e400}]}}', {}, tagged)).toBe("Serde");
    expect(refusal('{"b":1e400}', {}, tagged)).toBe("Serde");
    expect(refusal('{"b":[1e400]}', {}, tagged)).toBe("Serde");
    expect(refusal(`{"b":1${"0".repeat(400)}}`, {}, tagged)).toBe("Serde");
    // Read by a field, or ignored: the field's type says.
    expect(refusal('{"s":{"n":1e400},"other":1e400}', {}, tagged)).toBe("read");
  });
});

describe("a field twice", () => {
  const shape: Json.Shape = {
    _tag: "Struct",
    fields: {
      tagged: { _tag: "Tagged", tag: "type", variants: { one: { reason: Json.ANY }, unit: {} } },
      list: { _tag: "List", of: { _tag: "Struct", fields: { x: Json.ANY } } },
      toString: Json.ANY,
    },
  };
  const twice = (text: string) => {
    const r = read(text, {}, shape);
    if (Result.isSuccess(r)) return undefined;
    if (r.failure._tag !== "Twice") throw new Error(r.failure._tag);
    return r.failure.field;
  };

  it("is found where the shape names a field, at any depth, and only there", () => {
    expect(twice('{"list":[{"x":1},{"x":1,"x":2}]}')).toBe(".list[1].x");
    expect(twice('{"tagged":{"type":"one","reason":"a","reason":"b"}}')).toBe(".tagged.reason");
    // The tag read ahead: a variant's field given twice before its tag.
    expect(twice('{"tagged":{"reason":"a","reason":"b","type":"one"}}')).toBe(".tagged.reason");
    expect(twice('{"tagged":{"type":"one","type":"unit"}}')).toBe(".tagged.type");
    expect(
      twice(
        '{"tagged":{"x":"a\\"b,\\"type\\":\\"one","y":[{"type":"unit"}],"reason":1,"reason":2,"type":"one"}}',
      ),
    ).toBe(".tagged.reason");
    expect(twice('{"list":[],"list":[]}')).toBe(".list");
    expect(twice('{"toString":1,"toString":2}')).toBe(".toString");
    // Not a field: an unknown key, a unit variant's key, or anything inside what is read whole.
    expect(twice('{"other":1,"other":2,"list":[{"y":1,"y":2}]}')).toBeUndefined();
    expect(twice('{"tagged":{"type":"unit","reason":"a","reason":"b"}}')).toBeUndefined();
    expect(
      twice('{"tagged":{"type":"constructor","constructor":1,"constructor":2}}'),
    ).toBeUndefined();
    expect(twice('{"list":[{"x":{"a":1,"a":2}}]}')).toBeUndefined();
  });

  it("is the first in the text, and only once the whole text is JSON", () => {
    expect(twice('{"list":[{"x":1,"x":2}],"tagged":{"type":"one","type":"one"}}')).toBe(
      ".list[0].x",
    );
    expect(refusal('{"list":[],"list":[]', {}, shape)).toBe("NotJson");
  });
});

describe("utf8Bytes", () => {
  it("counts each character as UTF-8 does, a surrogate pair as four", () => {
    expect(Json.utf8Bytes("")).toBe(0);
    expect(Json.utf8Bytes("a")).toBe(1);
    expect(Json.utf8Bytes("é")).toBe(2);
    expect(Json.utf8Bytes("€")).toBe(3);
    expect(Json.utf8Bytes("😀")).toBe(4);
    expect(Json.utf8Bytes("a😀é€")).toBe(10);
    expect(Json.utf8Bytes("😀😀")).toBe(8);
  });
});

// Hostile inputs, each 2 MiB, as a mailbox may hand them over, read in a process held to
// a heap a Worker's would dwarf: what the reader holds is what its limits allow, not a multiple
// of the text.
describe("what the reader holds", () => {
  const probe = new URL("./fixtures/json-heap.ts", import.meta.url).pathname;
  for (const input of ["string", "array", "dupes", "deep-strings"]) {
    it(`reads 2 MiB of ${input} within a 24 MiB heap`, () => {
      const out = execFileSync(
        process.execPath,
        ["--expose-gc", "--max-old-space-size=24", probe, input],
        { encoding: "utf8", cwd: new URL("..", import.meta.url).pathname },
      );
      const { held } = JSON.parse(out) as { held: number };
      expect(held).toBeLessThan(20);
    });
  }
});
