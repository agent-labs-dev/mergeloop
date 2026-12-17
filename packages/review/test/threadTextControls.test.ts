import { describe, expect, it } from "vitest";
import { plainOutput } from "../src/ThreadText.ts";

describe("terminal control characters match Rust's vte 0.14.1", () => {
  // vte's ground_dispatch executes U+0000..U+001F and U+0080..U+009F,
  // and prints everything else. review.rs keeps only LF and TAB from execute.
  it("drops every C1 control from otherwise printable output", () => {
    const controls = Array.from({ length: 32 }, (_, i) => String.fromCodePoint(0x80 + i)).join("");
    expect(plainOutput(`before${controls}\t\nafter`)).toBe("before\t\nafter");
  });

  it("preserves DEL, which vte passes to print rather than execute", () => {
    expect(plainOutput("before\u007fafter")).toBe("before\u007fafter");
  });
});
