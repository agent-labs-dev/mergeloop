// The edges of a run: its stderr kept as bytes, whole characters, with no NUL; a handler that gives
// a promise; a transcript that fails as its group is stopped; a failure said once, where it was;
// and its exit taken once.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "@effect/vitest";
import * as Cli from "../../src/agent/cli.ts";

const run = async (
  script: string,
  onEvent: (event: unknown) => string | undefined = () => undefined,
  transcript?: Writable,
) => {
  const d = mkdtempSync(join(tmpdir(), "cli-edges-"));
  try {
    return await Cli.stream(
      { command: "sh", args: ["-c", script], cwd: d, env: { PATH: process.env.PATH ?? "" } },
      "fake",
      20_000,
      transcript ?? join(d, "t.jsonl"),
      onEvent,
    ).then(
      (ended) => ({ ended }),
      (e: unknown) => ({ error: e as Error }),
    );
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
};

const escaped: Array<unknown> = [];
const onUncaught = (e: unknown) => escaped.push(e);
process.on("unhandledRejection", onUncaught);
process.on("uncaughtException", onUncaught);
afterEach(() => {
  Cli.faults.at = undefined;
});

describe("a run's stderr", () => {
  it("keeps its last STDERR_MAX bytes, whole characters, with NUL as U+FFFD", async () => {
    const got = await run(
      `printf '\\0' >&2; i=0; while [ $i -lt 32768 ]; do printf '\\360\\237\\230\\200' >&2; i=$((i+1)); done; printf 'x\\0y' >&2; exit 1`,
    );
    const ended = (got as { ended: Cli.Ended }).ended;
    expect(ended._tag).toBe("Exited");
    const stderr = (ended as { stderr: string }).stderr;
    expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(Cli.STDERR_MAX);
    expect(stderr.endsWith("x�y")).toBe(true);
    expect(stderr.includes("\0")).toBe(false);
    expect(
      /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(stderr),
    ).toBe(false);
  }, 60_000);

  it("counts what it keeps in bytes, whatever they are", async () => {
    const got = await run(`head -c 65536 /dev/zero | tr '\\0' '\\377' >&2; exit 1`);
    const stderr = ((got as { ended: Cli.Ended }).ended as { stderr: string }).stderr;
    expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(Cli.STDERR_MAX);
  }, 60_000);
});

describe("a run's guard", () => {
  it("fails a run whose handler gives a promise, and lets nothing of it escape", async () => {
    const before = escaped.length;
    const got = await run("echo '{}'; exec sleep 60", (() =>
      Promise.reject(new Error("rejected"))) as unknown as (event: unknown) => undefined);
    expect((got as { error: Error }).error.message).toBe(
      "fake: event handler failed: it gave neither a reason nor nothing",
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(escaped.slice(before)).toEqual([]);
  });

  it("says a transcript that fails as its group is stopped, though it is not destroyed by it", async () => {
    const transcript = new Writable({
      autoDestroy: false,
      write(_chunk, _enc, done) {
        done();
      },
    });
    // As the run ends, once it has settled and before its group is stopped, the transcript says
    // it failed.
    Cli.faults.at = (point) => {
      if (point === "the cut") transcript.emit("error", new Error("no space left on device"));
    };
    const got = await run("echo '{}'; exec sleep 60", () => "enough", transcript);
    expect((got as { error: Error }).error.message).toBe(
      "write the transcript: no space left on device",
    );
  });

  it("says a failure once, where it was", async () => {
    Cli.faults.at = (point) => {
      if (point === "transcript write") throw new Error("injected");
    };
    const got = await run("echo '{}'; exec sleep 60");
    expect((got as { error: Error }).error.message).toBe("fake: transcript write failed: injected");
  });

  it("takes its exit once, its output closed before or after", async () => {
    for (const script of ["exec >/dev/null; sleep 0.05; exit 0", "echo '{}'; exit 0"]) {
      const exits: Array<number> = [];
      Cli.faults.at = (point, n) => {
        if (point === "exit") exits.push(n);
      };
      await run(script);
      expect(exits, script).toEqual([1]);
    }
  });
});
