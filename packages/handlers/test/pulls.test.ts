// `queue_pull` and `dequeue_pull` (`crates/web/src/api.rs`): the labels each puts on and takes
// off as the caller, in order, what the queue is told, and what a failure half-way leaves.
import { describe, expect, it } from "@effect/vitest";
import type { V1 } from "@mergeloop/api";
import { Workspaces } from "@mergeloop/workspace";
import * as Effect from "effect/Effect";
import { degradedMessage, openOrWhy, queuedMessage } from "../src/pulls.ts";
import { MAX_RELABELED } from "../src/repoSettings.ts";
import { FakeGitHub, READ } from "./fakeGitHub.ts";
import { headersOf, TOKENS } from "./routes.ts";
import { known } from "./seed.ts";
import { type Answer, app, type Call, req } from "./support.ts";
import { seed } from "./walk.ts";

const USER_GITHUB = `ghu_${TOKENS.user}`;
const ADA = { login: "ada", type: "User" } as const;

/** A person's open PR #7, with `labels`. */
const withSeven = (labels: ReadonlyArray<string> = []) =>
  new FakeGitHub({
    pulls: [
      { number: 7, head: "feature", base: "main", title: "Seven", body: "", user: ADA, labels },
    ],
  });

const asUser = (method: string, path: string, body?: unknown) =>
  req(method, path, {
    headers: {
      ...headersOf("user"),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const QUEUE = "/api/w/1/repos/o/r/pulls/7/queue";

/**
 * #7 and the layers above it, `count` in all, of stack 100, each with `labels`; the caller's
 * token with `rights` if given.
 */
const stacked = (count: number, labels: ReadonlyArray<string> = [], rights?: typeof READ) =>
  new FakeGitHub({
    pulls: Array.from({ length: count }, (_, k) => ({
      number: 7 + k,
      head: `layer-${k}`,
      base: "main",
      title: `Layer ${k}`,
      body: "",
      user: ADA,
      labels,
      stack: 100,
    })),
    ...(rights === undefined ? {} : { rights: { [USER_GITHUB]: rights } }),
  });

/** The App's reads of a PR (`pullRequest`), by GraphQL. */
const prReads = (calls: ReadonlyArray<Call>) =>
  calls.filter((c) => c.path === "/graphql" && c.body.includes("pullRequest(number:")).length;

/** The label calls GitHub got, each with whether the caller's own token made it. */
const labelCalls = (calls: ReadonlyArray<Call>) =>
  calls
    .filter((c) => c.path.includes("/labels"))
    .map((c) => `${c.token === USER_GITHUB ? "user" : c.token} ${c.method} ${c.path}`);

const labelsOf = (repo: FakeGitHub) => [...(repo.pulls.find((p) => p.number === 7)?.labels ?? [])];

const json = (a: Answer) => JSON.parse(a.text) as { message: string; mergeloop: { state: string } };

describe("queue_pull", () => {
  it.effect("puts the labels on as the caller, then tells the repo's queue by its id", () => {
    const repo = withSeven();
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(asUser("PUT", QUEUE, { priority: true }));
        expect(res.status).toBe(200);
        expect(labelCalls(repo.calls)).toEqual(["user POST /repos/o/r/issues/7/labels"]);
        expect(labelsOf(repo)).toEqual(["mergeloop", "mergeloop:priority"]);
        expect(a.woken).toEqual(["1 o/r (501) #7"]);
        expect(json(res).mergeloop.state).toBe("on");
        expect(json(res).message).toBe("Queued, waiting to join the queue on its next tick.");
      }),
    );
  });

  it.effect("with priority false, takes the priority label off first, then the trigger on", () => {
    const repo = withSeven(["mergeloop:priority"]);
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(asUser("PUT", QUEUE, { priority: false }));
        expect(res.status).toBe(200);
        expect(labelCalls(repo.calls)).toEqual([
          "user DELETE /repos/o/r/issues/7/labels/mergeloop%3Apriority",
          "user POST /repos/o/r/issues/7/labels",
        ]);
        expect(labelsOf(repo)).toEqual(["mergeloop"]);
        // The PR, once for each change: as the Rust's.
        expect(a.woken).toEqual(["1 o/r (501) #7", "1 o/r (501) #7"]);
      }),
    );
  });

  it.effect("refuses a PR that is not open, 409, and changes no label", () => {
    const repo = withSeven();
    const seven = repo.pulls[0];
    if (seven !== undefined) seven.open = false;
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        const res = yield* a.fetch(asUser("PUT", QUEUE, {}));
        expect([res.status, res.text]).toEqual([409, "#7 is closed: there is nothing to queue."]);
        expect(labelCalls(repo.calls)).toEqual([]);
        expect(a.woken).toEqual([]);
      }),
    );
  });

  it.effect(
    "a label GitHub refuses fails it half-way: the labels off stay off, no queue told",
    () => {
      const repo = withSeven(["mergeloop:priority"]);
      repo.fault = (c) =>
        c.method === "POST" && c.path.endsWith("/issues/7/labels") ? [403, "", "{}"] : undefined;
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const res = yield* a.fetch(asUser("PUT", QUEUE, { priority: false }));
          expect(res.status).toBeGreaterThanOrEqual(400);
          expect(labelsOf(repo)).toEqual([]);
          expect(a.woken).toEqual([]);
        }),
      );
    },
  );

  it.effect("answers what it can when the PR's place cannot be read: its labels changed", () => {
    const repo = withSeven();
    const a = app({ repo, lanesDown: [501] });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(asUser("PUT", QUEUE, {}));
        expect(res.status).toBe(200);
        expect(json(res).message).toBe(
          "Queued. Live queue status is temporarily unavailable; check the queue.",
        );
        expect(a.woken).toEqual(["1 o/r (501) #7"]);
      }),
    );
  });
});

describe("queue_pull's message, read after the labels", () => {
  it.effect("carries the repo's hold and the key the agent lacks", () => {
    const repo = withSeven();
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        // The queue read it: private, its agent's rebase on Anthropic.
        yield* (yield* Workspaces).setRepoRead(1, 501, true, [
          { task: "rebase", provider: "anthropic" },
        ]);
        const res = yield* a.fetch(asUser("PUT", QUEUE, {}));
        expect(res.status).toBe(200);
        const view = JSON.parse(res.text) as {
          message: string;
          mergeloop: { hold: { message: string } | null; missing_key: { message: string } | null };
        };
        expect(view.mergeloop.hold).not.toBeNull();
        expect(view.mergeloop.missing_key).not.toBeNull();
        expect(view.message).toBe(
          `Queued, but it goes on hold: ${view.mergeloop.hold?.message}. Also, ${view.mergeloop.missing_key?.message}.`,
        );
      }),
    );
  });
});

describe("queue_pull on a stack", () => {
  it.effect("with priority false takes priority off every layer, reading the PR once", () => {
    const repo = stacked(3, ["mergeloop:priority"]);
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(asUser("PUT", QUEUE, { priority: false }));
        expect(res.status).toBe(200);
        expect(labelCalls(repo.calls)).toEqual([
          "user DELETE /repos/o/r/issues/7/labels/mergeloop%3Apriority",
          "user DELETE /repos/o/r/issues/8/labels/mergeloop%3Apriority",
          "user DELETE /repos/o/r/issues/9/labels/mergeloop%3Apriority",
          "user POST /repos/o/r/issues/7/labels",
        ]);
        expect(repo.pulls.map((p) => [p.number, [...p.labels]])).toEqual([
          [7, ["mergeloop"]],
          [8, []],
          [9, []],
        ]);
        expect(prReads(repo.calls)).toBe(1);
        // The PR, then each layer it changed, as the Rust's.
        expect(a.woken).toEqual(["#7", "#7", "#8", "#9"].map((n) => `1 o/r (501) ${n}`));
      }),
    );
  });

  it.effect("refuses a stack past the bound, 409 in its own words, before any label", () => {
    const repo = stacked(MAX_RELABELED + 1, ["mergeloop:priority"]);
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(asUser("PUT", QUEUE, { priority: false }));
        expect([res.status, res.text]).toEqual([
          409,
          `The PR is in a stack of 11 PRs: MergeLoop takes priority off at most 10 PRs at once. Take the priority label off its layers on GitHub, then queue it.`,
        ]);
        expect([labelCalls(repo.calls), a.woken]).toEqual([[], []]);
      }),
    );
  });
});

describe("a stack at the bound", () => {
  it.effect.each([
    ["PUT", { priority: false }, 200],
    ["DELETE", undefined, 204],
  ] as const)("%s takes every one of its layers, the bound's own count", ([method, body, ok]) => {
    const repo = stacked(MAX_RELABELED, ["mergeloop", "mergeloop:priority"]);
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(asUser(method, QUEUE, body));
        expect(res.status).toBe(ok);
        expect(repo.pulls.every((p) => !p.labels.has("mergeloop:priority"))).toBe(true);
      }),
    );
  });
});

describe("dequeue_pull", () => {
  it.effect(
    "takes the trigger, then the priority label off as the caller, then tells the queue",
    () => {
      const repo = withSeven(["mergeloop", "mergeloop:priority"]);
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const res = yield* a.fetch(asUser("DELETE", QUEUE));
          expect([res.status, res.text]).toEqual([204, ""]);
          expect(labelCalls(repo.calls)).toEqual([
            "user DELETE /repos/o/r/issues/7/labels/mergeloop",
            "user DELETE /repos/o/r/issues/7/labels/mergeloop%3Apriority",
          ]);
          expect(labelsOf(repo)).toEqual([]);
          expect(a.woken).toEqual(["1 o/r (501) #7"]);
        }),
      );
    },
  );

  it.effect(
    "a refusal half-way leaves the labels before it off, the rest on, no queue told",
    () => {
      const repo = withSeven(["mergeloop", "mergeloop:priority"]);
      repo.fault = (c) =>
        c.method === "DELETE" && c.path.endsWith("/labels/mergeloop%3Apriority")
          ? [403, "", "{}"]
          : undefined;
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const res = yield* a.fetch(asUser("DELETE", QUEUE));
          expect(res.status).toBeGreaterThanOrEqual(400);
          expect(labelsOf(repo)).toEqual(["mergeloop:priority"]);
          expect(a.woken).toEqual([]);
        }),
      );
    },
  );
});

describe("dequeue_pull on a stack (differs from the Rust on purpose: it acts on the PR asked)", () => {
  /** #7 closed, in stack 100 whose every layer is closed: no open layer to act on. */
  const allClosed = (rights?: typeof READ) => {
    const repo = stacked(2, ["mergeloop"], rights);
    for (const p of repo.pulls) p.open = false;
    return repo;
  };

  it.effect(
    "a caller who can only read is refused by GitHub, on the PR asked; nothing is woken",
    () => {
      const repo = allClosed(READ);
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const res = yield* a.fetch(asUser("DELETE", QUEUE));
          expect([res.status, res.text]).toEqual([403, "You need triage access to o/r for that."]);
          expect(labelCalls(repo.calls)).toEqual([
            "user DELETE /repos/o/r/issues/7/labels/mergeloop",
          ]);
          expect(a.woken).toEqual([]);
        }),
      );
    },
  );

  it.effect("a caller who may write takes the PR asked out, 204, and the wake names it", () => {
    const repo = allClosed();
    const a = app({ repo });
    return a.run(
      Effect.gen(function* () {
        yield* seed;
        yield* known(1, 501, "o/r");
        const res = yield* a.fetch(asUser("DELETE", QUEUE));
        expect(res.status).toBe(204);
        // The priority label it never had: GitHub's 404, taken as off.
        expect(labelCalls(repo.calls)).toEqual([
          "user DELETE /repos/o/r/issues/7/labels/mergeloop",
          "user DELETE /repos/o/r/issues/7/labels/mergeloop%3Apriority",
        ]);
        expect(labelsOf(repo)).toEqual([]);
        expect(a.woken).toEqual(["1 o/r (501) #7"]);
      }),
    );
  });

  it.effect(
    "takes each open layer out, and refuses a stack past the bound in its own words",
    () => {
      const repo = stacked(MAX_RELABELED + 1, ["mergeloop"]);
      const a = app({ repo });
      return a.run(
        Effect.gen(function* () {
          yield* seed;
          yield* known(1, 501, "o/r");
          const res = yield* a.fetch(asUser("DELETE", QUEUE));
          expect([res.status, res.text]).toEqual([
            409,
            "The PR is in a stack of 11 PRs: MergeLoop takes at most 10 out of the queue at once. Take the queue labels off its layers on GitHub.",
          ]);
          expect([labelCalls(repo.calls), a.woken]).toEqual([[], []]);
        }),
      );
    },
  );
});

describe("QueuedView's message, as the Rust's", () => {
  const status: V1.RepoStatusView = {
    state: "on",
    installed: true,
    has_config: true,
    override: null,
    config_error: null,
    hold: null,
    missing_key: null,
  };
  /** A hold of the subscription's, saying `message`. */
  const holdOf = (message: string): V1.HoldView => ({
    reason: "no_subscription",
    layer: null,
    message,
  });
  const queue = (state: V1.QueueStateView, hold: V1.HoldView | null = null): V1.QueueView => ({
    trunk: "main",
    state,
    stage: null,
    hold,
    priority: false,
    position: 1,
    stack: null,
    batch_pr: null,
  });
  /** The workspace lacks a key for the agent's tasks, saying `message`. */
  const missingOf = (message: string): V1.MissingKeyView => ({
    tasks: [],
    message,
    settings_url: "u",
  });
  const hold = holdOf("no plan");

  it("says each case in the Rust's order", () => {
    const ejected = { at: "t", reason: "checks failed" };
    const merged = { at: "t", sha: "abc" };
    expect(queuedMessage(status, null, ejected, null)).toBe(
      "Labeled, but it was last ejected at t: checks failed.",
    );
    expect(queuedMessage(status, null, null, merged)).toBe(
      "Labeled, but it already merged at t (abc).",
    );
    // An exit is of the last run: a PR in the queue now is not read by it.
    expect(queuedMessage(status, queue("waiting"), ejected, merged)).toBe("Queued.");
    expect(queuedMessage({ ...status, state: "off" }, null, null, null)).toBe(
      "Labeled, but MergeLoop is off on this repo: nothing merges it.",
    );
    expect(
      queuedMessage({ ...status, state: "paused", config_error: "bad yaml" }, null, null, null),
    ).toBe("Queued, but the queue is paused: bad yaml.");
    expect(queuedMessage(status, queue("held", hold), null, null)).toBe(
      "Queued, but it goes on hold: no plan.",
    );
    // The PR's own hold before the repo's.
    expect(queuedMessage({ ...status, hold }, queue("held", holdOf("its own")), null, null)).toBe(
      "Queued, but it goes on hold: its own.",
    );
    expect(queuedMessage({ ...status, hold }, queue("waiting"), null, null)).toBe(
      "Queued, but it goes on hold: no plan.",
    );
    expect(queuedMessage({ ...status, hold }, null, null, null)).toBe(
      "Queued, but it goes on hold: no plan.",
    );
    expect(queuedMessage(status, null, null, null)).toBe(
      "Queued, waiting to join the queue on its next tick.",
    );
  });

  it("adds what the agent lacks a key for, to each message and the degraded one", () => {
    const missing = { ...status, missing_key: missingOf("no Anthropic key") };
    expect(queuedMessage(missing, queue("waiting"), null, null)).toBe(
      "Queued. Also, no Anthropic key.",
    );
    expect(degradedMessage(missing)).toBe(
      "Queued. Live queue status is temporarily unavailable; check the queue. Also, no Anthropic key.",
    );
  });

  it("says how an off repo's PR last left before that the repo is off, as the Rust's match", () => {
    const off: V1.RepoStatusView = { ...status, state: "off" };
    expect(queuedMessage(off, null, { at: "t", reason: "checks failed" }, null)).toBe(
      "Labeled, but it was last ejected at t: checks failed.",
    );
    expect(queuedMessage(off, null, null, { at: "t", sha: "abc" })).toBe(
      "Labeled, but it already merged at t (abc).",
    );
  });

  it("carries the repo's hold and the key it lacks together", () => {
    const both = { ...status, hold: holdOf("no plan"), missing_key: missingOf("no key") };
    expect(queuedMessage(both, queue("waiting"), null, null)).toBe(
      "Queued, but it goes on hold: no plan. Also, no key.",
    );
    expect(queuedMessage(both, null, null, null)).toBe(
      "Queued, but it goes on hold: no plan. Also, no key.",
    );
  });

  it("refuses a merged or closed PR in the Rust's words", () => {
    expect(openOrWhy(7, "OPEN")).toBeUndefined();
    expect(openOrWhy(7, "MERGED")).toBe("#7 is already merged: there is nothing to queue.");
    expect(openOrWhy(7, "CLOSED")).toBe("#7 is closed: there is nothing to queue.");
  });
});
