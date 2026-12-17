// What every image holds to, checked by building it and running it as the platform runs it: against
// a fake mailbox, on a network with no way out, its CA mounted where the platform puts it. Each
// property is read from inside the running container, from the stub program's report.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  build,
  contents,
  type Image,
  must,
  reportOf,
  runOnce,
  scanLayers,
  sh,
  sizes,
  startBox,
  testCa,
  variant,
  withMailbox,
} from "./docker.ts";
import { REMOTE, type Spec } from "./images.ts";

export interface Contract {
  readonly spec: Spec;
  /** The memory a run is given. */
  readonly memory: string;
  /** The most the image may take, unpacked, with what it is made of. */
  readonly maxBytes: number;
  /** The environment the program is handed: the exports, and what `setpriv` sets for the user. */
  readonly env: Record<string, string>;
  readonly mayWrite: ReadonlyArray<string>;
  readonly mayNotWrite: ReadonlyArray<string>;
  /** Each command the program runs, and the first line it prints: what the image has, pinned. */
  readonly versions: ReadonlyArray<readonly [ReadonlyArray<string>, string]>;
  /** What the program says to its mailbox, after its spec and before its report. */
  readonly says: ReadonlyArray<string>;
  /** The image's own config environment. */
  readonly configEnv: ReadonlyArray<string>;
  /** Changes to the Dockerfile that a pinned build must refuse: why, and the text replaced. */
  readonly changedPins: ReadonlyArray<readonly [string, string, string]>;
}

/** Set by the shell and by Node itself as they start, not handed to the program. */
const OWN = ["PWD", "UV_USE_IO_URING"];
const ZERO = "0000000000000000";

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
  let ca: ReturnType<typeof testCa>;

  beforeAll(() => {
    ca = testCa();
    const b = build(image.dockerfile, image.tag, { noCache: process.env.IMAGES_COLD === "1" });
    if (b.status !== 0) throw new Error(`the build failed:\n${b.stderr.slice(-4000)}`);
  });

  afterAll(() => ca?.done());

  describe(`the ${c.spec.name} image`, () => {
    it("builds, within its stated size", () => {
      expect(sizes(image.tag).total).toBeLessThan(c.maxBytes);
    });

    it(`runs the program as ${c.spec.user}: no capabilities, no new privileges, its own environment only`, async () => {
      const spec = {
        ca: ca.pem,
        probe: [...c.mayWrite, ...c.mayNotWrite],
        run: [...c.versions.map(([argv]) => argv), ["setpriv", "--reuid", "0", "true"]],
      };
      // What the container is started with reaches PID 1 only: the program never sees it.
      const { ran, taken } = await runOnce(image, spec, {
        ca: ca.path,
        env: { LEAKED: "a value the program must not see" },
      });
      expect(ran.status).toBe(0);
      // Its mailbox, in order: the spec, what it says, the report, done.
      expect(taken.map((t) => `${t.method} ${t.url}`)).toEqual([
        "GET /jobs/self/spec",
        ...c.says.map((s) => `POST /jobs/self/${s}`),
        "POST /jobs/self/files/result.json",
        "POST /jobs/self/done",
      ]);
      const r = reportOf(taken);
      // Who it is: the program's user, in that user's group only.
      expect([r.uid, r.gid, r.groups]).toEqual([1000, 1000, [1000]]);
      // What it may do: no capability in any set it can use, and no way to gain one.
      expect(r.status).toMatchObject({
        CapInh: ZERO,
        CapPrm: ZERO,
        CapEff: ZERO,
        CapAmb: ZERO,
        NoNewPrivs: "1",
      });
      const back = r.ran.at(-1);
      expect(back?.status).not.toBe(0);
      expect(back?.err).toContain("Operation not permitted");
      // What it is handed: the exports and the user's own, nothing of the container's.
      const handed = Object.fromEntries(Object.entries(r.env).filter(([k]) => !OWN.includes(k)));
      expect(handed).toEqual(c.env);
      // Where it runs: PID 1 is `timeout`, with the image's limit, and the program its child.
      expect(r.above).toEqual([{ pid: 1, cmdline: image.pid1 }]);
      // Where it may write.
      for (const dir of c.mayWrite) expect(r.writable[dir], dir).toBe(true);
      for (const dir of c.mayNotWrite) expect(r.writable[dir], dir).toBe(false);
      // The platform's CA, installed in the system's store before the drop.
      expect(r.caInstalled).toBe(true);
      // What it has, at the pinned versions.
      expect(r.ran.slice(0, -1).map((x) => x.out.split("\n")[0])).toEqual(
        c.versions.map(([, out]) => out),
      );
    });

    it("runs nothing without the platform's CA", async () => {
      const { ran, taken } = await runOnce(image, {});
      expect(ran.status).not.toBe(0);
      expect(ran.stderr).toContain("cloudflare-containers-ca.crt");
      expect(taken).toEqual([]);
    });

    it("stops at once on SIGTERM, writing nothing more", async () => {
      await withMailbox(image, { hold: true }, async ({ network, taken }) => {
        const box = startBox(image, network, { ca: ca.path });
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

    it("holds no credential: none in any layer, deleted files included, nor in its config", () => {
      const scan = scanLayers(image.tag);
      expect(scan.layers).toBeGreaterThan(0);
      expect(scan.files).toEqual([]);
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
          expect(build(v.path, `mergeloop-images/${c.spec.name}:changed-pin`).status, why).not.toBe(
            0,
          );
        } finally {
          v.done();
        }
      }
    });

    it("builds the same files again from nothing", () => {
      const rebuilt = `mergeloop-images/${c.spec.name}:rebuilt`;
      expect(build(image.dockerfile, rebuilt, { noCache: true }).status).toBe(0);
      const first = contents(image.tag);
      const second = contents(rebuilt);
      sh(["docker", "image", "rm", rebuilt]);
      expect(first.length).toBeGreaterThan(1000);
      expect(second).toEqual(first);
    });
  });
};
