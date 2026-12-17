// The prompt goes to the CLI on stdin, never on argv: one argument is bounded by the kernel (Linux's
// `MAX_ARG_STRLEN`, 131,072 bytes), and a prompt past it could not start the CLI at all.
import { tmpdir } from "node:os";
import { Writable } from "node:stream";
import { describe, expect, it } from "@effect/vitest";
import * as Claude from "../../src/agent/claude.ts";
import * as Cli from "../../src/agent/cli.ts";
import * as Codex from "../../src/agent/codex.ts";

/** Linux's limit on one argument's bytes. */
const ARG_LIMIT = 131_072;
/** A prompt past it. */
const LONG = `Resolve the conflict. ${"x".repeat(200_000)}`;

const sink = () =>
  new Writable({
    write: (_c, _e, done) => done(),
  });

describe("a prompt past one argument's limit", () => {
  it("is on no argument of either CLI, and is its stdin", () => {
    const claude = Claude.command(
      {
        apiKey: "fake-key",
        baseUrl: undefined,
        model: "m",
        effort: "low",
        timeoutMs: 1_000,
        maxTurns: 1,
      },
      "/w",
      LONG,
      "Edit",
      {},
    );
    const codex = Codex.command(
      {
        provider: "openai",
        apiKey: "fake-key",
        baseUrl: "http://proxy/openai/v1",
        model: "m",
        effort: "low",
        timeoutMs: 1_000,
        maxTurns: 1,
        onPlan: false,
      },
      "/w",
      LONG,
      {},
    );
    for (const cmd of [claude, codex]) {
      if (cmd._tag !== "Spawn") throw new Error(cmd.why);
      expect(cmd.spawn.input).toBe(LONG);
      for (const a of cmd.spawn.args) expect(Buffer.byteLength(a)).toBeLessThan(ARG_LIMIT);
    }
  });

  it("reaches the CLI whole on its stdin", async () => {
    const seen: Array<unknown> = [];
    const ended = await Cli.stream(
      {
        command: "sh",
        args: ["-c", 'printf \'{"bytes":%d}\\n\' "$(wc -c | tr -d " ")"'],
        env: { PATH: process.env.PATH ?? "" },
        cwd: tmpdir(),
        input: LONG,
      },
      "fake",
      10_000,
      sink(),
      (e) => {
        seen.push(e);
        return undefined;
      },
    );
    expect(ended).toMatchObject({ _tag: "Exited", status: "exit status: 0" });
    expect(seen).toEqual([{ bytes: Buffer.byteLength(LONG) }]);
  });

  it("ends as the CLI does when it reads none of it", async () => {
    const ended = await Cli.stream(
      {
        command: "sh",
        args: ["-c", "exit 3"],
        env: { PATH: process.env.PATH ?? "" },
        cwd: tmpdir(),
        input: LONG,
      },
      "fake",
      10_000,
      sink(),
      () => undefined,
    );
    expect(ended).toMatchObject({ _tag: "Exited", status: "exit status: 3" });
  });

  it("is not read at all by a CLI given no input: its stdin is closed", async () => {
    const seen: Array<unknown> = [];
    await Cli.stream(
      {
        command: "sh",
        args: ["-c", 'printf \'{"bytes":%d}\\n\' "$(wc -c | tr -d " ")"'],
        env: { PATH: process.env.PATH ?? "" },
        cwd: tmpdir(),
      },
      "fake",
      10_000,
      sink(),
      (e) => {
        seen.push(e);
        return undefined;
      },
    );
    expect(seen).toEqual([{ bytes: 0 }]);
  });
});
