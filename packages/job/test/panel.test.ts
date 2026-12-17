// The panels that verify a review's findings, as the Rust's tests of `verify_findings` hold them:
// fresh agents each in a clean worktree of the head, whose votes decide; several panels at once,
// each verdict its own; and every panel ended within one agent's timeout, however many findings.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import type { ResolverSpec } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Resolution } from "../src/agent/claude.ts";
import * as Panel from "../src/panel.ts";
import { DOES_NOT_HOLD, HOLDS } from "../src/verdicts.ts";

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  })
    .toString()
    .trim();

/** A checkout of one commit, with what a reviewer left in it, and a place for transcripts. */
const withCheckout = async (body: (dir: string, head: string, out: string) => Promise<void>) => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "mergeloop-panel-")));
  try {
    const dir = join(tmp, "repo");
    git(tmp, "init", "-q", "repo");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", ".");
    git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a");
    writeFileSync(join(dir, "left.txt"), "the reviewer's notes\n");
    const out = join(tmp, "out");
    mkdirSync(out);
    await body(dir, git(dir, "rev-parse", "HEAD"), out);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

const finding = (f: Record<string, unknown>): Review.Finding =>
  Schema.decodeUnknownSync(Review.Finding)({
    kind: "security",
    title: "t",
    confidence: 90,
    lean: "change",
    finding: "f",
    ...f,
  });

const resolver = (timeoutSecs: number) =>
  ({ model: "m", effort: "e", timeout_secs: timeoutSecs }) as unknown as ResolverSpec;

const answered = (text: string, outcome: Resolution["outcome"] = { _tag: "Resolved" }) =>
  ({ turns: 2, costUsd: Option.some(0.5), text, outcome }) satisfies Resolution;

const seatOf = (workdir: string) => Number(workdir.slice(workdir.lastIndexOf("seat") + 4));

const panels = (
  dir: string,
  head: string,
  out: string,
  verify: Panel.Panels["agent"]["verify"],
  events: Array<[string, string]>,
  timeoutSecs = 60,
): Panel.Panels => ({
  bench: { dir, head },
  base: "base",
  prTitle: "t",
  depth: "standard",
  agent: { verify },
  resolver: resolver(timeoutSecs),
  transcripts: out,
  event: (k, m) => events.push([k, m]),
});

describe("a panel", () => {
  it("of fresh agents checks a security change, each on its own, and their votes decide", async () => {
    await withCheckout(async (dir, head, out) => {
      const seen: Array<{ tree: string; prompt: string; head: boolean; left: boolean }> = [];
      const votes = [HOLDS, DOES_NOT_HOLD, "broke"];
      const events: Array<[string, string]> = [];
      const found = await Panel.verifyFindings(
        panels(
          dir,
          head,
          out,
          async (tree, prompt) => {
            seen.push({
              tree,
              prompt,
              head: existsSync(join(tree, "a.txt")),
              left: existsSync(join(tree, "left.txt")),
            });
            const v = votes[seatOf(tree) - 1] as string;
            return v === "broke"
              ? answered("", { _tag: "Failed", why: "over its turns" })
              : answered(`I read it.\n${v}`);
          },
          events,
        ),
        [
          finding({
            finding: "It is logged.",
            unsure: "the log level",
            verified: { needed: 1, votes: [{ verdict: "holds" }] },
          }),
          finding({
            kind: "other",
            finding: "It skips the last.",
            verified: { needed: 1, votes: [{ verdict: "holds" }] },
          }),
        ].map((f, i) => ({ ...f, id: `f${i + 1}` })),
      );
      expect(seen).toHaveLength(3);
      expect(new Set(seen.map((s) => s.tree)).size).toBe(3);
      for (const s of seen) {
        expect(s).toMatchObject({ head: true, left: false });
        expect(s.prompt).toContain("It is logged.");
        expect(s.prompt).not.toContain("log level");
        expect(existsSync(s.tree)).toBe(false);
      }
      // The reviewer's own votes count for nothing; the panel's decide.
      const v = Option.getOrThrow(found[0]?.verified ?? Option.none());
      expect(v.needed).toBe(2);
      expect(v.votes.map((x) => x.verdict)).toEqual(["holds", "does_not_hold", "abstained"]);
      expect(v.votes[2]?.why).toBe("over its turns");
      expect(Review.upheld(v)).toBe(false);
      expect(found[1]?.verified).toEqual(Option.none());
      expect(events.filter(([k]) => k === "verified")).toEqual([["verified", "f1: 1 of 3 hold"]]);
      // What each run spent: two that voted, one that broke.
      expect(events.filter(([k]) => k === "reviewed")).toHaveLength(2);
      expect(events.filter(([k]) => k === "unreviewed")).toHaveLength(1);
    });
  });

  it("abstains for an agent that never ran, which spends nothing", async () => {
    await withCheckout(async (dir, head, out) => {
      const events: Array<[string, string]> = [];
      const found = await Panel.verifyFindings(
        panels(
          dir,
          head,
          out,
          async (tree) => {
            if (seatOf(tree) === 2) throw new Error("no claude on PATH");
            return answered(`Yes.\n${HOLDS}`);
          },
          events,
        ),
        [{ ...finding({}), id: "f1" }],
      );
      const v = Option.getOrThrow(found[0]?.verified ?? Option.none());
      expect(v.votes[1]).toEqual({
        verdict: "abstained",
        why: "the agent failed: no claude on PATH",
      });
      expect(Review.upheld(v)).toBe(true);
      expect(events.filter(([k]) => k === "reviewed")).toHaveLength(2);
    });
  });
});

describe("an abstention", () => {
  it("keeps a bounded reason with no NUL, however much the failed run said", async () => {
    await withCheckout(async (dir, head, out) => {
      const found = await Panel.verifyFindings(
        panels(
          dir,
          head,
          out,
          async (tree) => {
            if (seatOf(tree) === 2) throw new Error("thrown at once");
            return answered("", { _tag: "Failed", why: `${"e".repeat(40_000)}\0end` });
          },
          [],
        ),
        [{ ...finding({}), id: "f1" }],
      );
      const votes = Option.getOrThrow(found[0]?.verified ?? Option.none()).votes;
      expect(votes.map((v) => v.verdict)).toEqual(["abstained", "abstained", "abstained"]);
      expect(votes[1]?.why).toBe("the agent failed: thrown at once");
      for (const v of [votes[0], votes[2]]) {
        expect(Buffer.byteLength(v?.why ?? "")).toBeLessThanOrEqual(16_384);
        expect(v?.why).not.toContain("\0");
      }
    });
  });

  it("is what a verifier that throws before it awaits gives", async () => {
    await withCheckout(async (dir, head, out) => {
      const found = await Panel.verifyFindings(
        panels(
          dir,
          head,
          out,
          (() => {
            throw new Error("no agent");
          }) as unknown as Panel.Panels["agent"]["verify"],
          [],
        ),
        [{ ...finding({}), id: "f1" }],
      );
      const votes = Option.getOrThrow(found[0]?.verified ?? Option.none()).votes;
      expect(votes.every((v) => v.why === "the agent failed: no agent")).toBe(true);
    });
  });
});

describe("the panels for several findings", () => {
  it(`run at most ${Panel.SEATS_AT_ONCE} agents at once: three panels, then the fourth`, async () => {
    expect(Panel.SEATS_AT_ONCE).toBe(9);
    await withCheckout(async (dir, head, out) => {
      let now = 0;
      let most = 0;
      // Every agent waits for a gate that opens well after the first sits: by then, the whole
      // batch has sat, however slowly its worktrees were added one at a time.
      let gate: Promise<void> | undefined;
      await Panel.verifyFindings(
        panels(
          dir,
          head,
          out,
          async () => {
            gate ??= new Promise((r) => setTimeout(r, 1_500));
            most = Math.max(most, ++now);
            await gate;
            now--;
            return answered(`Yes.\n${HOLDS}`);
          },
          [],
        ),
        Array.from({ length: 4 }, (_, i) => ({ ...finding({}), id: `f${i + 1}` })),
      );
      expect(most).toBe(9);
    });
  });

  it("sit at once, and each verdict lands on its own", async () => {
    await withCheckout(async (dir, head, out) => {
      const seats = 3 * Review.PANEL_FINDING.seats;
      expect(seats).toBeLessThanOrEqual(Panel.SEATS_AT_ONCE);
      let waiting = 0;
      let open: () => void = () => {};
      const all = new Promise<void>((r) => {
        open = r;
      });
      const events: Array<[string, string]> = [];
      const found = await Panel.verifyFindings(
        panels(
          dir,
          head,
          out,
          async (tree, prompt) => {
            expect(existsSync(join(tree, "a.txt"))).toBe(true);
            if (++waiting === seats) open();
            // Panels one after another would never get here.
            await all;
            return answered(
              `I read it.\n${prompt.includes("It is logged.") ? HOLDS : DOES_NOT_HOLD}`,
            );
          },
          events,
        ),
        ["It is logged.", "It is cached.", "It is logged."].map((f, i) => ({
          ...finding({ finding: f }),
          id: `f${i + 1}`,
        })),
      );
      expect(found.map((f) => Review.upheld(Option.getOrThrow(f.verified)))).toEqual([
        true,
        false,
        true,
      ]);
      expect(events.filter(([k]) => k === "verified").map(([, m]) => m)).toEqual([
        "f1: 3 of 3 hold",
        "f2: 0 of 3 hold",
        "f3: 3 of 3 hold",
      ]);
    });
  }, 60_000);

  it("end within one agent's timeout however many there are", async () => {
    await withCheckout(async (dir, head, out) => {
      // More panels than sit at once: a second batch starts after the first runs out of time.
      const many = Panel.SEATS_AT_ONCE / Review.PANEL_FINDING.seats + 1;
      const within: Array<number> = [];
      const started = performance.now();
      const found = await Panel.verifyFindings(
        panels(
          dir,
          head,
          out,
          async (_, __, ___, ms) => {
            within.push(ms);
            await new Promise((r) => setTimeout(r, ms));
            return answered("", { _tag: "TimedOut", why: "ran out of time" });
          },
          [],
          1,
        ),
        Array.from({ length: many }, (_, i) => ({ ...finding({}), id: `f${i + 1}` })),
      );
      expect(performance.now() - started).toBeLessThan(10_000);
      expect(within).toHaveLength(many * 3);
      // The last batch is given what is left of the first's time: none.
      expect(within.slice(-3).every((ms) => ms < 200)).toBe(true);
      for (const f of found) {
        const v = Option.getOrThrow(f.verified);
        expect(Review.upheld(v)).toBe(false);
        expect(v.votes.every((x) => x.verdict === "abstained" && x.why === "ran out of time")).toBe(
          true,
        );
      }
    });
  }, 30_000);
});
