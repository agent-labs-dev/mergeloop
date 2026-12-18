// A stack layer over a layer below that moved: the job fetches what it goes onto from the restack
// ref, the layer below's branch pinned at `base_sha`, and its head, each at the commit its spec
// names, with `upstream` an ancestor of `base_sha`, by the Publisher's rule (`Pins`), before any
// work; then it rebases the layer's own commits onto the layer below as rebased.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobSpec } from "@mergeloop/protocol";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as Job from "../src/job.ts";

const ID = ["-c", "user.name=t", "-c", "user.email=t@t"];
let tmp: string;
let repo: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "job-layer-")));
  repo = join(tmp, "repo");
  git(tmp, "init", "-q", "-b", "main", repo);
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd }).toString().trim();

/** A commit of `file` on `from`: its id. */
const commit = (from: string | null, message: string, file: string) => {
  if (from !== null) git(repo, "checkout", "-q", "--detach", from);
  writeFileSync(join(repo, file), `${message}\n`);
  git(repo, "add", file);
  git(repo, ...ID, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
};

/**
 * The trunk moved; layer 1 (`lower`) rebased onto it (`onto`, at its restack ref); layer 2 on
 * layer 1 as it was. The layer below's branch at `branch`: `lower`, or a fix after it.
 */
const stack = (fixed: boolean) => {
  const base = commit(null, "base", "a.txt");
  const trunk = commit(base, "trunk", "t.txt");
  const lower = commit(base, "layer 1", "one.txt");
  const onto = commit(trunk, "layer 1", "one.txt");
  const head = commit(lower, "layer 2", "two.txt");
  const branch = fixed ? commit(lower, "layer 1 fixed", "fix.txt") : lower;
  git(repo, "update-ref", "refs/heads/main", trunk);
  git(repo, "update-ref", "refs/heads/lower", branch);
  git(repo, "update-ref", "refs/heads/upper", head);
  git(repo, "update-ref", "refs/mergeloop/restack/0123abcd/1", onto);
  git(repo, "bundle", "create", "-q", join(tmp, "r.bundle"), "--all");
  return { base, lower, onto, head, branch };
};

const specOf = (s: ReturnType<typeof stack>, more: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(JobSpec)({
    repo: "o/r",
    clone_url: join(tmp, "r.bundle"),
    token: "",
    head_ref: "refs/heads/upper",
    head_sha: s.head,
    trunk: "main",
    trunk_sha: s.onto,
    base_ref: "lower",
    upstream: s.lower,
    onto_ref: "refs/mergeloop/restack/0123abcd/1",
    base_sha: s.branch,
    pr_title: "t",
    pr_body: "",
    verify: [],
    leave_conflicts: false,
    resolver: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "medium",
      timeout_secs: 60,
      max_turns: 5,
      api: null,
      settings_url: "https://mergeloop.test/acme/settings",
    },
    task: { type: "rebase" },
    update: "rebase",
    ...more,
  });

const outcomeOf = async (spec: JobSpec) => {
  const out = join(tmp, `out-${Math.random().toString(36).slice(2)}`);
  await Job.runTo(spec, out);
  return JSON.parse(readFileSync(join(out, "result.json"), "utf8")).outcome;
};

describe("a layer over a layer below that moved", () => {
  for (const fixed of [false, true])
    it(`fetches all three and rebases its own commits onto the layer below as rebased${fixed ? ", the layer below fixed since" : ""}`, async () => {
      const s = stack(fixed);
      const events: Parameters<typeof Job.run>[3] = [];
      const checkout = join(tmp, "checkout");
      await Job.run(specOf(s), checkout, tmp, events);
      expect(events.at(-1)?.kind).toBe("rebased");
      expect(git(checkout, "rev-parse", "refs/mergepatrol/onto")).toBe(s.onto);
      // Its one commit, on the layer below as rebased.
      expect(git(checkout, "rev-parse", "HEAD^")).toBe(s.onto);
      expect(git(checkout, "log", "-1", "--format=%s")).toBe("layer 2");
    });

  it("fails before the rebase where the layer below's branch moved since the request", async () => {
    const s = stack(true);
    expect(await outcomeOf(specOf(s, { base_sha: s.lower }))).toEqual({
      type: "failed",
      reason: `refs/heads/lower was fetched at ${s.branch}, not ${s.lower}`,
    });
  });

  it("fails before the rebase where its upstream is not below the layer below's pinned branch", async () => {
    const s = stack(false);
    const elsewhere = commit(s.base, "elsewhere", "e.txt");
    git(repo, "bundle", "create", "-q", join(tmp, "r.bundle"), "--all", elsewhere);
    expect(await outcomeOf(specOf(s, { upstream: elsewhere }))).toEqual({
      type: "failed",
      reason: `${elsewhere} is not on the layer below's branch at ${s.lower}`,
    });
  });

  it("fails before the rebase where what it goes onto is not at its restack ref", async () => {
    const s = stack(false);
    expect(await outcomeOf(specOf(s, { trunk_sha: s.lower }))).toMatchObject({
      type: "failed",
      reason: `refs/mergeloop/restack/0123abcd/1 was fetched at ${s.onto}, not ${s.lower}`,
    });
  });
});
