// A stack's rebase as a record and its transitions (`stackMachine.ts`), pure: what each step makes
// of the record, and what the record then owes on GitHub and at the runner.
import { describe, expect, it } from "@effect/vitest";
import type { Delivered } from "../src/contract.ts";
import { FIRST } from "../src/request.ts";
import { layerFailure, restackRef } from "../src/stack.ts";
import {
  again,
  asked,
  asking,
  askRecorded,
  askSettled,
  begun,
  cancelled,
  finished,
  gone,
  halted,
  type InFlight,
  isAwaited,
  kept,
  made,
  owed,
  published,
  type StackRecord,
  settled,
  stopped,
  taken,
  told,
} from "../src/stackMachine.ts";
import { delivered as deliveredOf, failure, output, rebaseJob, rebaseOf } from "./support.ts";

const ID = "R/main/1/1/0";
const sha = (c: string) => c.repeat(40);
const [H1, H2, H3, T] = [sha("1"), sha("2"), sha("3"), sha("b")];
const [C1, C2, C3] = [sha("a"), sha("c"), sha("e")];
const ref = (pr: number) => restackRef(ID, pr);
const fresh = () => begun([1, 2, 3], [H1, H2, H3], T, true);
const flight = (index: number): Omit<InFlight, "asked"> => ({
  index,
  layer: index + 1,
  variant: FIRST,
  digest: `d${index}`,
  onPlan: false,
});
/** Layer `index` asked, onto the ref at the layer below as the run left it. */
const askingOf = (r: StackRecord, index: number) =>
  asking(
    r,
    flight(index),
    index === 0 ? null : { ref: ref(index), sha: r.progress.rebased[index - 1] as string },
  );
const delivery = (digest: string, ending = output(C1)): Delivered => ({
  ...deliveredOf(rebaseOf(rebaseJob()), ending),
  digest,
});
const must = (r: StackRecord | undefined): StackRecord => {
  if (r === undefined) throw new Error("the transition did not apply");
  return r;
};
/** Layer `index` asked, taken at `created`, replayed; its ref made. */
const through = (r: StackRecord, index: number, created: string, resolved = false) =>
  must(
    made(
      must(
        taken(
          must(asked(must(askingOf(r, index)))),
          delivery(`d${index}`, output(created)),
          index + 1,
          FIRST,
          { sha: created, merged: false, resolved },
          ref(index + 1),
        ),
      ),
      ref(index + 1),
    ),
  );

describe("a stack's run, layer by layer, on its record", () => {
  it("asks each layer once the ref below is made, each completion written, and ends created", () => {
    let r = fresh();
    expect(owed(r)).toEqual({ make: [], gone: [], action: { kind: "next" }, asks: [] });
    r = must(askingOf(r, 0));
    expect(owed(r).action).toEqual({ kind: "ask", inFlight: { ...flight(0), asked: false } });
    expect(owed(must(asked(r))).action).toEqual({ kind: "wait" });
    expect(asked(must(asked(r)))).toBeUndefined();
    r = must(
      taken(
        must(asked(r)),
        delivery("d0", output(C1)),
        1,
        FIRST,
        { sha: C1, merged: false, resolved: true },
        ref(1),
      ),
    );
    // The ref for the layer above is owed, then made, before the next is asked.
    expect(owed(r)).toEqual({
      make: [{ ref: ref(1), sha: C1, made: false }],
      gone: [],
      action: { kind: "next" },
      asks: [],
    });
    r = must(made(r, ref(1)));
    expect(owed(r).make).toEqual([]);
    r = through(r, 1, C2);
    // Every ref is kept, each commit the run created held until the branches move to it.
    expect(r.refs).toEqual({
      owed: [
        { ref: ref(1), sha: C1, made: true },
        { ref: ref(2), sha: C2, made: true },
      ],
      gone: [],
    });
    r = through(r, 2, C3);
    r = must(finished(r));
    expect([r.refs.owed.map((o) => [o.ref, o.sha]), r.refs.gone]).toEqual([
      [
        [ref(1), C1],
        [ref(2), C2],
        [ref(3), C3],
      ],
      [],
    ]);
    expect(owed(r)).toMatchObject({ make: [], gone: [] });
    expect(r.outcome).toEqual({
      kind: "created",
      trunkSha: T,
      heads: [H1, H2, H3],
      progress: { rebased: [C1, C2, C3], moved: [0, 1, 2], merged: [] },
      resolved: [0],
      fixed: null,
    });
    // Told, the move known done: only then is every ref owed gone.
    r = must(told(r));
    expect([r.phase, r.refs, settled(r)]).toEqual([
      "done",
      { owed: [], gone: [ref(1), ref(2), ref(3)] },
      false,
    ]);
    r = must(gone(must(gone(must(gone(r, ref(1))), ref(2))), ref(3)));
    expect(settled(r)).toBe(true);
  });

  it("a layer already on its base is kept with no job, and a ref at its head once one above is asked", () => {
    const r = must(kept(fresh(), 0, H1));
    expect([r.progress, r.refs.owed]).toEqual([{ rebased: [H1], moved: [], merged: [] }, []]);
    expect(must(askingOf(r, 1)).refs.owed).toEqual([{ ref: ref(1), sha: H1, made: false }]);
    expect([kept(r, 0, H1), kept(fresh(), 3, H1)]).toEqual([undefined, undefined]);
  });

  it("a delivery not the awaited one (its PR, its variant, its digest) changes nothing", () => {
    const r = must(asked(must(askingOf(fresh(), 0))));
    const c = { sha: C1, merged: false, resolved: false };
    expect(taken(r, delivery("other"), 1, FIRST, c, ref(1))).toBeUndefined();
    expect(taken(r, delivery("d0"), 2, FIRST, c, ref(1))).toBeUndefined();
    expect(
      taken(r, delivery("d0"), 1, { beforeFix: true, merge: false }, c, ref(1)),
    ).toBeUndefined();
    expect(isAwaited(r, 1, FIRST, "d0")).toBe(true);
    expect(taken(through(fresh(), 0, C1), delivery("d0"), 1, FIRST, c, ref(1))).toBeUndefined();
  });

  it("a layer that fails ends the run with its delivery, every ref owed gone", () => {
    const r = must(askingOf(through(fresh(), 0, C1), 1));
    const d = delivery("d1", failure("Unfinished", "out of turns"));
    const f = must(taken(must(asked(r)), d, 2, FIRST, null, ref(2)));
    expect(f.outcome).toEqual({
      kind: "failed",
      index: 1,
      heads: [H1, H2, H3],
      delivery: d,
      reason: "out of turns",
      fixed: null,
    });
    expect([f.phase, f.refs]).toEqual(["ending", { owed: [], gone: [ref(1)] }]);
  });

  it("a failed run keeps its delivery until it is told, and drops it once told or cancelled", () => {
    const r = must(askingOf(through(fresh(), 0, C1), 1));
    const d = delivery("d1", failure("Unfinished", "out of turns"));
    const f = must(taken(must(asked(r)), d, 2, FIRST, null, ref(2)));
    // The telling reads it: owed until told, it is kept whole.
    expect(owed(f).action).toMatchObject({ kind: "tell", outcome: { delivery: d } });
    const done = must(told(f));
    expect(done.phase).toBe("done");
    expect(done.outcome).toEqual({
      kind: "failed",
      index: 1,
      heads: [H1, H2, H3],
      delivery: null,
      reason: "out of turns",
      fixed: null,
    });
    // Cancelled before it was told: never told now, its delivery dropped too.
    const off = must(cancelled(f));
    expect(off.outcome).toMatchObject({ kind: "failed", delivery: null, reason: "out of turns" });
    // A run that ended any other way keeps its outcome as it was.
    const created = must(finished(through(through(through(fresh(), 0, C1), 1, C2), 2, C3)));
    expect(must(told(created)).outcome).toEqual(created.outcome);
  });

  it("another request under the layer's name: that job owed a stop, confirmed before the ending is told", () => {
    const r = must(askingOf(through(fresh(), 0, C1), 1));
    expect(stopped(r, 3, "x")).toBeUndefined();
    const s = must(stopped(r, 2, "the runner holds another request"));
    expect([s.phase, s.stop, owed(s).action.kind]).toEqual([
      "ending",
      { layer: 2, variant: FIRST },
      "halt",
    ]);
    expect(told(s)).toBeUndefined();
    const h = must(halted(s));
    expect(owed(h).action.kind).toBe("tell");
    expect(must(told(h)).phase).toBe("done");
  });

  it("cancelled: the layer in flight owed a stop until the runner confirms; every ref owed gone", () => {
    const r = must(cancelled(must(asked(must(askingOf(through(fresh(), 0, C1), 1))))));
    expect(owed(r)).toEqual({
      make: [],
      gone: [ref(1)],
      action: { kind: "halt", stop: { layer: 2, variant: FIRST } },
      asks: [],
    });
    expect(settled(r)).toBe(false);
    const h = must(halted(r));
    expect([owed(h).action.kind, settled(h), settled(must(gone(h, ref(1))))]).toEqual([
      "wait",
      false,
      true,
    ]);
    expect([askingOf(h, 1), finished(h), told(h), cancelled(h)]).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("an ending is told until the telling returned; cancelled before it, not told", () => {
    const ending = must(finished(must(kept(must(kept(must(kept(fresh(), 0, H1)), 1, H2)), 2, H3))));
    expect(owed(ending).action.kind).toBe("tell");
    expect(owed(must(cancelled(ending))).action.kind).toBe("wait");
    expect(told(must(told(ending)))).toBeUndefined();
  });

  it("a ref owed gone stays owed until said gone; a run owing anything is not settled", () => {
    const r = must(cancelled(through(fresh(), 0, C1)));
    expect([settled(r), gone(r, "refs/mergeloop/restack/other/1"), made(r, ref(1))]).toEqual([
      false,
      undefined,
      undefined,
    ]);
  });

  it("a layer is kept, a ref made, only once; a stop owed is not settled, refs or none", () => {
    const all = must(kept(must(kept(must(kept(fresh(), 0, H1)), 1, H2)), 2, H3));
    expect(kept(all, 3, H3)).toBeUndefined();
    expect(all.refs).toEqual({ owed: [], gone: [] });
    const once = must(made(must(askingOf(must(kept(fresh(), 0, H1)), 1)), ref(1)));
    expect(made(once, ref(1))).toBeUndefined();
    const stopping = must(cancelled(must(asked(must(askingOf(fresh(), 0))))));
    expect([stopping.refs, settled(stopping)]).toEqual([{ owed: [], gone: [] }, false]);
  });

  it("a layer is asked only as the layer its index names; the ref it goes onto owed once", () => {
    expect(asking(fresh(), { ...flight(0), layer: 9 }, null)).toBeUndefined();
    const r = must(kept(through(fresh(), 0, C1), 1, H2));
    expect(r.refs).toEqual({ owed: [{ ref: ref(1), sha: C1, made: true }], gone: [] });
    // Over a replayed layer, the ref it goes onto is the one already owed: not owed twice.
    expect(must(askingOf(through(fresh(), 0, C1), 1)).refs.owed).toEqual([
      { ref: ref(1), sha: C1, made: true },
    ]);
  });
});

describe("a layer the runner refuses, as it is not on the layer below as it is now", () => {
  const NOT_ON = "#2 does not sit on the layer below as it is now: restack it";

  it("ends the run with the runner's reason as it is, named once", () => {
    const r = must(asked(must(askingOf(must(kept(fresh(), 0, H1)), 1))));
    const ended = must(
      taken(r, delivery("d1", failure("Refused", NOT_ON)), 2, FIRST, null, ref(2)),
    );
    expect(ended.outcome).toMatchObject({ kind: "failed", index: 1, reason: NOT_ON });
    expect(layerFailure(2, NOT_ON)).toBe(NOT_ON);
  });
});

describe("a layer asked again as a merge of its base", () => {
  const MERGE = { beforeFix: false, merge: true };

  it("is the awaited layer only, the same layer under the merge's name, to be asked", () => {
    const r = must(asked(must(askingOf(fresh(), 0))));
    const retry = { variant: MERGE, digest: "m0" };
    expect(again(r, delivery("other"), 1, FIRST, retry)).toBeUndefined();
    expect(again(r, delivery("d0"), 2, FIRST, retry)).toBeUndefined();
    const a = must(again(r, delivery("d0"), 1, FIRST, retry));
    expect(a.inFlight).toEqual({ ...flight(0), variant: MERGE, digest: "m0", asked: false });
    expect(owed(a).action.kind).toBe("ask");
  });
});

describe("a fix's or a re-check's commit, created on its layer", () => {
  const F = sha("f");
  const fixing = () => begun([1, 2, 3], [H1, H2, H3], T, true, { kind: "fix", index: 1 });

  it("is held at its restack ref, its layer to move by it, unforced, the layers above onto it", () => {
    const r = must(published(must(asked(must(asking(fixing(), flight(1), null)))), F, ref(2)));
    expect([r.fixed, r.progress, r.refs, r.inFlight]).toEqual([
      { index: 1, sha: F },
      { rebased: [H1, F], moved: [1], merged: [1] },
      { owed: [{ ref: ref(2), sha: F, made: false }], gone: [] },
      null,
    ]);
    expect(owed(r)).toMatchObject({ make: [{ ref: ref(2), sha: F, made: false }] });
  });

  it("is a fix's only while the fix is in flight, a re-check's only with nothing in flight", () => {
    expect(published(fixing(), F, ref(2))).toBeUndefined();
    const recheck = begun([1, 2, 3], [H1, H2, H3], T, true, { kind: "recheck", index: 1 });
    expect(published(recheck, F, ref(2))).toBeDefined();
    expect(published(must(asking(recheck, flight(1), null)), F, ref(2))).toBeUndefined();
    expect(published(fresh(), F, ref(2))).toBeUndefined();
  });

  it("settles one ask of several, the others owed on", () => {
    const r = must(askRecorded(must(askRecorded(fresh(), "q/1/1/0/1")), "q/1/1/0/2"));
    expect(askRecorded(r, "q/1/1/0/1")).toBeUndefined();
    expect(must(askSettled(r, "q/1/1/0/1")).asks).toEqual(["q/1/1/0/2"]);
    expect(askSettled(r, "q/1/1/0/3")).toBeUndefined();
  });
});
