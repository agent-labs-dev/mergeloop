// A sync's ejection of a fork not yet queued, cut after its trigger came off, before its records,
// whose PR is closed, merged outside or deleted before the replay. Its own read shows it left: it
// leaves as any PR that left does, which for one not queued records nothing, and no label of the
// ending is written again. A PR GitHub no longer has never fails the tick, and the mark goes.
// (A queued PR's leaving, merged outside, is `cutDropBeforeTriggerRemovalMergedOutside…`.)
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { FAILED, Fake, TRIGGER } from "./support/FakeGitHub.ts";
import { Run } from "./support/Run.ts";

for (const gone of ["closed", "merged", "deleted"] as const) {
  it.effect(
    `aCutEjectionWhosePrIs${gone[0]?.toUpperCase()}${gone.slice(1)}BeforeItsReplayLeavesAsAnyPrThatLeft`,
    () => {
      const run = Run.new(
        new Fake((s) => {
          s.required = ["ci"];
          s.addForkPr(1);
          s.behind.push("pr-1-v0");
          s.checksOn.set("pr-1-v0", new Map([["ci", "Pending"]]));
          s.pr(1).headRepository = Option.some({
            nameWithOwner: "org/r",
            owner: { kind: "Organization" },
          });
        }),
      );
      run.withForksLabeled();
      let cut = false;
      let acted = false;
      run.onCall = (n, name, args) =>
        Effect.sync(() => {
          if (!cut && name === "removeLabel" && args[1] === 1 && args[2] === TRIGGER) {
            cut = true;
            run.fault = { at: n, when: "after" };
          } else if (cut && !acted && run.evictions > 0) {
            acted = true;
            const s = run.gh.state;
            if (gone === "closed") s.pr(1).state = "CLOSED";
            if (gone === "merged") s.pr(1).state = "MERGED";
            if (gone === "deleted") s.prs.delete(1);
          }
        });
      return Effect.provide(
        Effect.gen(function* () {
          yield* run.tryTick();
          expect(acted).toBe(true);
          for (let i = 0; i < 3; i++) {
            const ticked = yield* run.tryTick();
            expect(ticked._tag, `tick ${i + 2}`).toBe("Success");
          }
          const writes = run.gh.log.filter(([w, n]) => w.endsWith("Label") && n === 1);
          expect(writes.length, "only the two before the cut").toBe(2);
          expect((yield* run.events()).filter(([n]) => n === 1)).toEqual([]);
          const marks = yield* (yield* SqlClient.SqlClient)<{
            pr: number;
          }>`SELECT pr FROM label_heads WHERE label = 'retry-checks:ending'`;
          expect(marks).toEqual([]);
          if (gone !== "deleted") expect(run.labels(1)).toEqual([FAILED]);
        }),
        run.layer,
      );
    },
  );
}
