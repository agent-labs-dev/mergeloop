// Even an empty environment needs its complete length line before a command may run.
import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import * as Group from "../../src/agent/group.ts";

describe("the holder's environment length line", () => {
  it("runs nothing when EOF replaces the newline after a zero length", async () => {
    const holder = spawn("/usr/bin/perl", ["-e", Group.HOLDER, "--", "/bin/echo", "ran"], {
      env: {},
      stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    const output: Array<Buffer> = [];
    holder.stdout?.on("data", (chunk: Buffer) => output.push(chunk));
    holder.stderr?.resume();
    const pipe = holder.stdio[3] as Writable;
    pipe.on("error", () => {});
    const closed = new Promise<number | null>((done) => holder.once("close", done));
    pipe.end("0");
    try {
      const code = await closed;
      expect({ code, stdout: Buffer.concat(output).toString() }).toEqual({ code: 125, stdout: "" });
    } finally {
      holder.kill("SIGKILL");
    }
  });
});
