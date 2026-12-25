// What `Child.held` keeps of a stream costs each chunk its own length, however many come: no copy
// of what it holds per chunk. And a run on a budget already spent starts nothing.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Budget from "../src/budget.ts";
import * as Child from "../src/child.ts";

describe("held", () => {
  it("takes 100 MiB in 1 KiB chunks at a 2 MiB hold in linear time, holding its bound", () => {
    const max = 2 * 1024 * 1024;
    const h = Child.held(max);
    const chunk = Buffer.alloc(1024);
    let peak = 0;
    const t0 = performance.now();
    for (let i = 0; i < 100_000; i++) {
      chunk.fill(97 + (i % 26));
      h.add(Buffer.from(chunk));
      peak = Math.max(peak, h.size());
    }
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(2_000);
    expect(peak).toBeLessThanOrEqual(max + 4 + chunk.length);
    const text = h.text();
    expect(Buffer.byteLength(text)).toBe(max);
    // The last chunk is the last 1 KiB.
    expect(text.slice(-1024)).toBe(String.fromCharCode(97 + (99_999 % 26)).repeat(1024));
  }, 10_000);

  // As many chunks as it holds, and 1024 more it lets go of: before any compaction of its slots.
  for (const chunk of [1024, 64 * 1024])
    it(`lets go at once of what it no longer holds, in ${chunk / 1024} KiB chunks through a 2 MiB hold`, () => {
      const child = new URL("../src/child.ts", import.meta.url).pathname;
      const out = execFileSync(
        process.execPath,
        [
          "--expose-gc",
          "--input-type=module",
          "-e",
          `import * as Child from ${JSON.stringify(child)};
           const h = Child.held(2 * 1024 * 1024);
           for (let i = 0; i < ${(2 * 1024 * 1024) / chunk + 1 + 1024}; i++) h.add(Buffer.alloc(${chunk}, 97));
           // Freed memory is given back once a tick has passed; what it holds stays held.
           for (let k = 0; k < 2; k++) {
             globalThis.gc();
             await new Promise((done) => setTimeout(done, 50));
           }
           console.log(process.memoryUsage().arrayBuffers, h.size());`,
        ],
        { encoding: "utf8" },
      );
      const [retained, size] = out.trim().split(" ").map(Number) as [number, number];
      expect(size).toBeGreaterThan(2 * 1024 * 1024);
      expect(retained).toBeLessThan(size + 8 * 1024 * 1024);
    }, 60_000);

  /** Runs `body` with `h`, a hold of `max`, in a Node of its own: its memory, settled, and `h`'s size. */
  const settled = (max: number, body: string) => {
    const child = new URL("../src/child.ts", import.meta.url).pathname;
    const out = execFileSync(
      process.execPath,
      [
        "--expose-gc",
        "--input-type=module",
        "-e",
        `import * as Child from ${JSON.stringify(child)};
         const h = Child.held(${max});
         ${body}
         for (let k = 0; k < 2; k++) {
           globalThis.gc();
           await new Promise((done) => setTimeout(done, 50));
         }
         const m = process.memoryUsage();
         console.log(m.arrayBuffers, m.heapUsed, h.size());`,
      ],
      { encoding: "utf8" },
    );
    const [buffers, heap, size] = out.trim().split(" ").map(Number) as [number, number, number];
    return { buffers, heap, size };
  };

  it("lets go of a large chunk at once, though many small ones came after it", () => {
    const max = 2 * 1024 * 1024;
    const { buffers, size } = settled(
      max,
      `h.add(Buffer.alloc(${max + 4}, 97));
       const one = Buffer.alloc(1, 98);
       for (let i = 0; i < ${max + 4}; i++) h.add(one);`,
    );
    expect(size).toBe(max + 4);
    expect(buffers).toBeLessThan(1024 * 1024);
  }, 60_000);

  it("keeps few slots for what it let go of: 8M one-byte chunks through a 1 KiB hold", () => {
    const base = settled(1024, "").heap;
    const { heap } = settled(
      1024,
      "const one = Buffer.alloc(1, 98); for (let i = 0; i < 8_000_000; i++) h.add(one);",
    );
    // Its 1028 live slots, and as many let go of at most: never the 64 MB of 8M slots.
    expect(heap - base).toBeLessThan(4 * 1024 * 1024);
  }, 60_000);

  it("holds at least max + 4 bytes once that many came, and fewer than twice that, at its edge", () => {
    const max = 100;
    const keep = max + 4;
    const h = Child.held(max);
    // The oldest chunk as large as is kept whole, then one byte at a time: it stays while the rest
    // are short of `keep`.
    h.add(Buffer.alloc(keep, 97));
    for (let i = 0; i < keep - 1; i++) h.add(Buffer.alloc(1, 98));
    expect(h.size()).toBe(2 * keep - 1);
    h.add(Buffer.alloc(1, 98));
    expect(h.size()).toBe(keep);
    expect(h.text()).toBe("b".repeat(max));
    // Any order of sizes stays within it.
    const g = Child.held(max);
    let seed = 7;
    for (let i = 0; i < 20_000; i++) {
      seed = (seed * 1103515245 + 12345) >>> 0;
      g.add(Buffer.alloc((seed >>> 8) % (2 * keep), 99));
      expect(g.size()).toBeLessThan(2 * keep);
    }
  });

  it("holds no buffer far larger than a chunk it kept, nor a slot for an empty one", () => {
    const { buffers, size } = settled(
      64 * 1024,
      `for (let i = 0; i < 100_000; i++) h.add(Buffer.allocUnsafeSlow(65_536).subarray(0, 1));
       for (let i = 0; i < 100_000; i++) h.add(Buffer.alloc(0));`,
    );
    expect(size).toBe(64 * 1024 + 4);
    expect(buffers).toBeLessThan(16 * 1024 * 1024);
  }, 60_000);
  it("keeps no slot for an empty chunk, though less than its hold has come", () => {
    const base = settled(1024, "h.add(Buffer.alloc(1, 97));").heap;
    const { heap, size } = settled(
      1024,
      "h.add(Buffer.alloc(1, 97)); for (let i = 0; i < 4_000_000; i++) h.add(Buffer.alloc(0));",
    );
    expect(size).toBe(1);
    expect(heap - base).toBeLessThan(4 * 1024 * 1024);
  }, 60_000);

  it("keeps a chunk larger than its hold only by its end", () => {
    const h = Child.held(8);
    h.add(Buffer.from("0123456789abcdefghij"));
    expect(h.size()).toBeLessThanOrEqual(8 + 4);
    expect(h.text()).toBe("cdefghij");
    h.add(Buffer.from("XY"));
    expect(h.text()).toBe("efghijXY");
  });
});

describe("run", () => {
  for (const [bound, budget] of [
    ["time", Budget.of("sh", { bytes: 1024, entries: 0, ms: 1_000 }, performance.now() - 2_000)],
    ["bytes", { ...Budget.of("sh", { bytes: 1024, entries: 0, ms: 60_000 }), bytes: 1025 }],
  ] as const)
    it(`starts nothing on a budget already past its ${bound}`, async () => {
      const d = mkdtempSync(join(tmpdir(), "child-spent-"));
      const ended = await Child.run({
        file: "sh",
        args: ["-c", "touch started"],
        cwd: d,
        env: { PATH: process.env.PATH ?? "" },
        budget,
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(ended).toEqual({
        _tag: "Cut",
        why: bound === "time" ? "timeout" : "output",
        left: "none",
        read: 0,
        before: 0,
      });
      await new Promise((done) => setTimeout(done, 200));
      expect(existsSync(join(d, "started"))).toBe(false);
    });

  it("answers no exit once past its budget: one that ran out as it exited is cut", async () => {
    // Its time is up by the time it has exited, though its timer has not fired: read twice as it
    // starts, it is then past.
    const budget = Budget.of("sh", { bytes: 1024, entries: 0, ms: 60_000 });
    let reads = 0;
    const until = budget.until;
    Object.defineProperty(budget, "until", { get: () => (reads++ < 2 ? until : 0) });
    const ended = await Child.run({
      file: "sh",
      args: ["-c", "exit 0"],
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? "" },
      budget,
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(ended).toMatchObject({ _tag: "Cut", why: "timeout" });
  });

  it("is cut as soon as its taker spends the budget, though its writer then says nothing more", async () => {
    const budget = Budget.of("sh", { bytes: 1024, entries: 1, ms: 60_000 });
    const start = performance.now();
    const ended = await Child.run({
      file: "sh",
      args: ["-c", "echo a; echo b; exec sleep 5"],
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? "" },
      budget,
      stdout: (chunk) => {
        budget.entries += chunk.toString().split("\n").length - 1;
      },
      stderr: () => undefined,
    });
    expect(ended).toMatchObject({ _tag: "Cut", why: "output" });
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  // What a writer had written before its group was killed is no sign of anything outside it,
  // however much: up to a full pipe, and what Node had read but not yet handed on.
  it("leaves nothing of a writer cut for its output and killed with its group", async () => {
    const lefts: Array<string> = [];
    for (let i = 0; i < 40; i++) {
      const ended = await Child.run({
        file: "sh",
        args: ["-c", "exec yes"],
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? "" },
        budget: Budget.of("sh", { bytes: 1024 * 1024, entries: 0, ms: 30_000 }),
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(ended).toMatchObject({ _tag: "Cut", why: "output" });
      if (ended._tag === "Cut") lefts.push(ended.left);
    }
    expect(lefts.filter((l) => l !== "none")).toEqual([]);
  }, 120_000);

  // Its pipe, a Unix socket, grown to the most its send buffer may be, and full as it is cut: all
  // of that was written before the kill, so none of it says anything outside its group writes.
  it.skipIf(process.platform !== "linux")(
    "leaves nothing of a writer whose pipe was full, at the most it may hold, as it was cut",
    async () => {
      const started = performance.now();
      let first = true;
      const ended = await Child.run({
        file: "perl",
        args: [
          "-MSocket",
          "-e",
          'open(my $s, ">&=", 1) or die; setsockopt($s, SOL_SOCKET, SO_SNDBUF, 1 << 30) or die; my $b = "x" x 4096; syswrite($s, $b) while 1',
        ],
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? "" },
        budget: Budget.of("perl", { bytes: 64 * 1024 * 1024, entries: 0, ms: 300 }),
        // Holds the job program past its time, while the writer fills its pipe.
        stdout: () => {
          while (first && performance.now() - started < 1_000);
          first = false;
        },
        stderr: () => undefined,
      });
      expect(ended).toMatchObject({ _tag: "Cut", why: "timeout", left: "none" });
      // More than a pipe's default holds came once it was cut.
      if (ended._tag === "Cut") expect(ended.read - ended.before).toBeGreaterThan(256 * 1024);
    },
  );

  it("stops its group once, whatever asks it to: its exit and its close", async () => {
    const sent: Array<string | number | undefined> = [];
    const kill = process.kill;
    process.kill = ((pid: number, signal?: string | number) => {
      if (pid < 0 && signal !== 0) sent.push(signal);
      return kill.call(process, pid, signal);
    }) as typeof process.kill;
    try {
      const ended = await Child.run({
        file: "sh",
        args: ["-c", "exit 0"],
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? "" },
        budget: Budget.of("sh", { bytes: 1024, entries: 0, ms: 60_000 }),
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(ended._tag).toBe("Exited");
    } finally {
      process.kill = kill;
    }
    expect(sent).toEqual(["SIGKILL"]);
  });
});
