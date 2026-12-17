// The JobBox's spec, as the runner writes it from its record: one the job program's decoder (the
// protocol's `JobSpec`) takes, for every task, with each field where the Rust's `job_spec` puts it.
import { describe, expect, it } from "@effect/vitest";
import { JobSpec } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as J from "../src/job.ts";
import type * as R from "../src/runner.ts";
import * as Spec from "../src/spec.ts";
import { requestOf, TRUNK_SHA } from "./support/request.ts";

const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "head0",
  headRepoId: 42,
  headFullName: "o/r",
  headRef: "feat",
  maintainerCanModify: true,
  title: "Fix the lane",
  body: "It moves.",
};

const jobOf = (request: J.Request): R.Job => {
  const d = J.derive(request, pr);
  if (d._tag !== "Job") throw new Error(d.reason);
  return {
    request,
    digest: "d",
    attempt: 1,
    acceptedAt: 0,
    derived: d.job,
    runs: 1,
    checks: 0,
    phase: { _tag: "Accepting", leased: true },
  } as R.Job;
};
const specOf = (request: J.Request) =>
  Schema.decodeUnknownSync(JobSpec)(JSON.parse(Spec.jobSpecOf(jobOf(request))));

describe("the JobBox's spec", () => {
  it("is one the job program's decoder takes, for every task, with its task", () => {
    expect(specOf(requestOf("rebase")).task).toEqual({ type: "rebase" });
    expect(specOf(requestOf("fix")).task).toEqual({
      type: "fix_checks",
      failures: [{ name: "test", details: "1 test failed" }],
    });
    expect(specOf(requestOf("review")).task).toMatchObject({
      type: "review",
      answered: [],
      sent_back: [],
      since: Option.none(),
      reviewed: Option.none(),
      depth: "standard",
      max_turns: Option.some(100),
    });
    expect(specOf(requestOf("answer")).task).toMatchObject({
      type: "question",
      question: "why?",
      sent_back: false,
      finding: { title: "t", finding: "f" },
    });
  });

  it("puts each field where the Rust's job_spec does", () => {
    const below = "b".repeat(40);
    const spec = specOf(
      requestOf("fix", {
        base: "layer-1",
        upstream: below,
        update: "merge",
        settings: {
          provider: "openai",
          model: "gpt-5.5",
          effort: "high",
          verify: ["make test"],
          settingsUrl: "https://mergeloop.test/acme/settings",
        },
      }),
    );
    expect(spec).toMatchObject({
      repo: "o/r",
      clone_url: "https://github.com/o/r.git",
      token: "",
      head_ref: "refs/heads/feat",
      head_sha: "head0",
      trunk: "main",
      trunk_sha: TRUNK_SHA,
      base_ref: Option.some("layer-1"),
      upstream: Option.some(below),
      pr_title: "Fix the lane",
      pr_body: "It moves.",
      verify: ["make test"],
      leave_conflicts: false,
      update: "merge",
      resolver: {
        provider: "openai",
        model: "gpt-5.5",
        effort: "high",
        timeout_secs: Spec.RESOLVER_TIMEOUT_SECS,
        max_turns: Spec.RESOLVER_MAX_TURNS,
        api: Option.none(),
        settings_url: Option.some("https://mergeloop.test/acme/settings"),
      },
    });
    expect([Spec.RESOLVER_TIMEOUT_SECS, Spec.RESOLVER_MAX_TURNS]).toEqual([900, 100]);
  });

  it("names a fork PR's head by its pull ref, and none of a PR with no layer below", () => {
    const spec = specOf(requestOf("rebase"));
    expect(spec.base_ref).toEqual(Option.none());
    expect(spec.upstream).toEqual(Option.none());
    const fork = J.derive(requestOf("rebase"), { ...pr, headRepoId: 43, headFullName: "f/r" });
    if (fork._tag !== "Job") throw new Error(fork.reason);
    const job = { ...jobOf(requestOf("rebase")), derived: fork.job };
    expect(JSON.parse(Spec.jobSpecOf(job)).head_ref).toBe("refs/pull/5/head");
  });

  it("is not written for a record whose PR is not read", () => {
    const { derived: _, ...unread } = jobOf(requestOf("fix"));
    expect(() => Spec.jobSpecOf(unread as R.Job)).toThrow("no spec before the PR is read");
  });
});
