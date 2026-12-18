// A stack's requests, one of each layer, as the Rust's `rebase_layers`, `restack` and
// `fix_and_publish` asked a job of each (`crates/mergepatrol/src/queue.rs`). The Rust's tests of
// them run a stack through real git (`queue/loop_tests/getting_ready.rs`); what of each is about
// the request is held here, by its name.
import { describe, expect, it } from "@effect/vitest";
import type { SandboxJob } from "@mergeloop/queue";
import { type Front, Job } from "@mergeloop/sandbox";
import * as Effect from "effect/Effect";
import {
  FIRST,
  fixRequest,
  fromRequesterId,
  LAYER_KEY_MAX,
  layerRowAttempt,
  REQUESTER_TAG,
  requesterIdOf,
} from "../src/request.ts";
import {
  advance,
  jobHash,
  layerRebaseRequest,
  mayMergeAt,
  nextLayer,
  restackRef,
  startAt,
  withOntoRef,
} from "../src/stack.ts";
import { FakeRunner } from "./fakeRunner.ts";
import { fixJob, PLACE, rebaseJob, TRUNK_SHA, takenTag } from "./support.ts";

const H1 = "1".repeat(40);
const H2 = "2".repeat(40);
const H3 = "3".repeat(40);
const R1 = "4".repeat(40);
const R2 = "5".repeat(40);
const HEADS = [H1, H2, H3];

const layer = (n: number, head: string) => ({
  number: n as never,
  headRefName: `pr-${n}`,
  headRefOid: head,
  isCrossRepository: false,
});
const LAYERS = [layer(1, H1), layer(2, H2), layer(3, H3)];

/** A stack of #1, #2 and #3, its queue job a rebase that resolves conflicts or leaves them. */
/** The stack's queue job's id, as `rebaseJob` makes it. */
const STACK_ID = "R/main/1/1/0";
const stack = (conflicts: "resolve" | "leave" = "resolve"): SandboxJob => ({
  ...rebaseJob({ conflicts }),
  stacked: true,
  layers: LAYERS,
});

/** The next layer of its rebase, the layers below up to date as `came` says. */
const progressOf = (came: ReadonlyArray<"kept" | "replayed" | "merged">) => {
  let p = startAt(HEADS, 0);
  came.forEach((c, i) => {
    p = advance(p, c === "kept" ? (HEADS[i] as string) : ([R1, R2][i] as string), c);
  });
  return p;
};
const atOf = (came: ReadonlyArray<"kept" | "replayed" | "merged">) => {
  const at = nextLayer(stack(), HEADS, progressOf(came), TRUNK_SHA);
  if (at === undefined) throw new Error("no layer left");
  return at;
};

/** Its next layer's rebase, the layers below it up to date as `came` says. */
const asked = (came: ReadonlyArray<"kept" | "replayed" | "merged">, mayMerge = true) =>
  layerRebaseRequest(
    PLACE,
    stack(),
    atOf(came),
    FIRST,
    mayMergeAt(mayMerge, progressOf(came)),
    false,
  );

// The join of `ontoRef` (`withOntoRef`): the runner's rebase request names the field, and the join
// passes it on.
type OntoJoined = "ontoRef" extends keyof Extract<Front.Asked, { readonly task: "rebase" }>
  ? "passed on"
  : "not yet";
const ONTO_JOINED: OntoJoined = "passed on";

describe("crates/mergepatrol/src/queue.rs rebase_layers: a stack's request of each layer", () => {
  it("the bottom layer goes onto the trunk, its own commits all that is not on it", () => {
    const r = asked([]);
    expect(r).toMatchObject({
      requesterId: "q/1/1/0/1",
      prNumber: 1,
      expectedHead: H1,
      trunkSha: TRUNK_SHA,
      base: null,
      upstream: null,
      publishMode: "createOnly",
      task: "rebase",
      agent: true,
      update: "either",
    });
    expect(takenTag(r)).toBe("Request");
  });

  it("a layer over one a job moved goes onto it, on the branch made at it, from its own branch's head", () => {
    const r = asked(["replayed"]);
    expect(r).toMatchObject({
      requesterId: "q/1/1/0/2",
      prNumber: 2,
      expectedHead: H2,
      trunkSha: R1,
      base: "pr-1",
      upstream: H1,
    });
    expect(atOf(["replayed"]).ontoRef).toBe(restackRef(STACK_ID, 1));
    expect(takenTag(r)).toBe("Request");
  });

  it("a layer over one already up to date goes onto it as it is, on its own branch", () => {
    expect(asked(["kept"])).toMatchObject({ trunkSha: H1, base: "pr-1", upstream: H1 });
    // A ref at the unmoved layer's own head too: the runner fetches each ref once and pins it.
    expect(atOf(["kept"]).ontoRef).toBe(restackRef(STACK_ID, 1));
    expect(asked(["kept", "replayed"])).toMatchObject({
      prNumber: 3,
      trunkSha: R2,
      base: "pr-2",
      upstream: H2,
    });
    expect(atOf(["kept", "replayed"]).ontoRef).toBe(restackRef(STACK_ID, 2));
    expect(atOf([]).ontoRef).toBeNull();
  });

  // `getting_ready.rs`: its request's part. The layer below was replayed, so the one above it
  // replays too: a merge would keep the commits that replay replaced.
  it("a_layer_over_a_rebased_one_is_rebased_too", () => {
    expect([asked([]).update, asked(["replayed"]).update]).toEqual(["either", "rebase"]);
    expect(asked(["merged", "replayed"]).update).toBe("rebase");
  });

  // `getting_ready.rs`: its request's part. The layer below merged its base in: the one above
  // may too.
  it("a_layer_over_a_merged_one_may_merge_too", () => {
    expect([asked([]).update, asked(["merged"]).update]).toEqual(["either", "either"]);
    expect(asked(["kept", "merged"]).update).toBe("either");
  });

  it("a repo that merges by rebasing never merges a layer's base in", () => {
    expect([asked([], false).update, asked(["merged"], false).update]).toEqual([
      "rebase",
      "rebase",
    ]);
  });

  it("is done once every layer is up to date", () => {
    const p = advance(
      advance(advance(startAt(HEADS, 0), R1, "replayed"), R2, "replayed"),
      H3,
      "kept",
    );
    expect(p).toEqual({ rebased: [R1, R2, H3], moved: [0, 1], merged: [] });
    expect(nextLayer(stack(), HEADS, p, TRUNK_SHA)).toBeUndefined();
  });

  it("a job that leaves conflicts asks no agent; a merge after a time-out asks a merge", () => {
    const at = nextLayer(stack("leave"), HEADS, startAt(HEADS, 0), TRUNK_SHA);
    if (at === undefined) throw new Error("no layer");
    expect(layerRebaseRequest(PLACE, stack("leave"), at, FIRST, true, false).agent).toBe(false);
    const merge = layerRebaseRequest(
      PLACE,
      stack(),
      at,
      { beforeFix: false, merge: true },
      true,
      false,
    );
    expect([merge.update, merge.requesterId]).toEqual(["merge", "q/1/1/0/1~merge"]);
  });

  it.effect("goes without a tag, and the queue's front binds its own", () =>
    Effect.gen(function* () {
      const r = asked(["replayed"]);
      expect(r).not.toHaveProperty("requesterTag");
      const fake = new FakeRunner();
      expect(yield* fake.port.start(r)).toMatchObject({ _tag: "Accepted" });
      expect(fake.request("q/1/1/0/2")).toMatchObject({
        requesterTag: REQUESTER_TAG,
        base: "pr-1",
        upstream: H1,
        ontoRef: restackRef(STACK_ID, 1),
        publishMode: "createOnly",
      });
    }),
  );

  it("names the ref it goes onto in one place, which the runner takes", () => {
    expect(ONTO_JOINED).toBe("passed on");
    expect(asked(["replayed"])).toMatchObject({ ontoRef: restackRef(STACK_ID, 1) });
    expect(asked([])).toMatchObject({ ontoRef: null });
    // Without it, the runner refuses a layer above the bottom.
    expect(takenTag(withOntoRef(null, asked(["replayed"])))).toBe("Invalid");
    expect(takenTag(asked(["replayed"]))).toBe("Request");
  });

  // Unlike the Rust, on purpose: its restack branch, `mergeloop/restack-<pr>`, was a branch name a
  // repository could have, the same for every run of the stack.
  it("names a restack ref outside the branches, its own for each run of the stack", () => {
    const ref = restackRef(STACK_ID, 1);
    expect(ref).toBe(`refs/mergeloop/restack/${jobHash(STACK_ID)}/1`);
    expect(ref.startsWith("refs/heads/")).toBe(false);
    expect(jobHash(STACK_ID)).toMatch(/^[0-9a-f]{16}$/);
    expect(restackRef("R/main/1/2/0", 1)).not.toBe(ref);
    expect(jobHash(STACK_ID)).toBe(jobHash(STACK_ID));
  });

  it("refuses a stack with a PR from a fork, which the queue ejects before it asks", () => {
    const forked = {
      ...stack(),
      layers: [LAYERS[0], { ...layer(2, H2), isCrossRepository: true }],
    };
    const at = nextLayer(forked as SandboxJob, [H1, H2], startAt([H1, H2], 0), TRUNK_SHA);
    if (at === undefined) throw new Error("no layer");
    expect(() => layerRebaseRequest(PLACE, forked as SandboxJob, at, FIRST, true, false)).toThrow(
      "a stack with a fork's PR",
    );
  });
});

describe("crates/mergepatrol/src/queue.rs restack: the layers above a fix", () => {
  it("go onto the fix, from the layer above it, the layers below as they are", () => {
    const fixed = "6".repeat(40);
    const heads = [H1, fixed, H3];
    const at = nextLayer(stack(), heads, startAt(heads, 2), TRUNK_SHA);
    expect(at).toMatchObject({
      index: 2,
      head: H3,
      onto: fixed,
      below: { branch: "pr-2", upstream: fixed },
    });
  });
});

describe("crates/mergepatrol/src/queue.rs fix_and_publish: a fix on a stack's layer", () => {
  const onLayer = (index: number) =>
    fixRequest(
      PLACE,
      {
        ...fixJob(),
        stacked: true,
        layers: LAYERS,
        layer: index,
        head: HEADS[index] as string,
        base: index === 0 ? TRUNK_SHA : (HEADS[index - 1] as string),
      } as Extract<SandboxJob, { task: "fix" }>,
      false,
    );

  it("starts at the layer below as it is, on its branch, and moves its own branch", () => {
    expect(onLayer(1)).toMatchObject({
      requesterId: "q/1/1/0/2",
      prNumber: 2,
      expectedHead: H2,
      trunkSha: H1,
      base: "pr-1",
      upstream: H1,
      publishMode: "move",
      task: "fix",
    });
    expect(onLayer(0)).toMatchObject({
      prNumber: 1,
      base: null,
      upstream: null,
      trunkSha: TRUNK_SHA,
    });
    for (const i of [0, 1, 2]) expect(takenTag(onLayer(i))).toBe("Request");
  });
});

describe("a stack layer's requester id", () => {
  it("names the layer's PR besides its queue job, and reads back", () => {
    const id = requesterIdOf("o/r/main/12/345/6", { beforeFix: true, merge: true }, 13);
    expect(id).toBe("q/12/345/6/13~before-fix~merge");
    expect(fromRequesterId(id)).toEqual({
      pr: 12,
      run: 345,
      job: 6,
      layer: 13,
      variant: { beforeFix: true, merge: true },
    });
    expect(fromRequesterId("q/12/345/6")).not.toHaveProperty("layer");
    for (const bad of ["q/12/345/6/", "q/12/345/6/01", "q/12/345/6/1/2"])
      expect(fromRequesterId(bad), bad).toBeUndefined();
    const longest = requesterIdOf(
      `o/r/main/${"9".repeat(15)}/${"9".repeat(15)}/${"9".repeat(15)}`,
      { beforeFix: true, merge: true },
      999_999_999_999_999,
    );
    expect(Job.bytesOf(longest)).toBeLessThanOrEqual(82);
  });
});

describe("a stack layer's spend key", () => {
  it("is its own: no two layers' attempts, nor two attempts of one layer, share one", () => {
    const keys = new Set<number>();
    for (const pr of [1, 2, 3, 40, 41])
      for (const merge of [false, true])
        for (const attempt of [1, 2, 3])
          keys.add(layerRowAttempt(pr, { beforeFix: false, merge }, attempt));
    expect(keys.size).toBe(5 * 2 * 3);
  });

  it("is refused past the range where it is exact", () => {
    expect(layerRowAttempt(LAYER_KEY_MAX, FIRST, 1)).toBeLessThanOrEqual(Number.MAX_SAFE_INTEGER);
    expect(() => layerRowAttempt(LAYER_KEY_MAX + 1, FIRST, 1)).toThrow("past its exact range");
    expect(() => layerRowAttempt(LAYER_KEY_MAX, FIRST, 2)).toThrow("past its exact range");
  });
});
