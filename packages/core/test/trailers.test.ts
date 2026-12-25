import { describe, expect, it } from "@effect/vitest";
import {
  AGENT_TRAILERS,
  fixedByAgent,
  fixesUsed,
  RECHECK_MESSAGE,
  UPDATED_BY,
} from "../src/trailers.ts";

describe("trailers", () => {
  it("theBudgetCountsTheAgentsFixesOnTopOfTheAuthorsLastCommit", () => {
    const fix = "Fix ci\n\nFixed-by: mergeloop, claude";
    const legacy = "Fix ci\n\nFixed-by: mergepatrol, claude";
    expect(fixesUsed([fix, RECHECK_MESSAGE, legacy, "the author's"])).toBe(2);
    expect(fixesUsed(["the author's", fix, fix])).toBe(0);
    const rewritten = `${RECHECK_MESSAGE}\n\nCo-authored-by: a <a@example.com>`;
    expect(fixesUsed([rewritten, fix])).toBe(1);
    expect(fixesUsed([])).toBe(0);
    const merged = `Merge main into pr\n\n${UPDATED_BY}`;
    expect(fixesUsed([merged, fix, "the author's"])).toBe(1);
  });

  // Not in the Rust suite: lines split as `str::lines` does, so a CRLF message's trailer line
  // equals `UPDATED_BY`, while a bare `\r` ends no line.
  it("readsLinesAsRustDoes", () => {
    const fix = "Fix ci\n\nFixed-by: mergeloop, claude";
    expect(fixesUsed([`Merge main\r\n\r\n${UPDATED_BY}\r\n`, fix])).toBe(1);
    expect(fixesUsed([`Merge main\r\n\r\n${UPDATED_BY} `, fix])).toBe(0);
    expect(fixesUsed([`Merge main\r${UPDATED_BY}`, fix])).toBe(0);
    expect(fixedByAgent("Fix\r\n\r\nFixed-by: mergeloop\r\n")).toBe(true);
    // The trailer opens its line: one inside a line is not the agent's.
    expect(fixedByAgent("Fix\n\n Fixed-by: mergeloop")).toBe(false);
    expect(fixedByAgent("")).toBe(false);
    // `fixes_used` reads the recheck message as a prefix of the whole message.
    expect(fixesUsed([`x${RECHECK_MESSAGE}`, fix])).toBe(0);
    expect(AGENT_TRAILERS).toEqual([
      "Fixed-by: mergeloop",
      "Resolved-by: mergeloop",
      "Fixed-by: mergepatrol",
      "Resolved-by: mergepatrol",
    ]);
  });
});
