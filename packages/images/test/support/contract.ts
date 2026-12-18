// What every image holds to, checked by building it and running it as the platform runs it: against
// a fake mailbox, on a network with no way out, its CA mounted where the platform puts it. Each
// property is read from inside the running container, from the stub program's report: an image
// whose program is built (`bundle.ts`) is run with the stub copied over it in a layer of the test's
// own, and its own program is run once as the entrypoint runs it.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bundle } from "../../bundle.ts";
import {
  build,
  contents,
  HELD,
  type Image,
  layer,
  must,
  reportOf,
  runOnce,
  scanLayers,
  scratch,
  sh,
  sizes,
  startBox,
  testCa,
  variant,
  withMailbox,
} from "./docker.ts";
import { CA_FILE, CA_INSTALLED, CA_STORE, REMOTE, type Spec } from "./images.ts";

export interface Contract {
  readonly spec: Spec;
  /** The memory a run is given. */
  readonly memory: string;
  /** The most the image may take, unpacked, with what it is made of. */
  readonly maxBytes: number;
  /** What `setpriv` sets for the program's user, besides the entrypoint's exports. */
  readonly fromSetpriv: Record<string, string>;
  /**
   * Every place on the image's own filesystem the program may write, whole: each is the program's,
   * and so is all under it. The runtime's `/dev/shm` and `/dev/mqueue` are writable too, as in every
   * container.
   */
  readonly writable: ReadonlyArray<string>;
  /** Places probed as not writable, beyond what the whole list already rules out. */
  readonly mayNotWrite: ReadonlyArray<string>;
  /** Each command the program runs, and the first line it prints: what the image has, pinned. */
  readonly versions: ReadonlyArray<readonly [ReadonlyArray<string>, string]>;
  /** What the program says to its mailbox, after its spec and before its report. */
  readonly says: ReadonlyArray<string>;
  /** The image's own config environment. */
  readonly configEnv: ReadonlyArray<string>;
  /** Paths under which a library's or toolchain's own published test keys sit: no one's. */
  readonly fixtures?: ReadonlyArray<string>;
  /** Changes to the Dockerfile that a pinned build must refuse: why, and the text replaced. */
  readonly changedPins: ReadonlyArray<readonly [string, string, string]>;
  /**
   * For an image whose program is built, a spec its program takes or refuses, and what it then
   * sends its mailbox after the spec, by path: the report it posts, then done; or, refused with no
   * report, nothing, its exit status and what it says on stderr.
   */
  readonly own?: {
    readonly spec: unknown;
    readonly sends: ReadonlyArray<string>;
    readonly report?: unknown;
    readonly status?: number;
    readonly says?: string;
    /** What the entrypoint itself writes to stderr before the program, line by line. */
    readonly entrypointSays?: ReadonlyArray<string>;
  };
}

/** Set by the shell and by Node itself as they start, not handed to the program. */
const OWN = ["PWD", "UV_USE_IO_URING"];
const ZERO = "0000000000000000";
/** What the platform could hand the container, none of which may reach the program. */
/** Writable in every container, off the image's filesystem: the runtime's, not the image's. */
const RUNTIME = ["/dev/shm", "/dev/mqueue"];
const CALLER = { LEAKED: "a value the program must not see", TERM: "a terminal it must not see" };

export const describeImage = (c: Contract) => {
  const image: Image = {
    name: c.spec.name,
    dockerfile: c.spec.dockerfile,
    tag: `mergeloop-images/${c.spec.name}:test`,
    user: c.spec.user,
    home: c.spec.home,
    pid1: ["timeout", "-k", "10s", c.spec.limit, c.spec.program, "--remote", REMOTE],
    memory: c.memory,
  };
  const built = c.spec.source !== "stub/stub.mjs";
  // What the stub's report is read from: the image, or the image with the stub over its program.
  const stubbed: Image = built ? { ...image, tag: `${image.tag}-stub` } : image;
  const env = { ...Object.fromEntries(c.spec.exports), ...c.fromSetpriv };
  const path = (env.PATH ?? "").split(":");
  let ca: ReturnType<typeof testCa>;

  beforeAll(async () => {
    if (built) await bundle();
    ca = testCa();
    // Mounted readable by root alone: the program still reads the CA, as installed.
    chmodSync(ca.path, 0o600);
    const b = build(image.dockerfile, image.tag, { noCache: process.env.IMAGES_COLD === "1" });
    if (b.status !== 0) throw new Error(`the build failed:\n${b.stderr.slice(-4000)}`);
    if (built) {
      const l = layer(
        image.tag,
        [["stub/stub.mjs", `/usr/local/bin/${c.spec.program}`]],
        stubbed.tag,
      );
      if (l.status !== 0) throw new Error(`the stub's layer failed:\n${l.stderr.slice(-4000)}`);
    }
  });

  afterAll(() => ca?.done());

  describe(`the ${c.spec.name} image`, () => {
    it("builds, within its stated size", () => {
      expect(sizes(image.tag).total).toBeLessThan(c.maxBytes);
    });

    it(`runs the program as ${c.spec.user}: no capabilities, no new privileges, its own environment only`, async () => {
      const checks = {
        back: ["setpriv", "--reuid", "0", "true"],
        writable: ["find", "/", "-xdev", "-writable"],
        mounted: ["stat", "-c", "%a", CA_FILE],
        installed: ["stat", "-c", "%a", CA_INSTALLED],
        readable: ["cat", CA_INSTALLED],
        sources: ["ls", "-A", "/etc/apt/sources.list.d"],
        list: ["ls", "/etc/apt/sources.list"],
      };
      const spec = {
        ca: ca.pem,
        probe: [...c.writable, ...RUNTIME, ...c.mayNotWrite, ...path],
        run: [...Object.values(checks), ...c.versions.map(([argv]) => argv)],
      };
      const { ran, taken } = await runOnce(stubbed, spec, { ca: ca.path, env: CALLER });
      expect(ran.status).toBe(0);
      // Its mailbox, in order: the spec, what it says, the report, done.
      expect(taken.map((t) => `${t.method} ${t.url}`)).toEqual([
        "GET /jobs/self/spec",
        ...c.says.map((s) => `POST /jobs/self/${s}`),
        "POST /jobs/self/files/result.json",
        "POST /jobs/self/done",
      ]);
      const r = reportOf(taken);
      const out = Object.fromEntries(Object.keys(checks).map((k, i) => [k, r.ran[i]]));
      // Who it is: the program's user, in that user's group only.
      expect([r.uid, r.gid, r.groups]).toEqual([1000, 1000, [1000]]);
      // What it may do: no capability permitted, effective, inheritable or ambient, and no new
      // privileges, so none can be gained. The bounding set is the runtime's.
      expect(r.status).toMatchObject({
        CapInh: ZERO,
        CapPrm: ZERO,
        CapEff: ZERO,
        CapAmb: ZERO,
        NoNewPrivs: "1",
      });
      expect(out.back?.status).not.toBe(0);
      expect(out.back?.err).toContain("Operation not permitted");
      // What it is handed: the exports and the user's own; nothing the container was started with.
      const handed = Object.fromEntries(Object.entries(r.env).filter(([k]) => !OWN.includes(k)));
      expect(handed).toEqual(env);
      // Where it runs: PID 1 is `timeout`, with the image's limit, and the program its child.
      expect(r.above).toEqual([{ pid: 1, cmdline: image.pid1 }]);
      // Everything it may write on the image's filesystem, whole; and the runtime's two.
      const listed = (out.writable?.out ?? "").split("\n").filter((l) => l !== "");
      for (const p of listed)
        expect(
          c.writable.some((w) => p === w || p.startsWith(`${w}/`)),
          p,
        ).toBe(true);
      for (const w of c.writable) expect(listed, w).toContain(w);
      for (const dir of [...c.writable, ...RUNTIME]) expect(r.writable[dir], dir).toBe(true);
      for (const dir of c.mayNotWrite) expect(r.writable[dir], dir).toBe(false);
      // No directory on its PATH but the last is one it may write, or make: nothing it plants there
      // runs in place of a tool.
      for (const dir of path.slice(0, -1)) {
        expect(r.writable[dir], dir).toBe(false);
        expect(
          c.writable.some((w) => dir === w || dir.startsWith(`${w}/`)),
          dir,
        ).toBe(false);
      }
      // The platform's CA, mounted root's alone, installed readable and in the system's store.
      expect(out.mounted?.out).toBe("600");
      expect(out.installed?.out).toBe("644");
      expect(out.readable?.out).toBe(ca.pem.trim());
      expect(r.caInstalled).toBe(true);
      // Debian's sources are the snapshot's alone: the base image's own are gone.
      expect(out.sources?.out).toBe("debian.sources");
      expect(out.list?.status).not.toBe(0);
      // What it has, at the pinned versions.
      expect(r.ran.slice(Object.keys(checks).length).map((x) => x.out.split("\n")[0])).toEqual(
        c.versions.map(([, line]) => line),
      );
    });

    it("runs nothing unless the platform's CA is a certificate", async () => {
      const s = scratch();
      try {
        const cases = { missing: undefined, empty: "", "not a certificate": "not a certificate\n" };
        for (const [what, text] of Object.entries(cases)) {
          const file = join(s.dir, what.replace(/ /g, "-"));
          if (text !== undefined) writeFileSync(file, text);
          const { ran, taken } = await runOnce(stubbed, {}, text === undefined ? {} : { ca: file });
          expect(ran.status, what).not.toBe(0);
          // Refused at the platform's own file, before anything is installed.
          expect(ran.stderr, what).toContain(CA_FILE);
          expect(taken, what).toEqual([]);
        }
      } finally {
        s.done();
      }
    });

    it("trusts the first certificate alone when the platform's file holds two", async () => {
      const second = testCa();
      const s = scratch();
      try {
        const file = join(s.dir, "two.crt");
        writeFileSync(file, ca.pem + second.pem);
        // A line of each certificate's base64, as it would sit in the system's store.
        const [first, other] = [ca.pem, second.pem].map((p) => p.split("\n")[1] ?? "");
        const run = [
          ["cat", CA_INSTALLED],
          ["grep", "-c", "-F", first, CA_STORE],
          ["grep", "-c", "-F", other, CA_STORE],
        ];
        const { ran, taken } = await runOnce(stubbed, { run }, { ca: file });
        expect(ran.status).toBe(0);
        const r = reportOf(taken);
        expect(r.ran.map((x) => x.out)).toEqual([ca.pem.trim(), "1", "0"]);
      } finally {
        s.done();
        second.done();
      }
    });

    it("stops at once on SIGTERM, writing nothing more", async () => {
      await withMailbox(stubbed, { hold: true }, async ({ network, taken }) => {
        const box = startBox(stubbed, network, { ca: ca.path });
        try {
          const started = ["/jobs/self/spec", ...c.says.map((s) => `/jobs/self/${s}`)];
          // Running once it has said all it says before its report.
          for (let i = 0; i < 300 && taken().length < started.length; i++)
            await new Promise((done) => setTimeout(done, 100));
          const start = Date.now();
          must(["docker", "stop", "-t", "30", box.name]);
          const stopped = Date.now() - start;
          const ran = box.wait();
          expect(stopped).toBeLessThan(5_000);
          expect(ran.status).toBe(143);
          expect(taken().map((t) => t.url)).toEqual(started);
        } finally {
          box.remove();
        }
      });
    });

    if (c.own !== undefined) {
      const own = c.own;
      it("runs its own program as the entrypoint runs it: its spec taken, then its report and done, or why not", async () => {
        const { ran, taken } = await runOnce(image, own.spec, { ca: ca.path, env: CALLER });
        expect(ran.status).toBe(own.status ?? 0);
        expect(taken.map((t) => `${t.method} ${t.url}`)).toEqual([
          "GET /jobs/self/spec",
          ...own.sends.map((s) => `POST /jobs/self/${s}`),
          ...(own.report === undefined ? [] : ["POST /jobs/self/done"]),
        ]);
        if (own.report !== undefined)
          expect(
            JSON.parse(taken.find((t) => t.url.endsWith("/result.json"))?.body ?? "{}"),
          ).toEqual(own.report);
        // What it says, whole: the entrypoint's own lines named, then the program's, and no
        // other line on either stream.
        if (own.says !== undefined) {
          expect(ran.stderr).toBe([...(own.entrypointSays ?? []), own.says, ""].join("\n"));
          expect(ran.stdout).toBe("");
        }
      });
    }

    if (built)
      it("stops its own program at once on SIGTERM while it waits for its spec, sending nothing more", async () => {
        await withMailbox(image, HELD, async ({ network, taken }) => {
          const box = startBox(image, network, { ca: ca.path });
          try {
            for (let i = 0; i < 300 && taken().length < 1; i++)
              await new Promise((done) => setTimeout(done, 100));
            const start = Date.now();
            must(["docker", "stop", "-t", "30", box.name]);
            const stopped = Date.now() - start;
            const ran = box.wait();
            expect(stopped).toBeLessThan(5_000);
            expect(ran.status).toBe(143);
            expect(taken().map((t) => t.url)).toEqual(["/jobs/self/spec"]);
          } finally {
            box.remove();
          }
        });
      });

    it("holds no credential: none in any layer, deleted files included, nor in its config", async () => {
      const scan = await scanLayers(image.tag, c.fixtures);
      expect(scan.layers).toBeGreaterThan(0);
      expect(scan.history).toBeGreaterThan(0);
      expect(scan.found).toEqual([]);
      const config = must([
        "docker",
        "image",
        "inspect",
        image.tag,
        "--format",
        "{{json .Config.Env}}",
      ]);
      expect(JSON.parse(config)).toEqual(c.configEnv);
    });

    it("fails to build when a pin changes, rather than taking what upstream has now", () => {
      for (const [why, from, to] of c.changedPins) {
        const v = variant(image.dockerfile, from, to);
        try {
          const b = build(v.path, `mergeloop-images/${c.spec.name}:changed-pin`);
          expect(b.status, why).not.toBe(0);
        } finally {
          v.done();
        }
      }
    });

    it("builds the same files again from nothing", async () => {
      const rebuilt = `mergeloop-images/${c.spec.name}:rebuilt`;
      // From the program's source too: the bundle made again, as before the first build.
      if (built) await bundle();
      expect(build(image.dockerfile, rebuilt, { noCache: true }).status).toBe(0);
      const first = contents(image.tag);
      const second = contents(rebuilt);
      sh(["docker", "image", "rm", rebuilt]);
      expect(first.length).toBeGreaterThan(1000);
      expect(second).toEqual(first);
    });
  });
};
