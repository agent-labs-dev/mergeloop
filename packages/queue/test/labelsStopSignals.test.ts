// What says nothing was sent (a spent request budget) or to stop for now (GitHub's rate limit)
// keeps its own class through every wrapper, and a write's try is counted only when a request for
// it was made. Generated: each such signal, raised at each call the view wraps and each call a
// delivery makes, read raw and through the view: the view passes it as it is; the outbox is as it
// was, no try counted, and the delivery stops, the other PR's write not made either.
import { describe, expect, it } from "@effect/vitest";
import type { PrNumber } from "@mergeloop/core";
import {
  GitHub,
  GitHubBudgetExceeded,
  type GitHubError,
  GitHubRateLimited,
  isBudgetExceeded,
} from "@mergeloop/github";
import { QueueStore, RepoStore } from "@mergeloop/store";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { asDecided, Reads } from "../src/Labels.ts";
import { deliver } from "../src/Outbox.ts";
import { Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

const SIGNALS: ReadonlyArray<readonly [string, () => GitHubError]> = [
  ["budget", () => new GitHubBudgetExceeded(800)],
  ["rateLimit", () => new GitHubRateLimited({ until: DateTime.makeUnsafe(Date.UTC(2030, 0, 1)) })],
];
const same = (name: string, e: GitHubError) =>
  name === "budget" ? isBudgetExceeded(e) : e._tag === "GitHubRateLimited";

/** `base` with its call `call` failing with `fail()`, for every PR. */
const failing = (base: GitHub["Service"], call: string, fail: () => GitHubError) =>
  GitHub.of({ ...base, [call]: () => Effect.fail(fail()) } as GitHub["Service"]);

describe("a stop signal through the view's wrappers", () => {
  const CALLS: ReadonlyArray<
    readonly [string, (gh: GitHub["Service"]) => Effect.Effect<unknown, GitHubError>]
  > = [
    ["pullRequest", (gh) => gh.pullRequest(REPO, 1 as PrNumber)],
    ["labelHistory", (gh) => gh.labelHistory(REPO, 1 as PrNumber, 30)],
    ["pullHead", (gh) => gh.pullHead(REPO, 1 as PrNumber)],
    ["stackLayers", (gh) => gh.stackLayers(REPO, 1 as PrNumber)],
    ["mergedAs", (gh) => gh.mergedAs(REPO, 1 as PrNumber, "h")],
    ["unresolvedThreads", (gh) => gh.unresolvedThreads(REPO, 1 as PrNumber)],
    ["fixesUsed", (gh) => gh.fixesUsed(REPO, 1 as PrNumber)],
  ];
  for (const [name, signal] of SIGNALS) {
    for (const [call, use] of CALLS) {
      it.effect(`keeps_${name}_at_${call}`, () => {
        const run = Run.new(new Fake((s) => s.addPr(1)));
        return Effect.provide(
          Effect.gen(function* () {
            const gh = yield* asDecided(failing(run.gh.service(), call, signal), new Reads());
            const e = yield* Effect.flip(use(gh));
            expect(same(name, e)).toBe(true);
          }),
          run.layer,
        );
      });
    }
  }
});

describe("a stop signal in a delivery", () => {
  const CALLS: ReadonlyArray<readonly [string, "remove" | "comment", boolean]> = [
    ["pullRequest", "remove", false],
    ["labelHistory", "remove", true],
    ["removeLabel", "remove", false],
    ["stickyComment", "comment", false],
  ];
  for (const [name, signal] of SIGNALS) {
    for (const [call, write, busy] of CALLS) {
      for (const through of ["raw", "view"] as const) {
        it.effect(`stops_${name}_at_${call}_${through}`, () => {
          const run = Run.new(
            new Fake((s) => {
              s.addPr(1);
              s.addPr(2);
            }),
          );
          return Effect.provide(
            Effect.gen(function* () {
              const q = yield* QueueStore;
              const store = yield* RepoStore;
              for (const n of [1, 2]) {
                const op =
                  write === "comment"
                    ? { op: "comment", pr: n, body: "said" }
                    : { op: "label", pr: n, change: "remove", label: TRIGGER };
                yield* seed(
                  store.transaction(
                    write === "comment"
                      ? q.enqueue({ pr: n, op }, 0)
                      : q.enqueue({ pr: n, op, label: { decided: 0, after: 1 } }, 0),
                  ),
                );
              }
              // A busy history makes the delivery read further back.
              if (busy) {
                for (const n of [1, 2]) {
                  const live = run.gh.state.pr(n as PrNumber);
                  for (let i = 0; i < 25; i++)
                    live.labels = [TRIGGER, ...(i % 2 === 0 ? ["bug"] : [])];
                }
              }
              const raw = failing(run.gh.service(), call, signal);
              const gh = through === "raw" ? raw : yield* asDecided(raw, new Reads());
              const before = yield* q.outbox(10);
              const budget = { left: 50 };
              yield* deliver(REPO, budget).pipe(Effect.provideService(GitHub, gh));
              expect(yield* q.outbox(10)).toEqual(before);
              expect(budget.left).toBe(49);
              expect(run.labels(2 as PrNumber)).toContain(TRIGGER);
            }),
            run.layer,
          );
        });
      }
    }
  }
});
