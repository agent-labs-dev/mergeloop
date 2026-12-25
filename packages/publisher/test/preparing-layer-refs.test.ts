// A layer's preparing spec must fetch and pin all three refs before closing the read window.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Publisher } from "@mergeloop/protocol";
import { describe, expect, it } from "vitest";
import { main } from "../src/main.ts";
import { Moved, prepared } from "../src/prepare.ts";
import type { Fetch } from "../src/publishing.ts";
import { plain, scratch } from "./support.ts";

describe("a layer's preparing fetch", () => {
  for (const entry of ["program", "helper"] as const)
    it(`${entry} fetches and pins upstream before saying fetched`, async () => {
      const s = scratch();
      try {
        const source = join(s.dir, "source");
        const work = join(s.dir, "work");
        mkdirSync(source);
        mkdirSync(work);
        plain(source, ["init", "-q", "-b", "lower"]);
        plain(source, ["commit", "-q", "--allow-empty", "-m", "lower"]);
        const upstream = plain(source, ["rev-parse", "HEAD"]);
        plain(source, ["checkout", "-q", "-b", "upper"]);
        plain(source, ["commit", "-q", "--allow-empty", "-m", "upper"]);
        const head = plain(source, ["rev-parse", "HEAD"]);
        const ontoRef = "refs/mergeloop/restack/0123abcd/1";
        plain(source, ["update-ref", ontoRef, upstream]);
        // The layer below moved after the request was made. Its named ref must be pinned,
        // even though the replay will eventually answer Conflict for any stack layer.
        plain(source, ["update-ref", "refs/heads/lower", head]);
        const spec: Publisher.PreparingSpec = {
          phase: "preparing",
          repo: "o/r",
          pr: 2,
          head,
          onto: upstream,
          upstream,
          baseSha: upstream,
          update: "rebase",
          refs: { head: "refs/heads/upper", onto: ontoRef, upstream: "refs/heads/lower" },
        };
        const fetchedRefs: string[] = [];
        const fetch: Fetch = async (repo, _url, refs) => {
          fetchedRefs.push(...refs);
          plain(source, [
            "--git-dir",
            repo.gitDir,
            "fetch",
            "-q",
            source,
            ...refs.map((ref) => `+${ref}:${ref}`),
          ]);
        };
        const posted: string[] = [];
        if (entry === "program") {
          const send = (async (_url: string, init?: RequestInit) => {
            if (init?.method === "POST") posted.push(_url);
            return new Response(init?.method === "POST" ? "{}" : JSON.stringify(spec));
          }) as unknown as typeof globalThis.fetch;
          const code = await main(["--remote", "http://mailbox/jobs/self", "--work", work], {
            send,
            fetch,
          });
          expect.soft(code).toBe(1);
        } else {
          await expect
            .soft(prepared({ work, fetch, fetched: async () => void posted.push("fetched") }, spec))
            .rejects.toBeInstanceOf(Moved);
        }
        expect.soft(fetchedRefs).toEqual([spec.refs.head, ontoRef, spec.refs.upstream]);
        expect(posted).toEqual([]);
      } finally {
        s.done();
      }
    });
});
