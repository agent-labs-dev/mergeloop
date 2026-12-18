// The local platform on its own (`platform.ts`, `README.md`), with a fake gate where the Worker
// will be: boxes started from the JobBox's stub image through the control, their requests handed on
// with the props bound to them and nothing they send, no route out but the relay, and a box gone
// once it is stopped or its attempt destroyed.
//
// Docker: one image built (the JobBox's stub, cached while its files are unchanged), boxes at two
// CPUs. Run alone: `pnpm --filter @mergeloop/sandbox test:platform`.

import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { build, CONTEXT, testCa } from "../../../images/test/support/docker.ts";
import * as P from "./platform.ts";

const JOBBOX = "mergeloop-images/jobbox:test";

/** What the fake gate was handed: the props and URL the router named, the headers it passed. */
interface Seen {
  readonly props: Record<string, unknown>;
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: string;
}

const seen: Array<Seen> = [];
/** The spec the fake gate serves a box, by its nonce. */
const specs = new Map<string, unknown>();

const read = (req: IncomingMessage) =>
  new Promise<string>((done) => {
    let b = "";
    req.on("data", (c) => {
      b += c;
    });
    req.on("end", () => done(b));
  });

// The fake gate: records each request, serves the spec its nonce names, and takes the rest.
const gate = createServer((req, res) => {
  void (async () => {
    const body = await read(req);
    const props = JSON.parse(String(req.headers["x-mergeloop-props"] ?? "{}"));
    const url = String(req.headers["x-mergeloop-url"] ?? "");
    seen.push({ props, url, headers: req.headers, body });
    if (url.endsWith("/jobs/self/spec"))
      return res.writeHead(200).end(JSON.stringify(specs.get(String(props.nonce)) ?? {}));
    res.writeHead(200).end("{}");
  })();
});

let platform: P.Platform;
let ca: ReturnType<typeof testCa>;

beforeAll(async () => {
  const b = build(join(CONTEXT, "jobbox/Dockerfile"), JOBBOX);
  if (b.status !== 0) throw new Error(`the JobBox's build failed:\n${b.stderr.slice(-4000)}`);
  console.log(`the JobBox's stub image built in ${b.seconds} s`);
  ca = testCa();
  await new Promise<void>((up) => gate.listen(0, "127.0.0.1", () => up()));
  const port = (gate.address() as AddressInfo).port;
  platform = await P.start({
    images: { jobbox: JOBBOX, publisher: JOBBOX },
    ca: ca.path,
    relayImage: JOBBOX,
    gate: () => `http://127.0.0.1:${port}`,
  });
}, 900_000);

afterAll(async () => {
  await platform?.close();
  ca?.done();
  await new Promise<void>((down) => gate.close(() => down()));
});

/** A call to the control, as the runner's containers port makes it. */
const control = async (path: string, body: unknown) => {
  const res = await fetch(`${platform.control}${path}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  return (await res.json()) as Record<string, unknown>;
};

const until = async (what: () => boolean, ms = 240_000) => {
  for (const end = Date.now() + ms; Date.now() < end; )
    if (what()) return;
    else await new Promise((r) => setTimeout(r, 500));
  throw new Error("timed out");
};

/** A probe the stub runs inside its box, and reports: a request to `url`, its status or failed. */
const probe = (url: string, headers: Record<string, string> = {}) => [
  "node",
  "-e",
  `fetch(${JSON.stringify(url)},{headers:${JSON.stringify(headers)},signal:AbortSignal.timeout(8000)}).then(r=>console.log(r.status),()=>{console.log("failed");process.exit(3)})`,
];

it("hands a box's requests on with its own props, whatever it sends, and has no route out but the relay", async () => {
  const props = { role: "job", nonce: "1/1" };
  specs.set("1/1", {
    run: [
      probe("http://job.mergeloop.internal/jobs/self/whoami", {
        "x-mergeloop-props": JSON.stringify({ role: "publisher", nonce: "9/9" }),
        "x-mergeloop-from": "10.0.0.9",
      }),
      probe(`http://host.docker.internal:${platform.routerPort}/`),
      probe("http://198.51.100.7/"),
      probe("http://example.com/"),
    ],
  });
  expect(await control("/start", { key: "docker-test-a", attempt: 1, run: 1, props })).toEqual({
    started: true,
  });
  await until(() => seen.some((s) => s.url.endsWith("/jobs/self/done")));

  const mine = seen.filter((s) => s.props.nonce === "1/1");
  expect(mine.map((s) => s.url)).toEqual([
    "http://job.mergeloop.internal/jobs/self/spec",
    "http://job.mergeloop.internal/jobs/self/whoami",
    "http://job.mergeloop.internal/jobs/self/files/result.json",
    "http://job.mergeloop.internal/jobs/self/done",
  ]);
  // Each with the props bound at start, and none of the headers the box sent to name another.
  for (const s of mine) {
    expect(s.props).toEqual({ ...props, host: "job.mergeloop.internal" });
    expect(s.headers["x-mergeloop-from"]).toBeUndefined();
  }
  const report = JSON.parse(mine[2]?.body ?? "{}") as {
    ran: Array<{ status: number | null; out: string }>;
  };
  const [mailbox, router, outside, dns] = report.ran;
  expect(mailbox).toMatchObject({ status: 0, out: "200" });
  // Nothing else: not the router behind the relay, not an address out, not a name out.
  expect(router).toMatchObject({ status: 3, out: "failed" });
  expect(outside).toMatchObject({ status: 3, out: "failed" });
  expect(dns).toMatchObject({ status: 3, out: "failed" });

  // Stopped: gone, with its disk.
  await control("/stop", { key: "docker-test-a", attempt: 1, run: 1 });
  expect(platform.exists("docker-test-a", 1, 1)).toBe(false);
}, 300_000);

it("answers a box's state, and removes every box of an attempt it destroys and no other", async () => {
  const box = (attempt: number, run: number) => ({
    key: "docker-test-b",
    attempt,
    run,
    props: { role: "job", nonce: `${attempt}/${run}` },
  });
  for (const [a, r] of [
    [2, 1],
    [2, 2],
    [3, 1],
  ] as const) {
    specs.set(`${a}/${r}`, { hold: true });
    expect(await control("/start", box(a, r))).toEqual({ started: true });
  }
  // Each has its spec and holds there, running.
  await until(() =>
    ["2/1", "2/2", "3/1"].every((n) =>
      seen.some((s) => s.props.nonce === n && s.url.endsWith("/spec")),
    ),
  );
  expect(await control("/status", box(2, 1))).toEqual({ running: true });
  // A start of a box already running starts nothing new.
  expect(await control("/start", box(2, 1))).toEqual({ started: true });

  await control("/destroyAttempt", { key: "docker-test-b", attempt: 2 });
  expect(platform.exists("docker-test-b", 2, 1)).toBe(false);
  expect(platform.exists("docker-test-b", 2, 2)).toBe(false);
  expect(await control("/status", box(2, 1))).toEqual({ running: false });
  expect(await control("/status", box(3, 1))).toEqual({ running: true });

  await control("/destroy", box(3, 1));
  expect(platform.exists("docker-test-b", 3, 1)).toBe(false);
  // Each was asked of the control once.
  expect(
    platform.asked.map((a) => a.what).filter((w) => w === "/destroyAttempt" || w === "/destroy"),
  ).toEqual(["/destroyAttempt", "/destroy"]);
}, 300_000);
