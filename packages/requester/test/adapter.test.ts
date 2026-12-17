// The queue's sandbox over the job runner, for a job on one PR: what it asks the runner, what it
// answers at once, what it stops, and how it takes a delivered attempt back to the queue.
import { describe, expect, it } from "@effect/vitest";
import { RepoName, Trailers } from "@mergeloop/core";
import { GitHubFailed } from "@mergeloop/github";
import type { JobEvent } from "@mergeloop/protocol";
import type { JobResult, SandboxJob } from "@mergeloop/queue";
import { Runner } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import { type Deps, JOB_WAIT_MS, make, noKey, type Spent } from "../src/adapter.ts";
import { FIRST, names, requesterIdOf } from "../src/request.ts";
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
/** The queue job every test's job is, and its requests' ids at the runner. */
const ID = "R/main/1/1/0";
const RID = requesterIdOf(ID, FIRST);
const BEFORE_FIX = requesterIdOf(ID, { beforeFix: true, merge: false });
const MERGE = requesterIdOf(ID, { beforeFix: false, merge: true });
const RECHECK_COMMIT = "9".repeat(40);

/** The adapter over a fake runner, and what it did. */
const world = (
  o: {
    behind?: ReadonlyArray<string>;
    keyed?: boolean;
    moveFails?: boolean;
    messages?: ReadonlyArray<string>;
  } = {},
) => {
  const log: Array<string> = [];
  const runner = new FakeRunner(log);
  const jobs = new Map<string, { spec: SandboxJob; open: boolean }>();
  const finished: Array<[string, JobResult]> = [];
  const recorded: Array<[number, ReadonlyArray<JobEvent>, string]> = [];
  const spent: Array<Spent> = [];
  const titles: Array<string> = [];
  const parents = new Map<string, string>();
  const trees = new Map<string, string>();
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
      branchSha: (_, name) => Effect.sync(() => (name === "main" ? TRUNK_SHA : branch)),
      // A commit made here has its parent's tree; any other is a tree of its own.
      commitTree: (_, sha) =>
        Effect.sync(() => trees.get(sha) ?? `tree-of-${parents.get(sha) ?? sha}`),
      // From `base` to `head`: one commit when `head`'s parent is `base`, else two.
      commits: (_, base, head) =>
        Effect.sync(() =>
          Option.some(parents.get(head) === base ? [head] : ["0".repeat(40), head]),
        ),
      commitMessages: () => Effect.sync(() => o.messages ?? ["feat: x", Trailers.RECHECK_MESSAGE]),
    },
    gitData: {
      createCommit: (_, message, tree, ps) =>
        Effect.sync(() => {
          log.push(`commit ${message.split("\n")[0]} ${tree} ${ps.join(",")}`);
          parents.set(RECHECK_COMMIT, ps[0] ?? "");
          return RECHECK_COMMIT;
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
    job: (named) =>
      Effect.sync(() =>
        Option.fromNullishOr(
          [...jobs.entries()]
            .filter(([id]) => names(named, id))
            .map(([id, j]) => ({ id, ...j }))[0],
        ),
      ),
    finished: (id, result) =>
      Effect.sync(() => {
        log.push(`finished ${id}`);
        finished.push([id, result]);
        const j = jobs.get(id);
        if (j !== undefined) j.open = false;
      }),
    history: {
      record: (pr, events, key) =>
        Effect.sync(() => {
          log.push(`record ${key}`);
          recorded.push([pr, events, key]);
        }),
      spent: (s) =>
        Effect.sync(() => {
          log.push(`spent ${s.jobKey} ${s.attempt}`);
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
    /** The queue holds `job`, open, and asked the runner for it. */
    open: (job: SandboxJob) =>
      Effect.runPromise(
        Effect.andThen(
          Effect.sync(() => jobs.set(job.id, { spec: job, open: true })),
          adapter.sandbox.start(job),
        ),
      ),
    /** Another's commit, of a tree of its own, on the branch. */
    setBranch: (b: string) => (branch = b),
    /** The branch moves to our own re-check commit, as a try before this one did. */
    ownRecheck: (o: { parent?: string; tree?: string } = {}) => {
      parents.set(RECHECK_COMMIT, o.parent ?? HEAD);
      if (o.tree !== undefined) trees.set(RECHECK_COMMIT, o.tree);
      branch = RECHECK_COMMIT;
    },
  };
};

const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e);
const exitOf = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromiseExit(e);

describe("a job's start", () => {
  it("of a rebase behind its trunk asks the runner for it, onto the trunk's head, and a replay attaches to it", async () => {
    const w = world();
    const job = rebaseJob();
    expect(await w.open(job)).toBeUndefined();
    expect(await run(w.adapter.sandbox.start(job))).toBeUndefined();
    expect(w.runner.calls).toEqual([`start ${RID}`]);
    expect(w.runner.request(RID)).toMatchObject({
      task: "rebase",
      update: "either",
      trunkSha: TRUNK_SHA,
    });
  });

  it("of a rebase reads the trunk's head as GitHub has it now, not the one the queue read", async () => {
    const w = world();
    await w.open({ ...rebaseJob(), trunkSha: "1".repeat(40) });
    expect(w.runner.request(RID)).toMatchObject({ trunkSha: TRUNK_SHA });
  });

  it("the runner has not yet accepted: the queue starts it again, and attaches once it has", async () => {
    const w = world();
    w.runner.startsIn = "Accepting";
    await w.open(rebaseJob());
    for (const state of ["Accepting", "Leased"] as const) {
      w.runner.find(RID).state = state as never;
      const exit = await exitOf(w.adapter.sandbox.start(rebaseJob()));
      expect(Exit.isFailure(exit) && JSON.stringify(exit.cause)).toContain("SandboxError");
    }
    w.runner.find(RID).state = "Running:agent";
    expect(await run(w.adapter.sandbox.start(rebaseJob()))).toBeUndefined();
    expect(w.runner.calls).toEqual([`start ${RID}`]);
  });

  it("of a fix whose workspace has no key for its agent fails it at once, as the Rust's", async () => {
    const w = world({ keyed: false, behind: [] });
    expect(await w.open(fixJob())).toEqual({
      kind: "event",
      event: { kind: "FixFailed", reason: noKey("anthropic", "https://mergeloop.test/o/settings") },
    });
    expect(noKey("anthropic", "u")).toBe(
      "the workspace has no Anthropic API key for the agent: add one in the dashboard's settings, u",
    );
    expect(w.runner.calls).toEqual([]);
  });

  it("of a fix whose head moved is head moved, before the trunk or the key", async () => {
    const w = world({ keyed: false, behind: [`${BASE}..${HEAD}`] });
    w.setBranch("f".repeat(40));
    expect(await w.open(fixJob())).toEqual({ kind: "event", event: { kind: "HeadMoved" } });
    expect(w.runner.calls).toEqual([]);
  });

  it("of a fix of a PR behind its trunk is a rebase of the fix's head onto the trunk first, before the key", async () => {
    const w = world({ keyed: false, behind: [`${BASE}..${HEAD}`, ON_TRUNK] });
    expect(await w.open(fixJob({ prHead: "e".repeat(40) }))).toBeUndefined();
    expect(w.runner.calls).toEqual([`start ${BEFORE_FIX}`]);
    expect(w.runner.request(BEFORE_FIX)).toMatchObject({
      task: "rebase",
      agent: true,
      expectedHead: HEAD,
    });
  });

  it("of a fix on its base asks for the fix", async () => {
    const w = world({ behind: [ON_TRUNK] });
    await w.open(fixJob());
    expect(w.runner.calls).toEqual([`start ${RID}`]);
    expect(w.runner.request(RID)).toMatchObject({ task: "fix", trunkSha: BASE });
  });

  it("of a re-check commits the head's tree on it and moves the branch, with no runner job", async () => {
    const w = world();
    expect(await w.open(recheckJob())).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: RECHECK_COMMIT },
    });
    expect(w.log).toEqual([
      `commit ${Trailers.RECHECK_MESSAGE.split("\n")[0]} tree-of-${HEAD} ${HEAD}`,
      `move feature ${HEAD}->${RECHECK_COMMIT}`,
    ]);
    expect(w.runner.calls).toEqual([]);
  });

  it("of a re-check replayed after its move finds its own commit: no second commit, never head moved", async () => {
    const w = world();
    await w.open(recheckJob());
    expect(await run(w.adapter.sandbox.start(recheckJob()))).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: RECHECK_COMMIT },
    });
    expect(w.log.filter((l) => l.startsWith("commit"))).toHaveLength(1);
  });

  it("of a re-check whose move is refused, as an earlier try moved the branch, is that try's", async () => {
    const w = world({ moveFails: true });
    w.ownRecheck();
    expect(await w.open(recheckJob())).toEqual({
      kind: "event",
      event: { kind: "Fixed", head: RECHECK_COMMIT },
    });
  });

  it("of a re-check whose branch the author moved: head moved; a commit of the head's tree with another message is still theirs", async () => {
    const w = world();
    w.setBranch("f".repeat(40));
    expect(await w.open(recheckJob())).toEqual({ kind: "event", event: { kind: "HeadMoved" } });
    const theirs = [
      { messages: ["feat: x", "empty"] },
      { tree: "another tree" },
      // Of the head's tree, but on a commit after the head: not the one commit a re-check makes.
      { parent: "1".repeat(40), tree: `tree-of-${HEAD}` },
    ];
    for (const o of theirs) {
      const other = world({ messages: o.messages });
      other.ownRecheck(o);
      expect(await other.open(recheckJob())).toEqual({
        kind: "event",
        event: { kind: "HeadMoved" },
      });
    }
  });

  it("of a re-check whose move fails with the branch where it was is a failure", async () => {
    const w = world({ moveFails: true });
    expect(await w.open(recheckJob())).toMatchObject({
      kind: "error",
      reason: expect.stringContaining("publishing failed"),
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

  it("is waited for longer than the runner may take over it, twice, as a rebase may be asked again as a merge", () => {
    const w = world();
    expect(w.adapter.sandbox.waitsMs).toBe(JOB_WAIT_MS);
    expect(JOB_WAIT_MS).toBeGreaterThan(2 * Runner.JOB_CEILING_MS);
    expect(Runner.JOB_CEILING_MS).toBeGreaterThanOrEqual(
      Runner.BOOT_MS + Runner.RUN_MS + Runner.PUBLISH_MS + Runner.MOVE_MS,
    );
  });
});

describe("a job's cancel", () => {
  it("stops each request of the job the runner holds, by its digest, and never fails", async () => {
    const w = world({ behind: [`${BASE}..${HEAD}`, ON_TRUNK] });
    await w.open(fixJob());
    await run(w.adapter.sandbox.cancel(ID));
    expect(w.runner.calls.at(-1)).toBe(`cancel ${BEFORE_FIX}`);
    expect(w.runner.find(BEFORE_FIX).state).toBe("Stopping");
    await run(w.adapter.sandbox.cancel("R/main/9/9/9"));
  });
});

describe("a delivered attempt", () => {
  const events = [{ kind: "fix", message: "2 turns, by m at high effort" }];
  const done = { outcome: { type: "done" as const }, events };

  it("is recorded, its spend written under its queue job's key, told to the queue, then acked, in that order", async () => {
    const w = world({ behind: [ON_TRUNK] });
    const job = fixJob();
    await w.open(job);
    const metered = { amount: 1 };
    expect(await run(w.adapter.delivered(w.runner.delivery(RID, output(), done, metered)))).toBe(
      "taken",
    );
    expect(w.log).toEqual([
      `start ${RID}`,
      `record ${RID}:1`,
      `spent ${ID} 1`,
      `finished ${ID}`,
      `ack ${RID} 1`,
    ]);
    expect(w.finished).toEqual([[ID, { kind: "event", event: { kind: "Fixed", head: NEW } }]]);
    expect(w.spent).toEqual([
      { jobKey: ID, attempt: 1, pr: 1, task: "fix", effort: "medium", metered, events },
    ]);
  });

  it("with no meter writes no spend", async () => {
    const w = world();
    await w.open(rebaseJob());
    await run(w.adapter.delivered(w.runner.delivery(RID, output())));
    expect(w.spent).toEqual([]);
    expect(w.finished).toHaveLength(1);
  });

  it("of a rebase that may merge and ran out of time asks again as a merge, and tells the queue nothing yet", async () => {
    const w = world();
    await w.open(rebaseJob());
    const metered = { amount: 1 };
    await run(
      w.adapter.delivered(
        w.runner.delivery(RID, failure("DeadlineExceeded", "past 42 min"), null, metered),
      ),
    );
    expect(w.finished).toEqual([]);
    expect(w.recorded.at(-1)?.[1]).toEqual([
      { kind: "merging-base", message: "past 42 min: merging `main` in instead" },
    ]);
    expect(w.runner.request(MERGE)).toMatchObject({ update: "merge", trunkSha: TRUNK_SHA });
    // The merge's own attempt is the job's result; each attempt's spend, under the one key.
    await run(w.adapter.delivered(w.runner.delivery(MERGE, output(), null, metered)));
    expect(w.finished).toEqual([
      [ID, { kind: "event", event: { kind: "Rebased", head: NEW, base: TRUNK_SHA } }],
    ]);
    expect(w.spent.map((s) => [s.jobKey, s.attempt])).toEqual([
      [ID, 1],
      [ID, 3],
    ]);
  });

  it("of a fix that proposes a title sets it, and says so; one GitHub would not take fails the fix", async () => {
    const w = world({ behind: [ON_TRUNK] });
    const job = fixJob();
    const proposing = (title: string) =>
      w.runner.delivery(RID, failure("Unfinished"), unfinished("failed", `${RETITLED}${title}`), {
        amount: 1,
      });
    await w.open(job);
    await run(w.adapter.delivered(proposing("fix: a better title")));
    expect(w.titles).toEqual(["fix: a better title"]);
    expect(w.recorded.at(-1)?.[1]).toEqual([{ kind: "retitled", message: "fix: a better title" }]);
    expect(w.finished.at(-1)?.[1]).toEqual({ kind: "event", event: { kind: "Retitled" } });
    expect(w.spent.map((s) => s.jobKey)).toEqual([ID]);
    await w.open(job);
    await run(w.adapter.delivered(proposing("a\nb")));
    expect(w.titles).toHaveLength(1);
    expect(w.finished.at(-1)?.[1]).toMatchObject({ event: { kind: "FixFailed" } });
  });

  it("of a fix that proposes a title after the author pushed keeps their title: head moved", async () => {
    const w = world({ behind: [ON_TRUNK] });
    await w.open(fixJob());
    w.setBranch("f".repeat(40));
    await run(
      w.adapter.delivered(
        w.runner.delivery(RID, failure("Unfinished"), unfinished("failed", `${RETITLED}fix: t`)),
      ),
    );
    expect(w.titles).toEqual([]);
    expect(w.finished).toEqual([[ID, { kind: "event", event: { kind: "HeadMoved" } }]]);
  });

  it("not this requester's, installation's or repository's is left unacked for its own", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output());
    for (const who of [
      { requesterTag: "other" },
      { installationId: 8 },
      { repoId: 71 },
      { requesterId: "not/a/queue/id" },
    ]) {
      expect(await run(w.adapter.delivered({ ...d, who: { ...d.who, ...who } }))).toBe("not ours");
    }
    expect([w.finished, w.recorded, w.spent]).toEqual([[], [], []]);
    expect(w.runner.calls.filter((c) => c.startsWith("ack"))).toEqual([]);
  });

  it("of a job the queue no longer has is acked and nothing else", async () => {
    const w = world();
    await run(w.adapter.sandbox.start(rebaseJob()));
    expect(await run(w.adapter.delivered(w.runner.delivery(RID, output())))).toBe("taken");
    expect([w.finished, w.recorded, w.spent]).toEqual([[], [], []]);
    expect(w.runner.calls.at(-1)).toBe(`ack ${RID} 1`);
  });

  it("delivered twice is told to the queue once, and acked each time", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output());
    await run(w.adapter.delivered(d));
    await run(w.adapter.delivered(d));
    expect(w.finished).toHaveLength(1);
    expect(w.runner.calls.filter((c) => c.startsWith("ack"))).toEqual([
      `ack ${RID} 1`,
      `ack ${RID} 1`,
    ]);
  });

  it("delivered late, its queue job ended meanwhile, keeps its spend and changes nothing else", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, output(), null, { amount: 1 });
    // The queue ended the job, as at its deadline.
    const j = w.jobs.get(ID);
    if (j !== undefined) j.open = false;
    await run(w.adapter.delivered(d));
    expect(w.finished).toEqual([]);
    expect(w.spent.map((s) => s.jobKey)).toEqual([ID]);
    expect(w.runner.calls.at(-1)).toBe(`ack ${RID} 1`);
  });

  it("of an earlier attempt, once the runner holds a later one, changes nothing", async () => {
    const w = world();
    await w.open(rebaseJob());
    const first = w.runner.delivery(RID, failure("Lost", "lost"));
    // The runner began the job again, its attempt 2, before the first's delivery came.
    Object.assign(w.runner.find(RID), { attempt: 2, state: "Running:agent" });
    await run(w.adapter.delivered(first));
    expect(w.finished).toEqual([]);
    expect(w.runner.calls.at(-1)).toBe(`ack ${RID} 1`);
    await run(w.adapter.delivered(w.runner.delivery(RID, output())));
    expect(w.finished).toHaveLength(1);
  });

  it("of a rebase that ran out of time, delivered again after its merge was asked, asks nothing more", async () => {
    const w = world();
    await w.open(rebaseJob());
    const d = w.runner.delivery(RID, failure("DeadlineExceeded", "past 42 min"));
    await run(w.adapter.delivered(d));
    await run(w.adapter.delivered(d));
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([
      `start ${RID}`,
      `start ${MERGE}`,
    ]);
    // And the first's late success is not the job's: its merge is.
    await run(w.adapter.delivered({ ...d, ending: output() }));
    expect(w.finished).toEqual([]);
  });

  it("of a PR's earlier run, after it left and was queued again, is not the new run's", async () => {
    const w = world();
    await w.open(rebaseJob());
    const old = w.runner.delivery(RID, output());
    w.jobs.delete(ID);
    const again = { ...rebaseJob(), id: "R/main/1/2/0" };
    await w.open(again);
    await run(w.adapter.delivered(old));
    expect(w.finished).toEqual([]);
    await run(w.adapter.delivered(w.runner.delivery(requesterIdOf(again.id, FIRST), output())));
    expect(w.finished.map(([id]) => id)).toEqual([again.id]);
  });

  it("of a rebase that may not merge, its trunk taking rebases only, is not asked again as a merge", async () => {
    const w = world();
    await w.open({ ...rebaseJob(), mergeMethod: "rebase", mergeMethods: ["rebase"] });
    expect(w.runner.request(RID)).toMatchObject({ update: "rebase" });
    await run(w.adapter.delivered(w.runner.delivery(RID, failure("DeadlineExceeded", "late"))));
    expect(w.runner.calls.filter((c) => c.startsWith("start"))).toEqual([`start ${RID}`]);
    expect(w.finished).toHaveLength(1);
  });
});
