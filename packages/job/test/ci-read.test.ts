// Reading the CI's workflows is one step with a budget: nothing it worked out once past a bound is
// used, it reads only what could hold a check, and a repo past a bound gets no CI checks, told why,
// as the Rust gets none from a workflow it cannot read: they are hints, never a reason to fail.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import type { JobEvent, JobSpec } from "@mergeloop/protocol";
import * as Budget from "../src/budget.ts";
import * as Job from "../src/job.ts";

const repo = (files: Record<string, string | Buffer>) => {
  const dir = mkdtempSync(join(tmpdir(), "ci-read-"));
  const at = join(dir, ".github/workflows");
  mkdirSync(at, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(at, name), text);
  return dir;
};
const WORKFLOW = "on: pull_request\njobs:\n  t:\n    steps:\n      - run: npm test\n";

describe("reading the CI's workflows", () => {
  const busy = (ms: number) => {
    const until = performance.now() + ms;
    while (performance.now() < until);
  };
  const outcome = (p: Promise<Array<string>>) =>
    p.then(
      (got) => got,
      (e: unknown) => e,
    );

  // Each runs past a 200 ms budget in a different last piece of work.
  it("gives nothing it worked out once past its time: a workflow's parse that gives it enough", async () => {
    const dir = repo({ "a.yml": WORKFLOW });
    try {
      const within = Budget.of("reading the CI's workflows", { ...Job.CI_READ, ms: 200 });
      // Enough commands that it would stop at `Ci.MAX` right after the parse.
      const slow = () => {
        busy(400);
        return ["a", "b", "c", "d", "e"];
      };
      const e = await outcome(Job.checksFromCi(dir, undefined, within, slow));
      expect(e).toBeInstanceOf(Budget.Spent);
      expect((e as Budget.Spent).bound).toBe("time");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives nothing it worked out once past its time: a listing that ends late", async () => {
    const dir = repo({});
    try {
      const within = Budget.of("reading the CI's workflows", { ...Job.CI_READ, ms: 200 });
      // Its one entry is listed in time, and no workflow, so nothing after it is read.
      function* late() {
        yield "notes.txt";
        busy(400);
      }
      const e = await outcome(Job.checksFromCi(dir, late, within));
      expect(e).toBeInstanceOf(Budget.Spent);
      expect((e as Budget.Spent).bound).toBe("time");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists a file that is no workflow, and does not read it", async () => {
    const files: Record<string, string | Buffer> = {
      "a.yml": WORKFLOW,
      "b.yaml": WORKFLOW.replace("npm test", "make"),
    };
    for (let i = 0; i < 17; i++) files[`t${i}.txt`] = Buffer.alloc(1024 * 1024, 97);
    const dir = repo(files);
    try {
      const within = Budget.of("reading the CI's workflows", Job.CI_READ);
      expect(await Job.checksFromCi(dir, undefined, within)).toEqual(["npm test", "make"]);
      expect(within.entries).toBe(19);
      // The names, and the two workflows: none of the 17 MiB of the rest.
      const names = "a.yml".length + "b.yaml".length + 10 * "t0.txt".length + 7 * "t10.txt".length;
      expect(within.bytes).toBe(names + 2 * Buffer.byteLength(WORKFLOW) - 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("past a bound, gives the agent no CI checks and says which bound, and what to do", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i <= Job.CI_READ.entries; i++) files[`w${i}.yml`] = WORKFLOW;
    const dir = repo(files);
    try {
      const events: Array<JobEvent> = [];
      const spec = { verify: [] } as unknown as JobSpec;
      expect(await Job.checksFor(spec, dir, events)).toEqual({ _tag: "None" });
      expect(events.map((e) => [e.kind, e.message])).toEqual([
        [
          "verify",
          `the repo sets no verify commands, and its CI's checks were not read: .github/workflows holds past ${Job.CI_READ.entries} entries. Set verify to name the checks to run.`,
        ],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
