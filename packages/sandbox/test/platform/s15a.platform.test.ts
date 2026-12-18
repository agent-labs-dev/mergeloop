// The first job's plumbing end to end on the local platform (`platform.ts`, `README.md`): the
// runner's object in local workerd starts a JobBox from the stub image on Docker; the stub fetches
// its spec through the relay, the router, the real gate and the mailbox over HTTP, reports, and
// calls done; the runner stops the container, which is gone. Once as it goes, once with the object
// evicted mid-run. And from inside a box: nothing but the relay is reached.
//
// Docker: the JobBox and the stub's layer over it (cached while unchanged), boxes at two
// CPUs. Run alone: `pnpm --filter @mergeloop/sandbox test:platform`.

import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Test from "@alchemy.run/test/Vitest";
import { expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import { it } from "vitest";
import { testCa } from "../../../images/test/support/docker.ts";
import * as JR from "../../src/JobRunner.ts";
import type * as J from "../../src/job.ts";
import type * as R from "../../src/runner.ts";
import { requestOf } from "../support/request.ts";
import { JOBBOX_STUB as JOBBOX, jobbox } from "./images.ts";
import * as P from "./platform.ts";
import Stack from "./stack.ts";

const absent = P.dockerAbsent();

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
    // The JobBox, from the builder's cache when unchanged, with the stub over its program.
    const seconds = yield* Effect.promise(jobbox);
    console.log(`the JobBox and its stub's layer built in ${seconds} s`);
    ca = testCa();
    platform = yield* Effect.promise(() =>
      P.start({
        images: { jobbox: JOBBOX, publisher: JOBBOX },
        ca: ca.path,
        relayImage: JOBBOX,
        gate: () => workerUrl,
      }),
    );
    const { url } = yield* deploy(Stack);
    workerUrl = url;
  }),
  { timeout: 900_000 },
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

/** A probe the stub runs inside its box, and reports: a request to `url`, its status or failed. */
const probe = (url: string, method = "GET") => [
  "node",
  "-e",
  `fetch(${JSON.stringify(url)},{method:${JSON.stringify(method)},signal:AbortSignal.timeout(8000)}).then(r=>console.log(r.status),()=>{console.log("failed");process.exit(3)})`,
];

/** The denials the runner recorded for the job, as `host reason` each. */
const deniedOf = (name: string) =>
  Effect.map(
    post<{ denials: number; denied: Array<[string, unknown]> } | null>(
      `/runner/${name}/budget`,
      [],
    ),
    (b) => ({ count: b?.denials ?? 0, kinds: (b?.denied ?? []).map(([key]) => key) }),
  );

/** Starts `request` on its runner, configured first, and waits until the job has been delivered. */
const run = (
  request: J.Request,
  during?: (name: string) => Effect.Effect<void, unknown, HttpClient.HttpClient>,
) =>
  Effect.gen(function* () {
    yield* setUp;
    const name = yield* JR.digestOf(request);
    yield* post(`/runner/${name}/configure`, [
      {
        control: platform.control,
        run: [
          // Its spec again: the gate lets it through, and the mailbox serves it once.
          probe("http://job.mergeloop.internal/jobs/self/spec"),
          // A query its rows do not allow, and the other role's route: each refused by the gate.
          probe("http://job.mergeloop.internal/jobs/self/spec?x=1"),
          probe("http://job.mergeloop.internal/jobs/self/fetched", "POST"),
        ],
      },
    ]);
    yield* post("/start", request);
    if (during !== undefined) yield* Effect.orDie(during(name));
    let status: { state: R.State } | undefined;
    for (let i = 0; i < 150; i++) {
      status = yield* post<{ state: R.State } | null>(`/runner/${name}/status`, []).pipe(
        Effect.map((s) => s ?? undefined),
        Effect.orElseSucceed(() => undefined),
      );
      if (status?.state === "Notifying" || status?.state === "Delivered") break;
      yield* sleep(1_000);
    }
    const log = yield* post<Array<string>>(`/runner/${name}/log`, []);
    if (status?.state !== "Notifying" || log.at(-1) !== "deliver 1 output")
      console.log(
        JSON.stringify(
          { status, log, routed: platform.routed, box: platform.logs(name, 1, 1) },
          null,
          2,
        ),
      );
    const report = yield* post<string | null>(`/runner/${name}/part`, [
      { attempt: 1, run: 1, name: "result.json", seq: 0 },
    ]);
    return { name, status, log, report };
  });

if (absent !== undefined) it.skip(`the first JobBox run needs Docker: ${absent}`, () => {});
else {
  test(
    "a JobBox from the stub image fetches its spec through the router and the mailbox, and is stopped",
    Effect.gen(function* () {
      const r = yield* run(requestOf("review"));
      expect(r.status?.state).toBe("Notifying");
      expect(r.log).toContain("start jobbox 1/1");
      expect(r.log.at(-1)).toBe("deliver 1 output");
      // Stopped: gone, with its disk.
      expect(platform.exists(r.name, 1, 1)).toBe(false);
      // What the stub reported, from inside its box.
      const report = JSON.parse(r.report ?? "{}") as {
        ran: Array<{ status: number | null; out: string }>;
      };
      // The mailbox reached through the gate (its spec served already), and the two the gate's rows
      // refuse, refused there, each recorded as the runner records a denial.
      expect(report.ran.map((x) => x.out)).toEqual(["410", "403", "403"]);
      const denied = yield* deniedOf(r.name);
      expect(denied.count).toBe(2);
      expect(denied.kinds.every((k) => k.startsWith("job.mergeloop.internal"))).toBe(true);
    }),
    { timeout: 300_000 },
  );

  test(
    "the same, with the object evicted mid-run: the run goes on and ends as it would have",
    Effect.gen(function* () {
      const request = requestOf("review", { requesterId: "evicted-mid-run" });
      platform.hold("/jobs/self/done");
      const r = yield* run(request, (name) =>
        Effect.gen(function* () {
          // The box has reported and asks done: the object is evicted under it, then done goes on.
          for (let i = 0; i < 300 && !platform.holds("/jobs/self/done"); i++) yield* sleep(500);
          expect(platform.holds("/jobs/self/done")).toBe(true);
          const before = yield* post<string>(`/runner/${name}/instance`, []);
          yield* Effect.exit(post(`/runner/${name}/evict`, []));
          // Another instance of the object answers now: the eviction happened.
          expect(yield* post<string>(`/runner/${name}/instance`, [])).not.toBe(before);
          platform.release("/jobs/self/done");
        }),
      );
      expect(r.status?.state).toBe("Notifying");
      expect(r.log.filter((l) => l === "start jobbox 1/1")).toHaveLength(1);
      expect(r.log.at(-1)).toBe("deliver 1 output");
      expect(platform.exists(r.name, 1, 1)).toBe(false);
    }),
    { timeout: 300_000 },
  );

  test(
    "an external request whose window has closed is refused by the gate, given no token, and recorded",
    Effect.gen(function* () {
      const request = requestOf("review", { requesterId: "refused-outside" });
      platform.hold("/jobs/self/done");
      try {
        yield* run(request, (name) =>
          Effect.gen(function* () {
            // The box has used the mailbox (its read window closed) and waits on done: still live.
            for (let i = 0; i < 300 && !platform.holds("/jobs/self/done"); i++) yield* sleep(500);
            const props = platform.propsOf(name, 1, 1) as Record<string, unknown>;
            // As the router hands on a request for GitHub, were the platform to deliver one.
            const res = yield* HttpClient.get(`${workerUrl}/gate`, {
              headers: {
                "x-mergeloop-props": JSON.stringify({ ...props, host: "github.com" }),
                "x-mergeloop-url": "https://github.com/o/r.git/info/refs?service=git-upload-pack",
              },
            });
            expect(res.status).toBe(403);
            expect(yield* res.text).toContain("window");
            const denied = yield* deniedOf(name);
            expect(denied.kinds.some((k) => k.startsWith("github.com"))).toBe(true);
            platform.release("/jobs/self/done");
          }),
        );
      } finally {
        platform.release("/jobs/self/done");
      }
    }),
    { timeout: 300_000 },
  );
}
