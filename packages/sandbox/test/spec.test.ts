// The JobBox's spec, as the runner writes it from its record: one the job program's decoder (the
// protocol's `JobSpec`) takes, for every task, with each field where the Rust's `job_spec` puts it.
import { describe, expect, it } from "@effect/vitest";
import { JobSpec } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as J from "../src/job.ts";
import type * as R from "../src/runner.ts";
import * as Spec from "../src/spec.ts";
import { RESTACK, requestOf, TRUNK_SHA } from "../src/testing.ts";

const pr: J.Pr = {
  number: 5,
  baseRepoId: 42,
  baseFullName: "o/r",
  headSha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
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
/** An obviously fake token for the model proxy. */
const TOKEN = "fake-proxy-token";
const specOf = (request: J.Request, token: string | null = TOKEN) =>
  Schema.decodeUnknownSync(JobSpec)(JSON.parse(Spec.jobSpecOf(jobOf(request), token)));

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
          onPlan: false,
        },
      }),
    );
    expect(spec).toMatchObject({
      repo: "o/r",
      clone_url: "https://github.com/o/r.git",
      token: "",
      head_ref: "refs/heads/feat",
      head_sha: "a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0",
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
        api: Option.some({
          base_url: "http://models.mergeloop.internal/openai/v1",
          token: TOKEN,
          on_plan: false,
        }),
        settings_url: Option.some("https://mergeloop.test/acme/settings"),
      },
    });
    expect([Spec.RESOLVER_TIMEOUT_SECS, Spec.RESOLVER_MAX_TURNS]).toEqual([900, 100]);
  });

  it("gives an agent's job the model proxy, with the attempt's token, as the Rust's Api::base_url", () => {
    const apiOf = (settings: Partial<J.Settings>, token: string | null = TOKEN) =>
      specOf(requestOf("fix", { settings: { ...requestOf("fix").settings, ...settings } }), token)
        .resolver.api;
    const proxy = (base_url: string, on_plan = false) =>
      Option.some({ base_url, token: TOKEN, on_plan });
    expect(apiOf({ provider: "anthropic", model: "claude-opus-5-5" })).toEqual(
      proxy("http://models.mergeloop.internal/anthropic"),
    );
    expect(apiOf({ provider: "openai", model: "gpt-5.5" })).toEqual(
      proxy("http://models.mergeloop.internal/openai/v1"),
    );
    expect(apiOf({ provider: "openai", model: "gpt-5.5", onPlan: true })).toEqual(
      proxy("http://models.mergeloop.internal/openai/v1", true),
    );
    // OpenRouter's Anthropic models run in Claude Code, its others in Codex.
    expect(apiOf({ provider: "openrouter", model: "anthropic/claude-sonnet-5-5" })).toEqual(
      proxy("http://models.mergeloop.internal/anthropic"),
    );
    expect(apiOf({ provider: "openrouter", model: "openai/gpt-5.5" })).toEqual(
      proxy("http://models.mergeloop.internal/openai/v1"),
    );
    // No token, no API: the job then fails saying there is no key.
    expect(apiOf({}, null)).toEqual(Option.none());
  });

  it("gives no API to a job without an agent, a token or not", () => {
    const noAgent = specOf(requestOf("rebase", { agent: false }));
    expect(noAgent.resolver.api).toEqual(Option.none());
    const fork = J.derive(requestOf("rebase"), { ...pr, headRepoId: 43, headFullName: "f/r" });
    if (fork._tag !== "Job") throw new Error(fork.reason);
    const job = { ...jobOf(requestOf("rebase")), derived: fork.job };
    expect(JSON.parse(Spec.jobSpecOf(job, TOKEN)).resolver.api).toBeNull();
  });

  it("names a fork PR's head by its pull ref, and none of a PR with no layer below", () => {
    const spec = specOf(requestOf("rebase"));
    expect(spec.base_ref).toEqual(Option.none());
    expect(spec.upstream).toEqual(Option.none());
    expect([spec.onto_ref, spec.base_sha]).toEqual([Option.none(), Option.none()]);
    const fork = J.derive(requestOf("rebase"), { ...pr, headRepoId: 43, headFullName: "f/r" });
    if (fork._tag !== "Job") throw new Error(fork.reason);
    const job = { ...jobOf(requestOf("rebase")), derived: fork.job };
    expect(JSON.parse(Spec.jobSpecOf(job, null)).head_ref).toBe("refs/pull/5/head");
  });

  it("is not written for a record whose PR is not read", () => {
    const { derived: _, ...unread } = jobOf(requestOf("fix"));
    expect(() => Spec.jobSpecOf(unread as R.Job, null)).toThrow("no spec before the PR is read");
  });

  it("carries a review's and an answer's own as asked, not as the protocol's defaults", () => {
    const answered = {
      finding: { title: "a", confidence: 80, lean: "change", finding: "f" },
      answer: { call: "fine" },
      by: "ada",
    };
    const review = specOf(
      requestOf("review", {
        params: {
          answered: [answered],
          sent_back: [{ finding: answered.finding, reply: "no", resolved: true }],
          since: "5".repeat(40),
          reviewed: "6".repeat(40),
          depth: "deep",
          max_turns: 140,
        },
      } as Partial<J.Request>),
    ).task;
    expect(review).toMatchObject({
      type: "review",
      since: Option.some("5".repeat(40)),
      reviewed: Option.some("6".repeat(40)),
      depth: "deep",
      max_turns: Option.some(140),
    });
    expect((review as { answered: ReadonlyArray<unknown> }).answered).toHaveLength(1);
    expect((review as { sent_back: ReadonlyArray<{ reply: string }> }).sent_back[0]?.reply).toBe(
      "no",
    );
    const answer = specOf(
      requestOf("answer", {
        params: { finding: answered.finding, question: "why?", sent_back: true },
      } as Partial<J.Request>),
    ).task;
    expect(answer).toMatchObject({ type: "question", sent_back: true });
  });

  it("gives a fork's PR no settings page, as the Rust does, and none where none was asked", () => {
    const fork = J.derive(requestOf("rebase"), { ...pr, headRepoId: 43, headFullName: "f/r" });
    if (fork._tag !== "Job") throw new Error(fork.reason);
    const job = { ...jobOf(requestOf("rebase")), derived: fork.job };
    expect(JSON.parse(Spec.jobSpecOf(job, null)).resolver.settings_url).toBeNull();
    const none = requestOf("fix", {
      settings: { ...requestOf("fix").settings, settingsUrl: null },
    });
    expect(specOf(none).resolver.settings_url).toEqual(Option.none());
  });

  it("and the record each stay well under a row, at the worst case the bounds allow", () => {
    // Every text full of a character JSON writes as six bytes, the PR's title and body at their
    // bounds; a fix's details filling its request, and a review's places filling its parameters
    // once the spec fills their defaults in.
    const wide = (bytes: number) => "\u0001".repeat(bytes);
    const prOf = { ...pr, title: wide(J.TITLE_MAX), body: wide(J.BODY_MAX) };
    const fill = (request: J.Request) => {
      const d = J.derive(request, prOf);
      if (d._tag !== "Job") throw new Error(d.reason);
      return { ...jobOf(request), derived: d.job } as R.Job;
    };
    const failure = (n: number) => ({ name: "t", details: wide(n) });
    const k = 12;
    const fix = J.decodeRequest({
      ...requestOf("fix"),
      params: { failures: Array.from({ length: k }, () => failure(5_400)) },
    });
    if (fix._tag !== "Request") throw new Error(fix.reason);
    const place = { file: "x" };
    const big = {
      finding: {
        title: "t",
        confidence: 80,
        lean: "change",
        finding: "f",
        also_at: Array.from({ length: J.PLACES_MAX }, () => place),
        related: Array.from({ length: J.PLACES_MAX }, () => ({ file: "x", why: "" })),
        code: Array.from({ length: 75 }, () => ({ kind: "added", number: 1, text: "" })),
      },
      reply: "",
      resolved: false,
    };
    // As many such findings as the parameters take once filled in, then verify commands of the
    // six-byte character to fill what is left of the request's own bound.
    const base = requestOf("review") as Extract<J.Request, { task: "review" }>;
    const withFindings = (n: number, verify: ReadonlyArray<string> = []) => ({
      ...base,
      settings: { ...base.settings, verify },
      params: { ...base.params, sent_back: Array.from({ length: n }, () => big) },
    });
    let n = 0;
    while (n < J.EARLIER_MAX && J.decodeRequest(withFindings(n + 1))._tag === "Request") n++;
    const verify: Array<string> = [];
    const command = wide(Math.floor(J.COMMAND_MAX / 1));
    while (
      verify.length < J.VERIFY_MAX &&
      J.decodeRequest(withFindings(n, [...verify, command]))._tag === "Request"
    )
      verify.push(command);
    let last = J.COMMAND_MAX;
    while (last > 1 && J.decodeRequest(withFindings(n, [...verify, wide(last)]))._tag !== "Request")
      last = Math.floor(last / 2);
    if (verify.length < J.VERIFY_MAX) verify.push(wide(last));
    const review = J.decodeRequest(withFindings(n, verify));
    if (review._tag !== "Request") throw new Error(review.reason);
    expect(n).toBeGreaterThan(80);
    const rows: Array<[string, number]> = [];
    for (const [name, request] of [
      ["fix", fix.request],
      ["review", review.request],
    ] as const) {
      const job = fill(request);
      rows.push([`${name} record`, J.bytesOf(JSON.stringify(job))]);
      rows.push([`${name} spec`, J.bytesOf(Spec.jobSpecOf(job, TOKEN))]);
    }
    console.log(rows.map(([n, b]) => `${n}: ${b} bytes`).join("; "));
    for (const [name, bytes] of rows) expect(bytes, name).toBeLessThan(Spec.ROW_LIMIT * 0.75);
  });

  it("holds every text that becomes one argument by itself under an argument's limit", () => {
    // A verify command is `sh -c`'s one argument; a model, an effort and a settings page each one
    // option's value; a branch one refspec's half. The prompt is not here: the job program's.
    for (const [what, bytes] of [
      ["a verify command", J.COMMAND_MAX],
      ["a model", J.MODEL_MAX],
      ["an effort", J.EFFORT_MAX],
      ["a settings page", J.URL_MAX],
      ["a refspec of two branch names", 2 * 255 + "+refs/heads/:refs/remotes/origin/".length],
    ] as const)
      expect(bytes, what).toBeLessThan(Spec.ARG_LIMIT);
  });

  it("names a layer's restack ref for what it goes onto, and the commit its layer below's branch is pinned at", () => {
    const [H, F] = ["c".repeat(40), "f".repeat(40)];
    const spec = specOf(
      requestOf("rebase", { base: "layer-1", upstream: H, baseSha: F, ontoRef: RESTACK }),
    );
    expect(spec).toMatchObject({
      trunk_sha: TRUNK_SHA,
      base_ref: Option.some("layer-1"),
      upstream: Option.some(H),
      onto_ref: Option.some(RESTACK),
      base_sha: Option.some(F),
    });
  });
});
