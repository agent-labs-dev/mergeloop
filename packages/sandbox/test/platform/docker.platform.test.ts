// The local platform on its own (`platform.ts`, `README.md`), with a fake gate where the Worker
// will be: boxes started from the JobBox's stub image through the control, their requests handed on
// with the props bound to them and nothing they send; from inside a box, nothing reached but the
// relay, and through it only the hosts its role has; one box unable to reach another; a box gone
// once it is stopped or its attempt destroyed; nothing left behind by a start that fails or a run
// stopped by a signal.
//
// Docker: one image built (the JobBox's stub, cached while its files are unchanged), boxes at two
// CPUs. Run alone: `pnpm --filter @mergeloop/sandbox test:platform`. Skipped, with its reason, on a
// machine with no Docker.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { build, CONTEXT, testCa } from "../../../images/test/support/docker.ts";
import * as P from "./platform.ts";

const JOBBOX = "mergeloop-images/jobbox:test";
const absent = P.dockerAbsent();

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

// The fake gate: records each request; refuses a URL with a port, as the gate does; serves the spec
// its nonce names; and takes the rest.
const gate = createServer((req, res) => {
  void (async () => {
    const body = await read(req);
    const props = JSON.parse(String(req.headers["x-mergeloop-props"] ?? "{}"));
    const url = String(req.headers["x-mergeloop-url"] ?? "");
    seen.push({ props, url, headers: req.headers, body });
    if (new URL(url).port !== "" || /^http:\/\/[^/]*:/.test(url)) return res.writeHead(403).end();
    if (url.endsWith("/jobs/self/spec"))
      return res.writeHead(200).end(JSON.stringify(specs.get(String(props.nonce)) ?? {}));
    res.writeHead(200).end("{}");
  })();
});

/** Labelled networks and containers of the platform's on this machine: what is left behind. */
const leftovers = () =>
  [
    ...P.sh([
      "docker",
      "ps",
      "-a",
      "--format",
      "{{.Names}}",
      "--filter",
      `label=${P.PREFIX}`,
    ]).stdout.split("\n"),
    ...P.sh([
      "docker",
      "network",
      "ls",
      "--format",
      "{{.Name}}",
      "--filter",
      `label=${P.PREFIX}`,
    ]).stdout.split("\n"),
  ].filter(Boolean);

/**
 * A probe the stub runs inside its box, and reports: a request to `url` (with `headers`, `Host`
 * among them if given), `ok <status>`, or `failed <why>`: the error's code, or `TIMEOUT`.
 */
const probe = (url: string, headers: Record<string, string> = {}) => [
  "node",
  "-e",
  `const u=new URL(${JSON.stringify(url)});const r=require("http").request({host:u.hostname,port:u.port||80,path:u.pathname+u.search,headers:${JSON.stringify(headers)},timeout:8000},s=>{console.log("ok "+s.statusCode);s.resume()});r.on("timeout",()=>{console.log("failed TIMEOUT");process.exit(3)});r.on("error",e=>{console.log("failed "+(e.code||e.message));process.exit(3)});r.end()`,
];
/** A probe that looks a name up, and reports `ok <address>` or `failed <why>`. */
const lookup = (name: string) => [
  "node",
  "-e",
  `require("dns").lookup(${JSON.stringify(name)},(e,a)=>{if(e){console.log("failed "+e.code);process.exit(3)}console.log("ok "+a)})`,
];

/** Why a way out is closed when the network gives no route at all: never a timeout. */
const UNREACHABLE = /^failed (ENETUNREACH|EHOSTUNREACH)$/;
/** Why a name out is closed: it does not resolve. */
const UNRESOLVED = /^failed (ENOTFOUND|EAI_AGAIN)$/;

if (absent !== undefined) it.skip(`the local platform needs Docker: ${absent}`, () => {});
else
  describe("the local platform", () => {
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

    /** What the stub reported it ran, from the result it posted for `nonce`. */
    const ranBy = (nonce: string) => {
      const r = seen.find((s) => s.props.nonce === nonce && s.url.endsWith("/files/result.json"));
      return (
        (JSON.parse(r?.body ?? "{}") as { ran?: Array<{ out: string }> }).ran?.map((x) => x.out) ??
        []
      );
    };

    it("hands a box's requests on with its own props, whatever it sends, and only for its role's hosts", async () => {
      const props = { role: "job", nonce: "1/1" };
      specs.set("1/1", {
        run: [
          probe("http://job.mergeloop.internal/jobs/self/whoami", {
            "x-mergeloop-props": JSON.stringify({ role: "publisher", nonce: "9/9" }),
            "x-mergeloop-from": "10.0.0.9",
          }),
          // Hosts the relay answers this box for, and those it does not deliver.
          probe("http://job.mergeloop.internal/jobs/self/whoami", {
            host: "models.mergeloop.internal",
          }),
          probe("http://job.mergeloop.internal/jobs/self/whoami", { host: "elsewhere.test" }),
          probe("http://job.mergeloop.internal/jobs/self/whoami", {
            host: "job.mergeloop.internal:80",
          }),
        ],
      });
      expect(await control("/start", { key: "docker-test-a", attempt: 1, run: 1, props })).toEqual({
        started: true,
      });
      await until(() =>
        seen.some((s) => s.props.nonce === "1/1" && s.url.endsWith("/jobs/self/done")),
      );

      const mine = seen.filter((s) => s.props.nonce === "1/1");
      expect(mine.map((s) => s.url)).toEqual([
        "http://job.mergeloop.internal/jobs/self/spec",
        "http://job.mergeloop.internal/jobs/self/whoami",
        "http://job.mergeloop.internal:80/jobs/self/whoami",
        "http://job.mergeloop.internal/jobs/self/files/result.json",
        "http://job.mergeloop.internal/jobs/self/done",
      ]);
      // Each with the props bound at start, and none of the headers the box sent to name another.
      for (const s of mine) {
        expect(s.props).toEqual({ ...props, host: "job.mergeloop.internal" });
        expect(s.headers["x-mergeloop-from"]).toBeUndefined();
      }
      expect(ranBy("1/1")).toEqual([
        "ok 200",
        // Another role's host, and one the platform intercepts for no box: not delivered.
        "ok 404",
        "ok 404",
        // A port: handed on as it came, and refused by the gate.
        "ok 403",
      ]);
      // Stopped: gone, with its disk.
      await control("/stop", { key: "docker-test-a", attempt: 1, run: 1 });
      expect(platform.exists("docker-test-a", 1, 1)).toBe(false);
    }, 300_000);

    it("has a box reach nothing but the relay: not the router, an address or a name outside, nor another box", async () => {
      // A box to be reached, held on its spec.
      specs.set("4/1", { hold: true });
      expect(
        await control("/start", {
          key: "docker-test-c",
          attempt: 4,
          run: 1,
          props: { role: "job", nonce: "4/1" },
        }),
      ).toEqual({ started: true });
      await until(() => seen.some((s) => s.props.nonce === "4/1" && s.url.endsWith("/spec")));
      const other = platform.addressOf("docker-test-c", 4, 1);
      expect(other).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      specs.set("5/1", {
        run: [
          // The router, by name and by the address the outside network reaches it at: a listener
          // that answers whoever reaches it.
          probe(`http://host.docker.internal:${platform.routerPort}/`),
          probe(`http://${platform.hostAddress}:${platform.routerPort}/`),
          probe("http://example.com/"),
          // Another box, by its name and by its address.
          lookup(platform.nameOf("docker-test-c", 4, 1)),
          probe(`http://${other}:80/`),
        ],
      });
      await control("/start", {
        key: "docker-test-c",
        attempt: 5,
        run: 1,
        props: { role: "job", nonce: "5/1" },
      });
      await until(() =>
        seen.some((s) => s.props.nonce === "5/1" && s.url.endsWith("/jobs/self/done")),
      );
      // All five, each closed for the reason that says the way is not there.
      expect(ranBy("5/1")).toEqual([
        expect.stringMatching(UNRESOLVED),
        expect.stringMatching(UNREACHABLE),
        expect.stringMatching(UNRESOLVED),
        expect.stringMatching(UNRESOLVED),
        expect.stringMatching(UNREACHABLE),
      ]);
      await control("/destroyAttempt", { key: "docker-test-c", attempt: 4 });
      await control("/stop", { key: "docker-test-c", attempt: 5, run: 1 });
    }, 300_000);

    it("answers a box's state, and removes every box of an attempt it destroys and no other, by name", async () => {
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
      // Removed by name: its logs filed under it, the router knowing it no more.
      expect(platform.logs("docker-test-b", 2, 1).status).toBe(0);
      expect(platform.propsOf("docker-test-b", 2, 1)).toBeUndefined();
      expect(await control("/status", box(2, 1))).toEqual({ running: false });
      expect(await control("/status", box(3, 1))).toEqual({ running: true });

      await control("/destroy", box(3, 1));
      expect(platform.exists("docker-test-b", 3, 1)).toBe(false);
      expect(platform.asked.filter((a) => a.what === "/destroyAttempt").length).toBeGreaterThan(0);
    }, 300_000);

    it("names boxes apart however alike their keys, and apart from another start's", async () => {
      // Two keys alike in their first twelve characters.
      expect(platform.nameOf("docker-test-a", 1, 1)).not.toBe(
        platform.nameOf("docker-test-b", 1, 1),
      );
      const again = await P.start({
        images: { jobbox: JOBBOX, publisher: JOBBOX },
        ca: ca.path,
        relayImage: JOBBOX,
        gate: () => "http://127.0.0.1:1",
      });
      try {
        expect(again.nameOf("k", 1, 1)).not.toBe(platform.nameOf("k", 1, 1));
      } finally {
        await again.close();
      }
    }, 300_000);

    it("leaves nothing behind from a start that fails half-way, or a box that cannot start", async () => {
      const before = leftovers();
      await expect(
        P.start({
          images: { jobbox: JOBBOX, publisher: JOBBOX },
          ca: ca.path,
          relayImage: "mergeloop-images/none:missing",
          gate: () => "http://127.0.0.1:1",
        }),
      ).rejects.toThrow();
      expect(leftovers()).toEqual(before);
      // A box whose image is not there: its start fails, and its network goes with it.
      const missing = await P.start({
        images: { jobbox: JOBBOX, publisher: "mergeloop-images/none:missing" },
        ca: ca.path,
        relayImage: JOBBOX,
        gate: () => "http://127.0.0.1:1",
      });
      try {
        const res = await fetch(`${missing.control}/start`, {
          method: "POST",
          body: JSON.stringify({
            key: "docker-test-d",
            attempt: 1,
            run: 1,
            container: "publisher",
            props: { role: "publisher", nonce: "1/1" },
          }),
        });
        expect(((await res.json()) as { started: boolean }).started).toBe(false);
        expect(P.sh(["docker", "network", "ls", "--format", "{{.Name}}"]).stdout).not.toContain(
          missing.nameOf("docker-test-d", 1, 1),
        );
      } finally {
        await missing.close();
      }
      expect(leftovers()).toEqual(before);
    }, 300_000);

    it("leaves nothing behind when the run is stopped by SIGINT or SIGTERM", async () => {
      const platformFile = fileURLToPath(new URL("./platform.ts", import.meta.url));
      for (const signal of ["SIGINT", "SIGTERM"] as const) {
        const before = leftovers();
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const P = await import(${JSON.stringify(platformFile)});
             await P.start({ images: { jobbox: ${JSON.stringify(JOBBOX)}, publisher: ${JSON.stringify(JOBBOX)} }, ca: ${JSON.stringify(ca.path)}, relayImage: ${JSON.stringify(JOBBOX)}, gate: () => "http://127.0.0.1:1" });
             console.log("up");
             setInterval(() => {}, 60_000);`,
          ],
          { stdio: ["ignore", "pipe", "inherit"] },
        );
        await new Promise<void>((up) =>
          child.stdout.on("data", (d) => String(d).includes("up") && up()),
        );
        expect(leftovers().length).toBeGreaterThan(before.length);
        child.kill(signal);
        await new Promise((done) => child.on("exit", done));
        expect(leftovers(), signal).toEqual(before);
      }
    }, 300_000);
  });
