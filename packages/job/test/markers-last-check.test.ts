// The marker check answers nothing once past its budget: its last check is after its last work,
// whether a file turns out missing, clean or with a marker.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Budget from "../src/budget.ts";
import * as Job from "../src/job.ts";

/** A budget whose time is up from its `n`th look at the clock on. */
const upAfter = (n: number) => {
  const b = Budget.of("the marker check", Job.MARKER_READ);
  const until = b.until;
  let looks = 0;
  Object.defineProperty(b, "until", { get: () => (++looks < n ? until : 0) });
  return b;
};

describe("the marker check", () => {
  for (const [what, file, text, looks] of [
    // Counted as an entry; then opened, and found missing.
    ["a missing file", "gone", undefined, 2],
    // Counted; read once, with a marker in it.
    ["a file with a marker", "m", "a\n<<<<<<< HEAD\n", 3],
    // Counted; read once, then its end, which is checked as it is read.
    ["a clean file", "c", "a\n", 3],
  ] as const)
    it(`answers nothing for ${what} once its time is up after its last read`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "markers-"));
      try {
        if (text !== undefined) writeFileSync(join(dir, file), text);
        const e = await Job.markersLeft(dir, [file], upAfter(looks)).then(
          (got) => got,
          (e: unknown) => e,
        );
        expect(e).toEqual(
          new Error(`conflict markers could not be checked in ${file}: past its time`),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

  it("answers nothing for no files once its budget is spent", async () => {
    const e = await Job.markersLeft(tmpdir(), [], upAfter(1)).then(
      (got) => got,
      (e: unknown) => e,
    );
    expect(e).toEqual(
      new Error("conflict markers could not be checked: past its time or its bounds"),
    );
    // Within it, no files have none.
    expect(await Job.markersLeft(tmpdir(), [])).toBeUndefined();
  });
});
