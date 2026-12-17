// The queue's sandbox over the job runner, for a job on one PR: what it asks the runner, what it
// answers at once, what it stops, and how it takes a delivered attempt back to the queue.
import { describe, expect, it } from "@effect/vitest";
import { RepoName, Trailers } from "@mergeloop/core";
import { GitHubFailed } from "@mergeloop/github";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { type Deps, make, noKey, type Spent } from "../src/adapter.ts";
import type { JobEvent } from "../src/contract.ts";
import { RETITLED } from "../src/result.ts";
import { FakeRunner } from "./fakeRunner.ts";
import {
  BASE,
  failure,
  fixJob,
  HEAD,
  NEW,
  output,
  PLACE,
  rebaseJob,
  recheckJob,
  TRUNK_SHA,
  unfinished,
} from "./support.ts";

const REPO = Option.getOrThrow(RepoName.parse("o/r"));
/** The PR behind its trunk: what `behind` answers by default. */
const ON_TRUNK = `${TRUNK_SHA}..${HEAD}`;

/** The adapter over a fake runner, and what it did. */
const world = (
  o: { behind?: ReadonlyArray<string>; keyed?: boolean; moveFails?: boolean } = {},
) => {
  const runner = new FakeRunner();
  const log: Array<string> = [];
  const jobs = new Map<string, SandboxJob>();
  const finished: Array<[string, JobResult]> = [];
  const recorded: Array<[number, ReadonlyArray<JobEvent>, string]> = [];
  const spent: Array<Spent> = [];
  const titles: Array<string> = [];
  let branch = HEAD;
  const deps: Deps = {
    place: PLACE,
    repo: REPO,
    repoNodeId: Effect.succeed("R_node"),
    runner: runner.port,
    github: {
      behind: (_, base, head) =>
        Effect.sync(() => (o.behind ?? [ON_TRUNK]).includes(`${base}..${head}`)),
      branchRules: () =>
        Effect.succeed({
          checks: [],
          strict: false,
          mergeMethods: ["squash", "merge", "rebase"],
        } as never),
      branchSha: () => Effect.sync(() => branch),
      commitTree: (_, sha) => Effect.succeed(`tree-of-${sha}`),
    },
    gitData: {
      createCommit: (_, message, tree, parents) =>
        Effect.sync(() => {
          log.push(`commit ${message.split("\n")[0]} ${tree} ${parents.join(",")}`);
          return NEW;
        }),
      forceUpdateBranch: (_, name, before, after) =>
        o.moveFails === true
          ? Effect.fail(new GitHubFailed({ reason: "refused" }))
          : Effect.sync(() => {
              log.push(`move ${name} ${before}->${after}`);
              branch = after;
            }),
      setTitle: (_, __, title) => Effect.sync(() => void titles.push(title)),
    },
    hasKey: () => Effect.succeed(o.keyed ?? true),
    job: (id) => Effect.succeed(Option.fromNullishOr(jobs.get(id))),
    finished: (id, result) =>
      Effect.sync(() => {
        log.push(`finished ${id}`);
        finished.push([id, result]);
      }),
    history: {
      record: (pr, events, key) =>
        Effect.sync(() => {
          log.push(`record ${key}`);
          recorded.push([pr, events, key]);
        }),
      spent: (s) =>
        Effect.sync(() => {
          log.push(`spent ${s.jobKey}`);
          spent.push(s);
        }),
    },
  };
  const adapter = make(deps);
  return {
    runner,
    adapter,
    jobs,
    finished,
    recorded,
    spent,
    titles,
    log,
    setBranch: (b: string) => (branch = b),
  };
};

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e);
const exitOf = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromiseExit(e);

describe("a job's start", () => {
  it("of a rebase behind its trunk asks the runner for it, and a replay attaches to it", async () => {
    const w = world();
    const job = rebaseJob();
    expect(await run(w.adapter.sandbox.start(job))).toBeUndefined();
    expect(await run(w.adapter.sandbox.start(job))).toBeUndefined();
    expect(w.runner.calls).toEqual(["start R/main/1/1/0"]);
    expect(w.runner.request("R/main/1/1/0")).toMatchObject({ task: "rebase", update: "either" });
  });

  it("of a rebase already on its trunk is answered at once: rebased, as it is", async () => {
    const w = world({ behind: [] });
    expect(await run(w.adapter.sandbox.start(rebaseJob()))).toEqual({
      kind: "event",
      event: { kind: "Rebased", head: HEAD, base: TRUNK_SHA },
    });
    expect(w.runner.calls).toEqual([]);
  });

  it("of a fix whose workspace has no key for its agent fails it at once, as the Rust's", async () => {
    const w = world({ keyed: false });
    expect(await run(w.adapter.sandbox.start(fixJob()))).toEqual({
      kind: "event",
      event: { kind: "FixFailed", reason: noKey("anthropic", "https://mergeloop.test/o/settings") },
    });
    expect(noKey("anthropic", "u")).toBe(
      "the workspace has no Anthropic API key for the agent: add one in the dashboard's settings, u",
    );
    expect(w.runner.calls).toEqual([]);
  });

  it("of a fix of a PR behind its trunk is a rebase onto the trunk first", async () => {
    const w = world({ behind: [`${BASE}..${HEAD}`, ON_TRUNK] });
    await run(w.adapter.sandbox.start(fixJob()));
    expect(w.runner.calls).toEqual(["start R/main/1/1/0~before-fix"]);
    expect(w.runner.request("R/main/1/1/0~before-fix")).toMatchObject({
      task: "rebase",
      agent: true,
    });
  });

  it("of a fix on its base asks for the fix", async () => {
    const w = world({ behind: [ON_TRUNK] });
    await run(w.adapter.sandbox.start(fixJob()));
    expect(w.runner.calls).toEqual(["start R/main/1/1/0"]);
    expect(w.runner.request("R/main/1/1/0")).toMatchObject({ task: "fix", trunkSha: BASE });
  });

  it("of a re-check commits the head's tree on it and moves the branch, with no runner job", async () => {
    const w = world();
    expect(await run(w.adapter.sandbox.start(recheckJob()))).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: NEW },
    });
    expect(w.log).toEqual([
      `commit ${Trailers.RECHECK_MESSAGE.split("\n")[0]} tree-of-${HEAD} ${HEAD}`,
      `move feature ${HEAD}->${NEW}`,
    ]);
    expect(w.runner.calls).toEqual([]);
  });

  it("of a re-check whose branch moved meanwhile: head moved", async () => {
    const w = world({ moveFails: true });
    w.setBranch("f".repeat(40));
    expect(await run(w.adapter.sandbox.start(recheckJob()))).toEqual({
      kind: "event",
      event: { kind: "HeadMoved" },
    });
  });

  it("of a stack's job, or a fork's rebase, is not ported: the PR leaves once, told why", async () => {
    const w = world();
    const stack = { ...rebaseJob(), stacked: true } as SandboxJob;
    for (const job of [stack, rebaseJob({ fork: true })]) {
      const exit = await exitOf(w.adapter.sandbox.start(job));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("NotPorted");
    }
  });

  it("the runner refuses for now: the queue starts it again", async () => {
    const w = world();
    w.runner.refusing = "AtCapacity";
    const exit = await exitOf(w.adapter.sandbox.start(rebaseJob()));
    expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxError");
  });
});

describe("a job's cancel", () => {
  it("stops each request of the job the runner holds, by its digest, and never fails", async () => {
    const w = world({ behind: [`${BASE}..${HEAD}`, ON_TRUNK] });
    await run(w.adapter.sandbox.start(fixJob()));
    await run(w.adapter.sandbox.cancel("R/main/1/1/0"));
    expect(w.runner.calls.at(-1)).toBe("cancel R/main/1/1/0~before-fix");
    expect([...w.runner.held.values()][0]?.state).toBe("cancelled");
    await run(w.adapter.sandbox.cancel("never-started"));
  });
});

describe("a delivered attempt", () => {
  const events = [{ kind: "fix", message: "2 turns, by m at high effort" }];

  it("is recorded, its spend written, told to the queue, then acked, in that order", async () => {
    const w = world({ behind: [ON_TRUNK] });
    const job = fixJob();
    w.jobs.set(job.id, job);
    await run(w.adapter.sandbox.start(job));
    const metered = { amount: 1 };
    await run(
      w.adapter.delivered(
        w.runner.delivery(job.id, output(), { outcome: { kind: "done" }, events }, metered),
      ),
    );
    expect(w.log).toEqual(["record R/main/1/1/0:1", "spent R/main/1/1/0", "finished R/main/1/1/0"]);
    expect(w.runner.calls.at(-1)).toBe("ack R/main/1/1/0");
    expect(w.finished).toEqual([[job.id, { kind: "event", event: { kind: "Fixed", head: NEW } }]]);
    expect(w.spent).toEqual([
      {
        jobKey: job.id,
        attempt: 1,
        pr: 1,
        task: "fix",
        effort: w.spent[0]?.effort,
        metered,
        events,
      },
    ]);
  });

  it("with no meter writes no spend", async () => {
    const w = world();
    const job = rebaseJob();
    w.jobs.set(job.id, job);
    await run(w.adapter.sandbox.start(job));
    await run(w.adapter.delivered(w.runner.delivery(job.id, output())));
    expect(w.spent).toEqual([]);
    expect(w.finished).toHaveLength(1);
  });

  it("of a rebase that may merge and ran out of time asks again as a merge, and tells the queue nothing yet", async () => {
    const w = world();
    const job = rebaseJob();
    w.jobs.set(job.id, job);
    await run(w.adapter.sandbox.start(job));
    await run(
      w.adapter.delivered(w.runner.delivery(job.id, failure("DeadlineExceeded", "past 42 min"))),
    );
    expect(w.finished).toEqual([]);
    expect(w.recorded.at(-1)?.[1]).toEqual([
      { kind: "merging-base", message: "past 42 min: merging `main` in instead" },
    ]);
    expect(w.runner.request(`${job.id}~merge`)).toMatchObject({ update: "merge" });
    // The merge's own attempt is the job's result.
    await run(w.adapter.delivered(w.runner.delivery(`${job.id}~merge`, output())));
    expect(w.finished).toEqual([
      [job.id, { kind: "event", event: { kind: "Rebased", head: NEW, base: TRUNK_SHA } }],
    ]);
  });

  it("of a fix that proposes a title sets it, and says so; one GitHub would not take fails the fix", async () => {
    const w = world({ behind: [ON_TRUNK] });
    const job = fixJob();
    w.jobs.set(job.id, job);
    await run(w.adapter.sandbox.start(job));
    const proposing = (title: string) =>
      w.runner.delivery(job.id, failure("Unfinished"), unfinished("failed", `${RETITLED}${title}`));
    await run(w.adapter.delivered(proposing("fix: a better title")));
    expect(w.titles).toEqual(["fix: a better title"]);
    expect(w.recorded.at(-1)?.[1]).toEqual([{ kind: "retitled", message: "fix: a better title" }]);
    expect(w.finished.at(-1)?.[1]).toEqual({ kind: "event", event: { kind: "Retitled" } });
    await run(w.adapter.delivered(proposing("a\nb")));
    expect(w.titles).toHaveLength(1);
    expect(w.finished.at(-1)?.[1]).toMatchObject({ event: { kind: "FixFailed" } });
  });

  it("of a job the queue no longer has, or not this requester's, is acked and nothing else", async () => {
    const w = world();
    const job = rebaseJob();
    await run(w.adapter.sandbox.start(job));
    await run(w.adapter.delivered(w.runner.delivery(job.id, output())));
    expect([w.finished, w.recorded, w.spent]).toEqual([[], [], []]);
    expect(w.runner.calls.at(-1)).toBe(`ack ${job.id}`);
  });
});
