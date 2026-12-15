import { describe, expect, it } from "@effect/vitest";
import { Loop, Pending } from "@mergeloop/queue";
import { RepoStore } from "@mergeloop/store";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { REPO, Run, seed } from "./support/Run.ts";

// What a stacked PR needs to merge is asked of the branch its stack merges into, never of a
// layer's own base: the branch of the layer below, which has no rules here, while `main` requires
// `ci` and leaves `preview` optional. Every path that reads a branch's rules for a stack.
const cases = [2, 3].flatMap((size) =>
  (["requeue", "merge", "rebase", "restarted"] as const).flatMap((path) =>
    (["Failed", "Pending"] as const).map((preview) => ({ size, path, preview })),
  ),
);

describe("a stack whose layers' branches have no rules of their own", () => {
  it.effect.each(cases)(
    "asks main for what it needs ($size layers, $path, optional preview $preview)",
    ({ size, path, preview }) => {
      const layers = Array.from({ length: size }, (_, i) => i + 1);
      const checks = new Map([
        ["ci", "Passed"],
        ["preview", preview],
      ] as const);
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.checks = new Map(checks);
          if (path === "requeue") {
            s.addStack(10, layers, []);
            for (const n of layers) {
              s.pr(n).labels = [FAILED];
              s.push(n, `fix-${n}`);
            }
          } else {
            s.addStack(10, layers, layers);
            if (path === "rebase") s.behind.push(...layers.map((n) => `pr-${n}-v0`));
            // A second run restarts `ci` as the merge is asked: GitHub refuses it, and the job reads
            // whether a required check runs again.
            if (path === "restarted") s.restartOnMerge = Option.some(["ci", 3]);
          }
        }),
      );
      const asked: Array<string> = [];
      run.onCall = (_, name, args) =>
        Effect.sync(() => {
          if (name === "branchRules") asked.push(String(args[1]));
        });
      return Effect.provide(
        Effect.gen(function* () {
          if (path === "requeue") {
            const store = yield* RepoStore;
            for (const n of layers) {
              yield* seed(store.setLabelHead(n, `retry-checks:${FAILED}`, `pr-${n}-v0`));
            }
            const p = new Pending("requeue", 0);
            yield* Loop.readRepo(REPO, p, true);
            // Queued again: its labels decided, to be written once the step commits.
            const decided = p.labelWrites.map((o) => `${o.pr} ${o.change} ${o.label}`);
            for (const n of layers) {
              expect(decided).toContain(`${n} add ${TRIGGER}`);
              expect(decided).toContain(`${n} remove ${FAILED}`);
            }
          } else {
            yield* run.settle();
            expect(run.merged()).toEqual(layers);
            if (path === "restarted") expect(yield* run.kinds(size)).toContain("checks-restarted");
          }
          expect(asked.length).toBeGreaterThan(0);
          expect([...new Set(asked)]).toEqual(["main"]);
        }),
        run.layer,
      );
    },
  );
});
