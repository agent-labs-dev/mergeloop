// A stack layer's upstream and the layer below's branch: the branch's ref is pinned at the spec's
// `baseSha`, and the layer's own commits start at `upstream`, an ancestor of it: the same commit,
// or the layer below's head before commits added to it (MergeLoop's own fix). Before `fetched`,
// the branch at another commit is `Moved`, and an upstream not on it is `NotBelow`.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Moved, prepared } from "../src/prepare.ts";
import { type Fetch, NotBelow } from "../src/publishing.ts";
import { plain, scratch } from "./support.ts";

let s: ReturnType<typeof scratch>;
let source: string;
beforeEach(() => {
  s = scratch();
  source = join(s.dir, "source");
  mkdirSync(source);
  plain(source, ["init", "-q", "-b", "main"]);
});
afterEach(() => s.done());

const commit = (from: string | null, message: string) => {
  if (from !== null) plain(source, ["checkout", "-q", "--detach", from]);
  plain(source, ["commit", "-q", "--allow-empty", "-m", message]);
  return plain(source, ["rev-parse", "HEAD"]);
};

/** A stack: the layer below at `lower` before a fix, the fix on it, the layer on `lower`. */
const stack = () => {
  const base = commit(null, "base");
  const lower = commit(base, "layer 1");
  const fixed = commit(lower, "layer 1 fixed");
  const onto = commit(base, "layer 1 rebased");
  const head = commit(lower, "layer 2");
  plain(source, ["update-ref", "refs/heads/lower", fixed]);
  plain(source, ["update-ref", "refs/heads/upper", head]);
  plain(source, ["update-ref", "refs/mergeloop/restack/0123abcd/1", onto]);
  return { base, lower, fixed, onto, head };
};

const specOf = (
  st: ReturnType<typeof stack>,
  more: Partial<Publisher.PreparingSpec>,
): Publisher.PreparingSpec => ({
  phase: "preparing",
  repo: "o/r",
  pr: 2,
  head: st.head,
  onto: st.onto,
  upstream: st.lower,
  baseSha: st.fixed,
  update: "rebase",
  refs: {
    head: "refs/heads/upper",
    onto: "refs/mergeloop/restack/0123abcd/1",
    upstream: "refs/heads/lower",
  },
  ...more,
});

const fetch: Fetch = async (repo, _url, refs) => {
  plain(s.dir, ["--git-dir", repo.gitDir, "fetch", "-q", source, ...refs.map((r) => `+${r}:${r}`)]);
};

const run = async (spec: Publisher.PreparingSpec) => {
  const work = join(s.dir, `work-${Math.random().toString(36).slice(2)}`);
  mkdirSync(work);
  let said = 0;
  const r = await prepared(
    {
      work,
      fetch,
      fetched: async () => {
        said++;
      },
    },
    spec,
  ).then(
    (replayed) => ({ replayed }),
    (e: unknown) => ({ failed: e }),
  );
  return { ...r, said };
};

describe("a layer's upstream, on the layer below's branch", () => {
  it("is taken where it is the layer below's head before a fix added to it: the branch pinned after", async () => {
    const st = stack();
    const r = await run(specOf(st, {}));
    expect(r.said).toBe(1);
    expect("replayed" in r).toBe(true);
  });

  it("is taken where it is the branch's head itself", async () => {
    const st = stack();
    plain(source, ["update-ref", "refs/heads/lower", st.lower]);
    expect((await run(specOf(st, { baseSha: st.lower }))).said).toBe(1);
  });

  it("is refused before fetched where it is not on the branch", async () => {
    const st = stack();
    const elsewhere = commit(st.base, "not the layer below");
    const r = await run(specOf(st, { upstream: elsewhere }));
    expect(r.said).toBe(0);
    expect("failed" in r && r.failed).toBeInstanceOf(NotBelow);
  });

  it("is refused before fetched where the branch is not at the commit it is pinned at", async () => {
    const st = stack();
    const r = await run(specOf(st, { baseSha: st.lower }));
    expect(r.said).toBe(0);
    expect("failed" in r && r.failed).toBeInstanceOf(Moved);
    expect("failed" in r && (r.failed as Error).message).toBe(
      `refs/heads/lower was fetched at ${st.fixed}, not ${st.lower}`,
    );
  });
});
