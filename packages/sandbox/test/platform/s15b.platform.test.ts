// A rebase with a conflict, on the local platform (`platform.ts`, `README.md`), run by the real
// programs: the runner's object in local workerd; the Publisher's own program prepares it, which
// fetches the PR and its trunk from GitHub through the gate's read row and replays it, so this
// waits for a GitHub behind the gate that this platform does not yet serve, and is skipped until
// then (`waits`); the JobBox's own program (`mergeloop-job`, bundled into its image) fetches the
// PR from a repository inside its box, stops at the conflict, has a scripted fake `claude` resolve
// it, and hands back its bundle through the gate and the mailbox; the runner checks done's files
// with the job program's own check, and takes the bundle on to publishing.
//
// What stands in for GitHub: the JobBox's repository is a fixture bundle copied into the box, its
// path the spec's clone URL, so its fetch does not go through the gate; the Publisher's does, and
// nothing answers it here yet. GitHub through the gate, and the branch moved, come later. The test's
// fields go over the runner's spec (`README.md`).
//
// Docker: the JobBox and the Publisher built (cached while their files are unchanged), each with
// a test-only layer over it, boxes at two CPUs. Run alone: `pnpm --filter @mergeloop/sandbox
// test:platform`.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import { it } from "vitest";
import { bundleOne } from "../../../images/bundle.ts";
import { testCa } from "../../../images/test/support/docker.ts";
import * as JR from "../../src/JobRunner.ts";
import type * as R from "../../src/runner.ts";
import { requestOf } from "../support/request.ts";
import { JOBBOX, jobbox, PUBLISHER, publisher, testLayer } from "./images.ts";
import * as P from "./platform.ts";
import Stack from "./stack.ts";

const FIXTURES = fileURLToPath(new URL("../../../job/test/fixtures/git/", import.meta.url));
const REPOS = JSON.parse(readFileSync(join(FIXTURES, "repos.json"), "utf8")) as Record<
  string,
  Record<string, string>
>;
const CONFLICT = REPOS.conflict as { main: string; pr: string };
/** Where the fixture repository sits inside the box: the spec's clone URL. */
const REPO_IN_BOX = "/opt/mergeloop-fixture/conflict.bundle";
/** The file both sides change, as the agent leaves it resolved. */
const RESOLVED = "a\nfrom main\nfrom the pr\nc\n";

/**
 * A scripted `claude`: it takes its prompt, resolves the fixture's one conflict as the recorded
 * fake of the job's own tests does, and says so as Claude Code's stream does. It calls no model.
 */
const FAKE_CLAUDE = `#!/bin/sh
cat >/dev/null
printf '${RESOLVED.replace(/\n/g, "\\n")}' > shared.txt
echo '{"type": "assistant"}'
echo '{"type": "result", "result": "Resolved.", "modelUsage": {"claude-opus-5-5": {"inputTokens": 10000, "outputTokens": 4000, "cacheReadInputTokens": 0, "cacheCreationInputTokens": 0, "cacheCreationEphemeral5mInputTokens": 0, "cacheCreationEphemeral1hInputTokens": 0}}}'
`;

const JOBBOX_FAKE = "mergeloop-images/jobbox:test-fake-claude";
const PUBLISHER_REAL = "mergeloop-images/publisher:test-program";

/**
 * What it waits for before it can run: the Publisher's own program fetches the PR and its trunk
 * from GitHub through the gate, and this platform has no GitHub there. Set it to `undefined` once
 * one stands in for GitHub behind the gate.
 */
const waits: string | undefined = "a stand-in for GitHub behind the gate";
const absent = waits === undefined ? P.dockerAbsent() : `it waits for ${waits}`;

const { test, beforeAll, afterAll, deploy, destroy } = Test.make({
  providers: Cloudflare.providers(),
  dev: true,
});

let platform: P.Platform;
let ca: ReturnType<typeof testCa>;
let workerUrl = "";

const sleep = (ms: number) => Effect.promise(() => new Promise((r) => setTimeout(r, ms)));

const setUp = beforeAll(
  Effect.gen(function* () {
    if (absent !== undefined) return;
    const built = (yield* Effect.promise(jobbox)) + publisher();
    // The JobBox with the fake in place of Claude Code, and the repository inside it.
    testLayer(
      JOBBOX,
      [
        "RUN --network=none rm /usr/local/bin/claude",
        "COPY --chmod=0755 claude /usr/local/bin/claude",
        // No `--chmod`: it would set the directory it makes too, which the program could not enter.
        `COPY conflict.bundle ${REPO_IN_BOX}`,
      ],
      {
        claude: FAKE_CLAUDE,
        "conflict.bundle": readFileSync(join(FIXTURES, "repos/conflict.bundle")),
      },
      JOBBOX_FAKE,
    );
    // The Publisher with its own program in place of its stub, bundled as the JobBox's is.
    const dir = mkdtempSync(join(tmpdir(), "mergeloop-publisher-program-"));
    try {
      const file = join(dir, "mergeloop-publisher.mjs");
      yield* Effect.promise(() =>
        bundleOne(fileURLToPath(new URL("../../../publisher/src/main.ts", import.meta.url)), file),
      );
      testLayer(
        PUBLISHER,
        ["COPY --chmod=0755 mergeloop-publisher.mjs /usr/local/bin/mergeloop-publisher"],
        { "mergeloop-publisher.mjs": readFileSync(file) },
        PUBLISHER_REAL,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    console.log(`the JobBox and the Publisher built in ${built} s, then their test layers`);
    ca = testCa();
    platform = yield* Effect.promise(() =>
      P.start({
        images: { jobbox: JOBBOX_FAKE, publisher: PUBLISHER_REAL },
        ca: ca.path,
        relayImage: JOBBOX,
        gate: () => workerUrl,
      }),
    );
    const { url } = yield* deploy(Stack);
    workerUrl = url;
  }),
  { timeout: 1_800_000 },
);
afterAll(
  Effect.gen(function* () {
    if (absent !== undefined) return;
    yield* Effect.promise(() => platform?.close() ?? Promise.resolve());
    ca?.done();
    yield* destroy(Stack);
  }),
);

/** A call to the Worker: its JSON answer, or a failure with its text. */
const post = <A>(path: string, body: unknown) =>
  Effect.gen(function* () {
    const res = yield* HttpClient.post(`${workerUrl}${path}`, {
      body: HttpBody.text(JSON.stringify(body), "application/json"),
    });
    const text = yield* res.text;
    if (res.status !== 200) return yield* Effect.die(new Error(`${path}: ${res.status} ${text}`));
    return JSON.parse(text) as A;
  });

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

if (absent !== undefined)
  it.skip(`a rebase's conflict on the local platform cannot run: ${absent}`, () => {});
else {
  test(
    "a rebase's conflict is resolved by the job's own program and its agent, and its bundle is checked and handed on",
    Effect.gen(function* () {
      yield* setUp;
      const request = requestOf("rebase");
      const name = yield* JR.digestOf(request);
      yield* post(`/runner/${name}/configure`, [
        {
          control: platform.control,
          run: [],
          checked: true,
          spec: {
            clone_url: REPO_IN_BOX,
            head_ref: "refs/heads/pr",
            head_sha: CONFLICT.pr,
            trunk: "main",
            trunk_sha: CONFLICT.main,
          },
        },
      ]);
      yield* post("/start", request);
      let log: Array<string> = [];
      for (let i = 0; i < 300 && !log.includes("start publisher 1/3"); i++) {
        yield* sleep(1_000);
        log = yield* post<Array<string>>(`/runner/${name}/log`, []);
        if (log.some((l) => l.startsWith("check ") && l !== "check accepted")) break;
      }
      const status = yield* post<{ state: R.State } | null>(`/runner/${name}/status`, []);
      if (!log.includes("start publisher 1/3"))
        console.log(
          JSON.stringify(
            {
              status,
              log,
              routed: platform.routed,
              publisher: platform.logs(name, 1, 1),
              box: platform.logs(name, 1, 2),
            },
            null,
            2,
          ),
        );
      // Prepared by the Publisher's own program (`Conflict`), then the JobBox, then publishing.
      expect(log.indexOf("start publisher 1/1")).toBe(0);
      expect(log.indexOf("stop 1/1")).toBeGreaterThan(0);
      expect(log.indexOf("start jobbox 1/2")).toBeGreaterThan(log.indexOf("stop 1/1"));
      expect(log).toContain("check accepted");
      expect(log).toContain("start publisher 1/3");
      // Stopped: gone, with its disk.
      expect(platform.exists(name, 1, 2)).toBe(false);

      // The bundle the box handed back: the PR's commit replayed onto the trunk, resolved.
      const bundle = yield* post<string | null>(`/runner/${name}/partBytes`, [
        { attempt: 1, run: 2, name: "result.bundle", seq: 0 },
      ]);
      expect(bundle).not.toBeNull();
      const dir = mkdtempSync(join(tmpdir(), "mergeloop-s15b-"));
      try {
        writeFileSync(join(dir, "result.bundle"), Buffer.from(bundle ?? "", "base64"));
        git(dir, "clone", "-q", join(FIXTURES, "repos/conflict.bundle"), "repo");
        const repo = join(dir, "repo");
        git(repo, "fetch", "-q", "origin", "main");
        git(repo, "bundle", "verify", "-q", join(dir, "result.bundle"));
        const head =
          git(repo, "bundle", "list-heads", join(dir, "result.bundle")).split(" ")[0] ?? "";
        git(repo, "fetch", "-q", join(dir, "result.bundle"), head);
        expect(git(repo, "show", `${head}:shared.txt`)).toBe(RESOLVED.trimEnd());
        // The PR's commit after the conflict, which the agent never saw: replayed as it was.
        expect(git(repo, "show", `${head}:other.txt`)).toBe(
          git(repo, "show", `${CONFLICT.pr}:other.txt`),
        );
        // On the trunk: every commit it has that the trunk has not is the PR's, replayed.
        expect(git(repo, "merge-base", head, CONFLICT.main)).toBe(CONFLICT.main);
        expect(git(repo, "rev-list", "--count", `${CONFLICT.main}..${head}`)).toBe(
          git(repo, "rev-list", "--count", `${CONFLICT.main}..${CONFLICT.pr}`),
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      // What the JobBox's program reported, as the check took it.
      const result = JSON.parse(
        (yield* post<string | null>(`/runner/${name}/part`, [
          // Its second part: the bundle went first.
          { attempt: 1, run: 2, name: "result.json", seq: 1 },
        ])) ?? "{}",
      ) as { outcome: { type: string }; events: Array<{ kind: string }> };
      expect(result.outcome).toEqual({ type: "done" });
      expect(result.events.map((e) => e.kind)).toContain("rebased");
    }),
    { timeout: 600_000 },
  );
}
