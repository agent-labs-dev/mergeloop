// A relative --work must name the same repository for the program and its git children.
import { existsSync, mkdirSync, mkdtempSync, rmdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Git, Main } from "../src/index.ts";

it("reaches the phase's fetch with a usable repository under a relative --work", async () => {
  // Keep both possible resolutions inside scratch directories, even when run as root.
  const absolute = mkdtempSync("/tmp/publisher-relative-work-");
  const work = absolute.slice(1);
  mkdirSync(work, { recursive: true });
  let fetched = false;
  let said = "";
  try {
    const spec = {
      phase: "push",
      repo: "o/r",
      pr: 7,
      fork: "someone/r",
      branch: "feature",
      before: "1".repeat(40),
      after: "2".repeat(40),
      ref: "refs/mergepatrol/publish/7",
    };
    const send = (async () => new Response(JSON.stringify(spec))) as typeof fetch;
    await Main.main(
      ["--remote", "http://m/jobs/self", "--work", work],
      {
        send,
        fetch: async (repo) => {
          expect(existsSync(join(repo.gitDir, "config"))).toBe(true);
          expect(await Git.text(repo, ["rev-parse", "--is-bare-repository"])).toBe("true");
          fetched = true;
          throw new Error("fetch reached; no network needed");
        },
      },
      (text) => {
        said += text;
      },
    );
    expect(fetched, said).toBe(true);
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(absolute, { recursive: true, force: true });
    try {
      rmdirSync("tmp");
    } catch {
      /* Other tests may have their own scratch directories. */
    }
  }
});
