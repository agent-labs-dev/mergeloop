// A change's evidence: the files it may not write, as the Rust's `unsafe_file` finds them
// (`unsafe.rust.jsonl`); what the review takes from its checkout; what running it on the head shows.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import { Review } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Evidence from "../src/evidence.ts";

const fixtures = new URL("./fixtures/", import.meta.url).pathname;

describe("the files evidence may not write", () => {
  it("are those the Rust's unsafe_file finds, for every list", () => {
    const lists = JSON.parse(readFileSync(join(fixtures, "unsafe.inputs.json"), "utf8")) as Array<
      Array<string>
    >;
    const rust = readFileSync(join(fixtures, "unsafe.rust.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "");
    expect(lists.map((l) => JSON.stringify(Evidence.unsafeFile(l) ?? null))).toEqual(rust);
  });
});

const finding = (f: Record<string, unknown>): Review.Finding =>
  Schema.decodeUnknownSync(Review.Finding)({
    title: "t",
    confidence: 80,
    lean: "change",
    finding: "f",
    ...f,
  });
const evidenceOf = (f: Review.Finding | undefined) =>
  Option.getOrUndefined(f?.evidence ?? Option.none());

/** A clone of the review repository at its PR, for `body`. */
const withReview = async (body: (wt: string, head: string) => Promise<void>) => {
  const repos = JSON.parse(readFileSync(join(fixtures, "git/repos.json"), "utf8")) as Record<
    string,
    Record<string, string>
  >;
  const head = repos.review?.pr as string;
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "evidence-")));
  try {
    execFileSync("git", ["clone", "-q", join(fixtures, "git/repos/review.bundle"), "repo"], {
      cwd: tmp,
    });
    const wt = join(tmp, "repo");
    execFileSync("git", ["checkout", "-q", "--detach", head], { cwd: wt });
    await body(wt, head);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

describe("what the review takes of a change's evidence", () => {
  it("is the patch of the files it names, and nothing of what the agent said the command did", async () => {
    await withReview(async (wt, head) => {
      writeFileSync(join(wt, "check.sh"), 'test "$(cat new.txt)" = fixed\n');
      const [f] = await Evidence.takePatches(head, wt, [
        finding({
          evidence: {
            command: "sh check.sh",
            files: ["check.sh", "missing.sh"],
            output: "the agent says it failed",
            failed: true,
          },
        }),
      ]);
      const e = evidenceOf(f);
      expect(e?.patch).toContain("+++ b/check.sh");
      expect([e?.output, e?.failed]).toEqual(["", false]);
    });
  });

  it("is nothing for a file it may not write, and says so; nothing for a finding not a change", async () => {
    await withReview(async (wt, head) => {
      // A change in the file each names, which a patch would take.
      writeFileSync(join(wt, "a.txt"), "changed by the agent\n");
      const [unsafe, fine, empty] = await Evidence.takePatches(head, wt, [
        finding({ evidence: { command: "true", files: [".github/x.yml"] } }),
        finding({ lean: "fine", evidence: { command: "true", files: ["a.txt"], output: "x" } }),
        finding({ evidence: { command: "  ", files: ["a.txt"] } }),
      ]);
      expect(evidenceOf(unsafe)).toMatchObject({
        patch: "",
        output: "MergeLoop does not run evidence that writes .github/x.yml.",
      });
      expect(evidenceOf(fine)).toMatchObject({ patch: "", output: "" });
      expect(evidenceOf(empty)?.patch).toBe("");
    });
  });

  it("is not taken past 16 MiB of patch, nor run, where the Rust takes it whole", async () => {
    await withReview(async (wt, head) => {
      writeFileSync(join(wt, "big.txt"), `${"x".repeat(1023)}\n`.repeat(16 * 1024 + 1));
      const taken = await Evidence.takePatches(head, wt, [
        finding({ evidence: { command: "touch ran.txt; exit 1", files: ["big.txt"] } }),
      ]);
      const refused = {
        patch: "",
        files: ["big.txt"],
        failed: false,
        output: "MergeLoop does not run evidence whose patch is past 16 MiB.",
      };
      expect(evidenceOf(taken[0])).toMatchObject(refused);
      const events: Array<string> = [];
      const [ran] = await Evidence.checkEvidence(head, wt, taken, (k, m) =>
        events.push(`${k} ${m}`),
      );
      expect(events).toEqual([]);
      expect(evidenceOf(ran)).toMatchObject(refused);
      expect(existsSync(join(wt, "ran.txt"))).toBe(false);
    });
  }, 60_000);
});

describe("a change's evidence, run on the head", () => {
  it("fails, passes, or never runs, with what it printed, and leaves the tree at the head", async () => {
    await withReview(async (wt, head) => {
      writeFileSync(join(wt, "check.sh"), 'echo checking; test "$(cat new.txt)" = fixed\n');
      const taken = await Evidence.takePatches(head, wt, [
        finding({ id: "f1", evidence: { command: "sh check.sh", files: ["check.sh"] } }),
        finding({ id: "f2", evidence: { command: "true", files: [] } }),
        finding({
          id: "f3",
          evidence: { command: "touch left.txt; no-such-command-here", files: [] },
        }),
        finding({ id: "f4", lean: "fine", evidence: { command: "false", files: [] } }),
      ]);
      const events: Array<string> = [];
      const ran = await Evidence.checkEvidence(head, wt, taken, (k, m) => events.push(`${k} ${m}`));
      expect(ran.map((f) => evidenceOf(f)?.failed)).toEqual([true, false, false, false]);
      expect(evidenceOf(ran[0])?.output).toContain("checking");
      expect(events).toEqual([
        "evidence f1: sh check.sh",
        "evidence f2: true",
        "evidence f3: touch left.txt; no-such-command-here",
      ]);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: wt }).toString()).toBe("");
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: wt }).toString().trim()).toBe(head);
    });
  });

  it("never ran when the shell could not find its command, and is not failed", async () => {
    await withReview(async (wt, head) => {
      const [f] = await Evidence.checkEvidence(
        head,
        wt,
        [finding({ evidence: { command: "no-such-command-here", files: [] } })],
        () => {},
      );
      expect(evidenceOf(f)?.failed).toBe(false);
      expect(evidenceOf(f)?.output).toContain("not found");
    });
  });

  it("timed out is not failed: a command that never ends may be stuck on the machine", async () => {
    await withReview(async (wt, head) => {
      const [f] = await Evidence.checkEvidence(
        head,
        wt,
        [finding({ evidence: { command: "sleep 30", files: [] } })],
        () => {},
        300,
      );
      expect(evidenceOf(f)).toMatchObject({
        failed: false,
        output: "`sleep 30` timed out after 0.3s",
      });
    });
  });

  it("is not run for a file it may not write, nor with no command", async () => {
    await withReview(async (wt, head) => {
      const events: Array<string> = [];
      const ran = await Evidence.checkEvidence(
        head,
        wt,
        [
          finding({
            id: "f1",
            evidence: { command: "touch ran1.txt; false", files: [".github/x"] },
          }),
          finding({ id: "f2", evidence: { command: " ", files: [] } }),
        ],
        (k, m) => events.push(`${k} ${m}`),
      );
      expect(events).toEqual([]);
      expect(ran.map((f) => evidenceOf(f)?.failed)).toEqual([false, false]);
      expect(existsSync(join(wt, "ran1.txt"))).toBe(false);
    });
  });

  it("is not run when its patch does not apply, and says why", async () => {
    await withReview(async (wt, head) => {
      const [f] = await Evidence.checkEvidence(
        head,
        wt,
        [finding({ evidence: { command: "true", files: ["a.txt"], patch: "not a patch\n" } })],
        () => {},
      );
      expect(evidenceOf(f)).toMatchObject({ patch: "", failed: false });
      expect(evidenceOf(f)?.output).toMatch(/^git apply: /);
    });
  });
});
