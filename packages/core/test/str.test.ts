import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import {
  asciiLowercase,
  compareCodePoints,
  eqIgnoreAsciiCase,
  isWhitespace,
  lines,
  parseF64,
  parseU32,
  splitWhitespace,
  trim,
  trimEnd,
  trimStart,
  utf8,
  utf8Len,
} from "../src/str.ts";

describe("str", () => {
  it("whitespaceIsUnicodeWhiteSpace", () => {
    for (const c of ["\t", "\n", "\v", "\f", "\r", " ", "\u0085", " ", " "]) {
      expect(isWhitespace(c)).toBe(true);
    }
    for (const c of [" ", " ", " ", " ", " ", " ", "　"]) {
      expect(isWhitespace(c)).toBe(true);
    }
    // U+FEFF and U+200B are not `White_Space`, though JavaScript's `trim` strips U+FEFF.
    for (const c of ["﻿", "​", "᠎", "a", "\0"]) expect(isWhitespace(c)).toBe(false);
  });

  it("trimsRustsWhitespace", () => {
    expect(trim("\u0085 a b　\n")).toBe("a b");
    expect(trim("﻿a﻿")).toBe("﻿a﻿");
    expect(trimStart("  a  ")).toBe("a  ");
    expect(trimEnd("  a  ")).toBe("  a");
    expect(trim(" \t ")).toBe("");
    expect(splitWhitespace(" a\u0085b  c ")).toEqual(["a", "b", "c"]);
    expect(splitWhitespace("a﻿b")).toEqual(["a﻿b"]);
    expect(splitWhitespace("")).toEqual([]);
  });

  it("splitsLinesAsRustDoes", () => {
    expect(lines("")).toEqual([]);
    expect(lines("\n")).toEqual([""]);
    expect(lines("a\nb\n")).toEqual(["a", "b"]);
    expect(lines("a\n\nb")).toEqual(["a", "", "b"]);
    expect(lines("a\r\nb\r\n")).toEqual(["a", "b"]);
    // A bare `\r` ends no line, and one at the very end stays.
    expect(lines("a\rb")).toEqual(["a\rb"]);
    expect(lines("a\r")).toEqual(["a\r"]);
    expect(lines("a\r\n\r\n")).toEqual(["a", ""]);
  });

  it("foldsOnlyAsciiCase", () => {
    expect(asciiLowercase("ABC Ä É")).toBe("abc Ä É");
    expect(eqIgnoreAsciiCase("Fix Ci", "fix CI")).toBe(true);
    expect(eqIgnoreAsciiCase("Ä", "ä")).toBe(false);
  });

  it("comparesByCodePoint", () => {
    expect(compareCodePoints("a", "b")).toBe(-1);
    expect(compareCodePoints("b", "a")).toBe(1);
    expect(compareCodePoints("a", "a")).toBe(0);
    expect(compareCodePoints("a", "ab")).toBe(-1);
    // U+FFFD before U+1F600, though its UTF-16 unit is greater than the surrogate's.
    expect(compareCodePoints("�", "😀")).toBe(-1);
    expect("�" < "😀").toBe(false);
  });

  it("measuresUtf8", () => {
    expect(utf8("aé€😀")).toEqual([0x61, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80]);
    // A lone surrogate is U+FFFD.
    expect(utf8("\ud800")).toEqual([0xef, 0xbf, 0xbd]);
    for (const s of ["", "aé€😀", "\ud800x"]) expect(utf8Len(s)).toBe(utf8(s).length);
  });

  it("parsesU32AsRustDoes", () => {
    expect(parseU32("0")).toEqual(Option.some(0));
    expect(parseU32("+42")).toEqual(Option.some(42));
    expect(parseU32("007")).toEqual(Option.some(7));
    expect(parseU32("4294967295")).toEqual(Option.some(4_294_967_295));
    for (const s of ["", "+", "-1", "-0", "4294967296", " 1", "1 ", "1.0", "0x1", "1e3", "١"]) {
      expect(parseU32(s)).toEqual(Option.none());
    }
  });

  it("parsesF64AsRustDoes", () => {
    expect(parseF64("0.46")).toEqual(Option.some(0.46));
    expect(parseF64("1.")).toEqual(Option.some(1));
    expect(parseF64(".5")).toEqual(Option.some(0.5));
    expect(parseF64("-2.5E-1")).toEqual(Option.some(-0.25));
    expect(parseF64("+inf")).toEqual(Option.some(Infinity));
    expect(parseF64("-Infinity")).toEqual(Option.some(-Infinity));
    expect(Option.map(parseF64("NaN"), Number.isNaN)).toEqual(Option.some(true));
    expect(parseF64("1e400")).toEqual(Option.some(Infinity));
    for (const s of ["", ".", "e5", " 1", "1 ", "0x10", "1_000", "infinit", "1e", "--1"]) {
      expect(parseF64(s)).toEqual(Option.none());
    }
  });
});
