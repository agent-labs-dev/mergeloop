// The queue run whole in local workerd: a signed webhook reaches the repository's object, which
// hands it to its queue; the queue's steps run there, in the alarm's own handler, as the
// workspace's row of the repository and the App the vault holds say, and against the queue's own
// fake GitHub and scripted sandbox served by this process (`dev/seams.ts`), each test's own, on a
// clock the test moves. Each stage is read from the queue's lanes as the route shows them.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { appendFileSync } from "node:fs";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import { sign } from "@mergeloop/webhooks";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpApiClient from "effect/http-api/HttpApiClient";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import Stack from "../../../alchemy.run.ts";
import type { State } from "../../../packages/queue/test/support/FakeGitHub.ts";
import { ServerDevApi } from "../src/DevApi.ts";
import { encode } from "../src/DevWire.ts";
import { RETRY_FIRST_MS } from "../src/Hosted.ts";
import { Fakes, type RepoFakes } from "./dev/seams.ts";

const fakes = new Fakes();
/** Each run's stages, as the route showed them, for whoever reads the run: `WHOLE_STAGES`. */
const record = (name: string, stages: ReadonlyArray<string>) => {
  const file = process.env.WHOLE_STAGES;
  if (file !== undefined && file !== "") appendFileSync(file, `${name}: ${stages.join(" -> ")}\n`);
};
process.env.MERGELOOP_DEV_SEAMS = await fakes.listen();

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});
const stack = beforeAll(deploy(Stack), { timeout: 300_000 });
afterAll(
  Effect.andThen(
    destroy(Stack),
    Effect.promise(() => fakes.close()),
  ),
);

const SECRET = "whole";
const INSTALLATION = 7;
/** How far each round moves the clock: past a job's polls and the label's quiet. */
const ROUND_MS = 31_000;
/** A key the App's client imports, as a real App's does; none of it reaches GitHub. */
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

const sleep = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));

interface Entry {
  readonly number: number;
  readonly state: string;
  readonly step: string | null;
}

/**
 * A dev stack, the App the vault holds (with `pem`), the workspace's row of repository `repoId`
 * (`o/r<id>`, on), and that repository's fakes as `setup` leaves them.
 */
const world = (repoId: number, setup: (s: State) => void, pem = KEY) =>
  Effect.gen(function* () {
    const { url } = yield* stack;
    yield* Test.getWhenReady(`${url}/api/health`);
    const api = yield* HttpApiClient.make(ServerDevApi, { baseUrl: url });
    yield* api.dev.webhookSecret({ payload: { secret: SECRET, pem } });
    const name = `o/r${repoId}`;
    const params = { repo_id: repoId };
    yield* api.dev.record({ params, payload: { installation_id: INSTALLATION, name } });
    const f = fakes.of(repoId, setup);
    let delivery = 0;

    /** A delivery as GitHub signs it, `body` its payload. */
    const deliver = (event: string, body: Uint8Array, id: string) =>
      Effect.gen(function* () {
        const res = yield* HttpClient.post(`${url}/webhooks/github`, {
          headers: {
            "content-type": "application/json",
            "x-github-event": event,
            "x-github-delivery": id,
            "x-hub-signature-256": yield* sign(Redacted.make(SECRET), body),
          },
          body: HttpBody.uint8Array(body, "application/json"),
        });
        expect(res.status).toBe(204);
      });

    /** A signed `pull_request` delivery of `action` on PR `n`, as GitHub sends it: its body. */
    const pullRequest = (
      action: string,
      n: number,
      extra: Record<string, unknown> = {},
      id?: string,
    ) =>
      Effect.gen(function* () {
        const pr = f.gh.state.pr(n);
        const body = new TextEncoder().encode(
          JSON.stringify({
            action,
            installation: { id: INSTALLATION },
            repository: { id: repoId, full_name: name, default_branch: "main" },
            pull_request: {
              number: n,
              state: "open",
              updated_at: new Date(f.now()).toISOString().replace(/\.\d+Z$/, "Z"),
              head: {
                sha: pr.headRefOid,
                repo: { full_name: pr.isCrossRepository ? "someone/r" : name },
              },
            },
            label: { name: "mergeloop" },
            ...extra,
          }),
        );
        yield* deliver("pull_request", body, id ?? `${repoId}-${++delivery}`);
        return body;
      });

    const lanes = Effect.map(
      api.dev.lanes({ params, query: { repo: name } }),
      (views) =>
        views as unknown as ReadonlyArray<{
          entries: ReadonlyArray<Entry>;
          unavailable?: string;
        }>,
    );
    /** What the route shows of PR `n`: its state and step, or where it went. */
    const stage = (n: number) =>
      Effect.map(lanes, (views) => {
        const e = views.flatMap((v) => v.entries).find((x) => x.number === n);
        if (e !== undefined) return e.step === null ? e.state : `${e.state}:${e.step}`;
        return f.gh.state.merged.includes(n) ? "merged" : "not queued";
      });
    const evict = api.dev.evict({ params });
    const advance = (ms: number) =>
      Effect.gen(function* () {
        f.skew += ms;
        yield* api.dev.advance({ params, payload: { ms } });
      });
    /** The object's activations that ran the rounds' alarms. */
    const activations = new Set<string>();
    let alarmsRun = 0;
    const alarms = () => alarmsRun;
    /**
     * Rounds until `done`: each the clock on, the alarm's handler run, the jobs' results handed
     * back, the stage of PR `n` the route showed read after each, kept once each in order. With
     * `evicting`, the object is evicted between every two of them.
     */
    const until = (
      n: number,
      done: (stage: string) => boolean,
      options: { readonly evicting?: boolean; readonly rounds?: number } = {},
    ) =>
      Effect.gen(function* () {
        const seen: Array<string> = [];
        activations.clear();
        alarmsRun = 0;
        const look = Effect.gen(function* () {
          const s = yield* stage(n);
          if (seen.at(-1) !== s) seen.push(s);
          return done(s);
        });
        const between = options.evicting === true ? evict : Effect.void;
        if (yield* look) return seen;
        for (let i = 0; i < (options.rounds ?? 40); i++) {
          yield* advance(ROUND_MS);
          yield* between;
          activations.add((yield* api.dev.alarm({ params })).activation);
          alarmsRun += 1;
          if (yield* look) return seen;
          for (const c of f.due()) {
            yield* between;
            yield* api.dev.jobFinished({
              params,
              payload: { id: c.id, result: encode(c.result) as never },
            });
            if (yield* look) return seen;
          }
          yield* between;
        }
        return seen;
      });
    const set = (queue: "on" | "off", sandbox: "on" | "none") =>
      api.dev.set({ params, payload: { queue, sandbox } });
    const door = Effect.map(
      api.dev.door({ params }),
      (d) =>
        d as unknown as {
          repoId: string;
          alarmAt: number | null;
          forkHeads: ReadonlyArray<readonly [number, string, string]>;
          marks: { prs: ReadonlyArray<readonly [number, number]> };
        },
    );
    return {
      activations,
      advance,
      alarms,
      api,
      deliver,
      door,
      evict,
      f,
      lanes,
      name,
      params,
      pullRequest,
      set,
      stage,
      until,
      url,
    };
  });

const behindAStrictTrunk = (n: number) => (s: State) => {
  s.addPr(n);
  s.required = ["ci"];
  s.strict = true;
  s.behind.push(`pr-${n}-v0`);
};
const starts = (f: RepoFakes) => f.gh.log.filter(([name]) => name === "sandbox.start").length;
const merges = (f: RepoFakes) => f.gh.log.filter(([name]) => name === "merge").length;
const WRITES = ["merge", "addLabel", "removeLabel", "stickyComment", "setBody", "approve"];

test(
  "a labelled PR behind a strict trunk is rebased, checked and merged, each stage shown",
  Effect.gen(function* () {
    const w = yield* world(5101, behindAStrictTrunk(1));
    yield* w.pullRequest("labeled", 1);
    const stages = yield* w.until(1, (s) => s === "merged");
    record("a labelled PR", stages);
    // The checks' wait shows only where a step waited a poll, as a read that failed for now
    // does: between the rebase and the merge, once, or not at all.
    expect([
      ["not queued", "active:rebasing", "merged"],
      ["not queued", "active:rebasing", "active:checks", "merged"],
    ]).toContainEqual(stages);
    expect(w.f.gh.state.merged).toEqual([1]);
    expect(starts(w.f)).toBe(1);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "a fork's labelling pins its head, and the fork merges at it",
  Effect.gen(function* () {
    const w = yield* world(5102, (s) => s.addForkPr(2));
    yield* w.pullRequest("labeled", 2);
    const stages = yield* w.until(2, (s) => s === "merged");
    record("a fork", stages);
    expect(stages.at(-1)).toBe("merged");
    expect(w.f.gh.state.merged).toEqual([2]);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "a stack labelled at its top merges whole",
  Effect.gen(function* () {
    const w = yield* world(5103, (s) => s.addStack(30, [3, 4], [4]));
    yield* w.pullRequest("labeled", 4);
    const stages = yield* w.until(4, (s) => s === "merged");
    record("a stack", stages);
    expect(stages.at(-1)).toBe("merged");
    expect([...w.f.gh.state.merged].sort()).toEqual([3, 4]);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "a PR unlabelled while its job runs leaves, and is never merged",
  Effect.gen(function* () {
    const w = yield* world(5104, behindAStrictTrunk(5));
    // The job runs long enough to be unlabelled mid-way.
    w.f.sandbox.delay = Duration.minutes(10);
    yield* w.pullRequest("labeled", 5);
    const before = yield* w.until(5, (s) => s === "active:rebasing");
    expect(before.at(-1)).toBe("active:rebasing");
    const pr = w.f.gh.state.pr(5);
    pr.labels = pr.labels.filter((l) => l !== "mergeloop");
    yield* w.pullRequest("unlabeled", 5);
    const after = yield* w.until(5, (s) => s === "not queued" || s === "merged", { rounds: 30 });
    record("an unlabelling mid-job", [
      ...before,
      ...after.slice(after[0] === before.at(-1) ? 1 : 0),
    ]);
    expect(after.at(-1)).toBe("not queued");
    expect(w.f.gh.state.merged).toEqual([]);
    expect(merges(w.f)).toBe(0);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "a webhook delivered twice is heard once, and its PR merges once",
  Effect.gen(function* () {
    const w = yield* world(5105, (s) => s.addPr(6));
    yield* w.pullRequest("labeled", 6, {}, "again-1");
    yield* w.pullRequest("labeled", 6, {}, "again-1");
    const stages = yield* w.until(6, (s) => s === "merged");
    // Redelivered once more after the merge: heard already, nothing runs again.
    yield* w.pullRequest("labeled", 6, {}, "again-1");
    yield* w.until(6, () => false, { rounds: 3 });
    record("a redelivered webhook", stages);
    expect(stages.at(-1)).toBe("merged");
    expect(merges(w.f)).toBe(1);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "evicted between every two steps, the queue still rebases and merges, once",
  Effect.gen(function* () {
    const w = yield* world(5106, behindAStrictTrunk(7));
    yield* w.pullRequest("labeled", 7);
    yield* w.evict;
    const stages = yield* w.until(7, (s) => s === "merged", { evicting: true });
    record("an eviction between every two steps", stages);
    // Each round's alarm ran in an activation of its own: the evictions happened.
    expect(w.activations.size).toBe(w.alarms());
    expect(w.alarms()).toBeGreaterThan(1);
    expect(stages.at(-1)).toBe("merged");
    expect(merges(w.f)).toBe(1);
    expect(starts(w.f)).toBe(1);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "with no sandbox, a PR that needs a job is told once and leaves; one that needs none merges",
  Effect.gen(function* () {
    const w = yield* world(5107, behindAStrictTrunk(8));
    yield* w.set("on", "none");
    yield* w.pullRequest("labeled", 8);
    const stages = yield* w.until(8, (s) => s === "not queued" || s === "merged", { rounds: 10 });
    yield* w.until(8, () => false, { rounds: 5 });
    record("no sandbox, a PR that needs a rebase", stages);
    const said =
      "Ejected: MergeLoop cannot yet run a job here: this deployment has no sandbox for one.";
    const comments = w.f.gh.writes("stickyComment").map((a) => String(a[1] ?? a[0]));
    expect(comments.filter((c) => c.includes(said)).length).toBe(1);
    expect(w.f.gh.state.merged).toEqual([]);
    expect(w.f.gh.state.pr(8).labels).toEqual(["mergeloop:failed"]);
    // The sandbox was never reached: the object refused the job itself.
    expect(starts(w.f)).toBe(0);

    const v = yield* world(5108, (s) => {
      s.addPr(9);
      s.required = ["ci"];
      s.behind.push("pr-9-v0");
    });
    yield* v.set("on", "none");
    yield* v.pullRequest("labeled", 9);
    const asIs = yield* v.until(9, (s) => s === "merged");
    record("no sandbox, a PR that merges as it is", asIs);
    expect(v.f.gh.state.merged).toEqual([9]);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "with the switch off, deliveries are taken and recorded, and nothing runs or writes",
  Effect.gen(function* () {
    const w = yield* world(5109, behindAStrictTrunk(10));
    yield* w.set("off", "on");
    yield* w.pullRequest("labeled", 10);
    const door = yield* w.door;
    const ran = yield* w.api.dev.alarm({ params: w.params });
    const stages = yield* w.until(10, () => false, { rounds: 5 });
    record("the switch off", stages);
    // Recorded: the repository held, the PR marked changed; and no alarm set.
    expect(door.repoId).toBe("5109");
    expect(door.marks.prs).toEqual([[10, 1]]);
    expect(door.alarmAt).toBe(null);
    expect(ran).toMatchObject({ outcome: "idle", ran: [] });
    expect(stages).toEqual(["not queued"]);
    expect(w.f.calls).toEqual([]);
    expect(w.f.gh.log).toEqual([]);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "the platform's own alarm runs the queue after a signed webhook, and none fires switched off",
  Effect.gen(function* () {
    const w = yield* world(5110, (s) => {
      s.addPr(11);
      s.required = ["ci"];
    });
    yield* w.pullRequest("labeled", 11);
    // No dev alarm: only the one the delivery set, as GitHub's webhook would leave it.
    let waited = 0;
    while (!w.f.calls.includes("github.snapshot") && waited < 20_000) {
      yield* sleep(250);
      waited += 250;
    }
    expect(w.f.calls).toContain("github.configFile");
    expect(w.f.calls).toContain("github.snapshot");
    record("a real alarm after a signed webhook", [`GitHub reached in ${waited} ms`]);

    const off = yield* world(5111, (s) => s.addPr(12));
    yield* off.set("off", "on");
    yield* off.pullRequest("labeled", 12);
    expect((yield* off.door).alarmAt).toBe(null);
    yield* sleep(3_000);
    expect(off.f.calls).toEqual([]);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "an App whose key does not import: no step runs, the alarm backs off, and the repo says so",
  Effect.gen(function* () {
    const w = yield* world(5112, (s) => s.addPr(13), "not a key");
    // The dev wake counts every alarm the object runs (`ticks`).
    yield* w.api.dev.wake({ params: w.params });
    yield* w.pullRequest("labeled", 13);
    const from = Date.now();
    yield* sleep(6_000);
    const status = yield* w.api.dev.queue({ params: w.params });
    record("a key that does not import", [
      `${status.ticks} alarms in ${Date.now() - from} ms`,
      `next in ${Math.round(((status.alarm_at ?? 0) - Date.now()) / 1000)} s`,
    ]);
    // Before: an alarm set in the past at once, a hundred a second; now one, then a minute.
    expect(status.ticks).toBeGreaterThanOrEqual(1);
    expect(status.ticks).toBeLessThanOrEqual(2);
    expect((status.alarm_at ?? 0) - Date.now()).toBeGreaterThan(RETRY_FIRST_MS - 10_000);
    expect(w.f.calls).toEqual([]);
    // Failing alarms in a row: the lanes route says the repo's queue keeps failing.
    for (let i = 0; i < 3; i++) {
      expect((yield* w.api.dev.alarm({ params: w.params })).outcome).toBe("failed");
    }
    const views = yield* w.lanes;
    expect(views.length).toBe(1);
    expect(views[0]?.unavailable).toMatch(
      /^its queue keeps failing, \d+ times since .*: the GitHub App's key does not import$/,
    );
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

// The reviewer's: an old labelling of a fork, delivered again under a new delivery id after a
// newer one, pins nothing; the fork merges at the head its newer labelling pinned.
test(
  "an old labelling of a fork redelivered under a new id after a newer one changes nothing",
  Effect.gen(function* () {
    const w = yield* world(5113, (s) => s.addForkPr(14));
    const old = yield* w.pullRequest("labeled", 14, {}, "old-labelling");
    yield* w.advance(40_000);
    const pr = w.f.gh.state.pr(14);
    pr.labels = pr.labels.filter((l) => l !== "mergeloop");
    yield* w.pullRequest("unlabeled", 14);
    w.f.gh.state.push(14, "pr-14-v1");
    yield* w.advance(40_000);
    pr.labels = [...pr.labels, "mergeloop"];
    yield* w.pullRequest("labeled", 14, {}, "new-labelling");
    yield* w.deliver("pull_request", old, "old-labelling-under-a-new-id");
    expect((yield* w.door).forkHeads).toEqual([[14, "mergeloop", "pr-14-v1"]]);
    const stages = yield* w.until(14, (s) => s === "merged");
    record("an old fork labelling redelivered under a new id", stages);
    expect(stages.at(-1)).toBe("merged");
    expect(w.f.gh.state.merged).toEqual([14]);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

// The reviewer's: the switch turned on after deliveries recorded while off. The start run starts
// the repo's queue, which merges the fork at the head pinned while off, and writes nothing to a
// PR a person merged meanwhile.
test(
  "turned on after deliveries recorded while off, the start run starts what they recorded",
  Effect.gen(function* () {
    const w = yield* world(5114, (s) => {
      s.addForkPr(15);
      s.addPr(16);
    });
    yield* w.set("off", "on");
    yield* w.pullRequest("labeled", 15);
    yield* w.pullRequest("labeled", 16);
    w.f.gh.state.pr(16).state = "MERGED";
    yield* w.pullRequest("closed", 16);
    const off = yield* w.door;
    expect(off.alarmAt).toBe(null);
    expect(off.forkHeads).toEqual([[15, "mergeloop", "pr-15-v0"]]);
    expect(yield* w.api.dev.start({ params: w.params })).toBe("off");
    yield* w.set("on", "on");
    expect(yield* w.api.dev.start({ params: w.params })).toBe("started");
    expect((yield* w.door).alarmAt).not.toBe(null);
    // Started once: a second start finds its alarm.
    expect(yield* w.api.dev.start({ params: w.params })).toBe("armed");
    const stages = yield* w.until(15, (s) => s === "merged");
    record("the switch turned on after deliveries recorded while off", stages);
    expect(w.f.gh.state.merged).toContain(15);
    expect(w.f.gh.log.filter(([n, first]) => WRITES.includes(n) && first === 16)).toEqual([]);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

// What a busy alarm costs the runtime: the CPU workerd spends on the alarms of a repo with 30
// PRs labelled at once, as `ps` reads the process: the first, whose tick reads all 30 and queues
// them, and the next until five have merged. Recorded while the switch was off, so only these
// alarms run them. Local workerd, not Cloudflare's: a measure, set against the 30 s of CPU an
// invocation has by default.
test(
  "a busy repo's alarms' CPU, measured in local workerd",
  Effect.gen(function* () {
    const n = 30;
    const w = yield* world(5115, (s) => {
      for (let i = 1; i <= n; i++) s.addPr(100 + i);
      s.required = ["ci"];
      s.config = Option.some("version: 1\nbatch_size: 1\n");
    });
    yield* w.set("off", "on");
    for (let i = 1; i <= n; i++) yield* w.pullRequest("labeled", 100 + i);
    yield* w.set("on", "on");
    const pids = execFileSync("pgrep", ["-f", "workerd"]).toString().trim().split("\n");
    const cpu = () =>
      pids
        .map((pid) => {
          const [m, s] = execFileSync("ps", ["-o", "time=", "-p", pid])
            .toString()
            .trim()
            .split(":");
          return Number(m) * 60 + Number(s);
        })
        .reduce((a, b) => a + b, 0);
    const perAlarm: Array<number> = [];
    const outcomes: Array<string> = [];
    for (let round = 0; round < 40 && w.f.gh.state.merged.length < 5; round++) {
      yield* w.advance(ROUND_MS);
      const before = cpu();
      const ran = yield* w.api.dev.alarm({ params: w.params });
      perAlarm.push(cpu() - before);
      outcomes.push(`${ran.outcome}:${ran.ran.length}`);
      for (const c of w.f.due()) {
        yield* w.api.dev.jobFinished({
          params: w.params,
          payload: { id: c.id, result: encode(c.result) as never },
        });
      }
    }
    const most = Math.max(...perAlarm);
    record("a busy repo, 30 PRs", [
      `first alarm ${outcomes[0]} steps, ${(perAlarm[0] ?? 0).toFixed(2)} s of workerd CPU`,
      `${w.f.gh.state.merged.length} merged in ${perAlarm.length} alarms`,
      `${w.f.calls.length} calls to the fakes`,
      `at most ${most.toFixed(2)} s of workerd CPU an alarm`,
    ]);
    expect(outcomes[0]).toMatch(/^ran:[1-9]/);
    expect(most).toBeLessThan(30);
  }).pipe(Effect.scoped),
  { timeout: 300_000 },
);

test(
  "no call reaches another test's fakes",
  Effect.sync(() => {
    expect(fakes.strays).toEqual([]);
  }),
);
