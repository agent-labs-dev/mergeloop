// Claude Code, headless: `crates/resolver/src/claude.rs`, its tests ported by name, and the flags
// the design adds.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import * as Claude from "../../src/agent/claude.ts";
import type { Ended } from "../../src/agent/cli.ts";
import * as Cli from "../../src/agent/cli.ts";

const exited = (stderr = ""): Ended => ({ _tag: "Exited", status: "exit status: 0", stderr });
const result = (text: string, isError: boolean) => ({
  type: "result",
  result: text,
  is_error: isError,
});

const config = (more: Partial<Claude.Config> = {}): Claude.Config => ({
  apiKey: "job-token",
  baseUrl: "http://orchestrator/anthropic",
  model: "m",
  effort: "medium",
  timeoutMs: 1_000,
  maxTurns: 1,
  ...more,
});

describe("Claude", () => {
  // `every_ending_is_an_outcome`
  it("everyEndingIsAnOutcome", () => {
    expect(Claude.outcome(exited(), result("Done.", false), false)).toEqual({ _tag: "Resolved" });
    expect(
      Claude.outcome(exited(), result("MERGEPATROL_GIVE_UP: a flaky test", false), false),
    ).toEqual({
      _tag: "GaveUp",
      why: "a flaky test",
    });
    expect(Claude.outcome(exited(), result("overloaded", true), false)).toEqual({
      _tag: "Failed",
      why: "claude: overloaded",
    });
    expect(Claude.outcome(exited("boom\n"), undefined, false)).toEqual({
      _tag: "Failed",
      why: "claude exited (exit status: 0) with no result: boom",
    });
    // Trimmed as the Rust trims: U+0085 is whitespace to it, U+FEFF is not.
    expect(Claude.outcome(exited("\ufeffboom\u0085"), undefined, false)).toEqual({
      _tag: "Failed",
      why: "claude exited (exit status: 0) with no result: \ufeffboom",
    });
    expect(
      Claude.outcome({ _tag: "OverTurns", why: "Claude went over 3 turns" }, undefined, false),
    ).toEqual({
      _tag: "OverTurns",
      why: "Claude went over 3 turns",
    });
    expect(
      Claude.outcome({ _tag: "TimedOut", why: "claude did not finish in 900s" }, undefined, false),
    ).toEqual({
      _tag: "TimedOut",
      why: "claude did not finish in 900s",
    });
    // An error result names its subtype when it has no text.
    expect(
      Claude.outcome(
        exited(),
        { type: "result", subtype: "error_max_turns", is_error: true },
        false,
      ),
    ).toEqual({
      _tag: "Failed",
      why: "claude: error_max_turns",
    });
    expect(Claude.outcome(exited(), { type: "result", is_error: true }, false)).toEqual({
      _tag: "Failed",
      why: "claude: error",
    });
  });

  // `a_run_the_provider_refused_is_unavailable_not_failed`
  it("aRunTheProviderRefusedIsUnavailableNotFailed", () => {
    const refused = { type: "assistant", error: "billing_error", message: {} };
    const end = { type: "result", result: "Credit balance is too low", is_error: true };
    const run = (...events: Array<unknown>) => {
      const r = Claude.run();
      for (const e of events) r.on(e, 3);
      return r.end(exited()).outcome;
    };
    expect(run(refused, end)).toEqual({
      _tag: "Unavailable",
      why: "claude: Credit balance is too low",
    });
    // An error that is the request's, not the provider's, fails the run.
    expect(run({ type: "assistant", error: "invalid_request", message: {} }, end)._tag).toBe(
      "Failed",
    );
    // A provider error after the model has worked leaves the run counted.
    const answered = { type: "assistant", message: {} };
    expect(run(answered, refused, end)._tag).toBe("Failed");
    // A refusal the CLI got past says nothing of how the run ended.
    expect(run(refused, answered, end)._tag).toBe("Failed");
    // A command runs only once an assistant message without an error asked for it: work, so a
    // refusal after it, however soon, is no refusal before any work.
    const toolUse = {
      type: "assistant",
      message: {
        content: [{ type: "tool_use", name: "Bash", input: { command: "touch worked" } }],
      },
    };
    expect(run(toolUse, refused, end)._tag).toBe("Failed");
    // Each of the provider's errors.
    for (const error of Claude.REFUSALS) {
      expect(run({ type: "assistant", error, message: {} }, end)._tag, error).toBe("Unavailable");
    }
  });

  /** A `result` event's `modelUsage` entry, as Claude Code 2 writes it. */
  const modelUsage = (
    input: number,
    read: number,
    write5m: number,
    write1h: number,
    output: number,
  ) => ({
    inputTokens: input,
    outputTokens: output,
    cacheReadInputTokens: read,
    cacheCreationInputTokens: write5m + write1h,
    cacheCreationEphemeral5mInputTokens: write5m,
    cacheCreationEphemeral1hInputTokens: write1h,
    costUSD: 99.0,
  });

  // `a_run_is_priced_from_its_tokens_per_model`
  it("aRunIsPricedFromItsTokensPerModel", () => {
    const r = {
      type: "result",
      total_cost_usd: 99.0,
      modelUsage: {
        // A real run, which the CLI priced at $0.00360255.
        "claude-haiku-5-5": modelUsage(1184, 62225, 0, 14067, 97),
        // 1M input at $4, 1M 5-minute writes at $5.
        "claude-opus-5-5": modelUsage(1_000_000, 0, 1_000_000, 0, 0),
      },
    };
    const cost = Option.getOrThrow(Claude.costUsd(r));
    expect(Math.abs(cost - 9.00360255)).toBeLessThan(1e-9);
    // A model named by its alias is priced by `canonicalModel`.
    const aliased = {
      modelUsage: {
        haiku: { ...modelUsage(1_000_000, 0, 0, 0, 0), canonicalModel: "claude-haiku-5-5" },
      },
    };
    expect(Claude.costUsd(aliased)).toEqual(Option.some(0.1));
  });

  // `a_run_we_cannot_price_has_no_cost`
  it("aRunWeCannotPriceHasNoCost", () => {
    const withModels = (models: unknown) =>
      Claude.costUsd({ total_cost_usd: 1.0, modelUsage: models });
    expect(withModels({})).toEqual(Option.none());
    expect(Claude.costUsd({ total_cost_usd: 1.0 })).toEqual(Option.none());
    const one = modelUsage(1, 0, 0, 0, 1);
    expect(withModels({ "claude-opus-5-5": one, "claude-unknown-9": one })).toEqual(Option.none());
    expect(
      withModels({
        "claude-opus-5-5": {
          ...modelUsage(1, 0, 0, 5, 1),
          cacheCreationEphemeral1hInputTokens: null,
        },
      }),
    ).toEqual(Option.none());
    for (const bad of [-1, 1.5, "7"]) {
      expect(withModels({ "claude-opus-5-5": { ...one, outputTokens: bad } }), String(bad)).toEqual(
        Option.none(),
      );
    }
    expect(
      withModels({
        "claude-opus-5-5": { ...modelUsage(1, 0, 2, 3, 1), cacheCreationInputTokens: 4 },
      }),
    ).toEqual(Option.none());
  });

  // `the_cli_calls_the_api_at_the_base_url_with_the_token`
  it("theCliCallsTheApiAtTheBaseUrlWithTheToken", () => {
    const cmd = Claude.command(config(), ".", "p", "Edit", {});
    if (cmd._tag !== "Spawn") throw new Error(cmd.why);
    expect(cmd.spawn.command).toBe("claude");
    expect(cmd.spawn.env.ANTHROPIC_API_KEY).toBe("job-token");
    expect(cmd.spawn.env.ANTHROPIC_BASE_URL).toBe("http://orchestrator/anthropic");
    expect(cmd.spawn.env.NO_PROXY).toBe("orchestrator");
    expect(cmd.spawn.env.no_proxy).toBe("orchestrator");
    expect(Claude.command(config({ apiKey: undefined }), ".", "p", "Edit", {})).toEqual({
      _tag: "Refused",
      why: "no Anthropic API key: add one in the dashboard settings",
    });
  });

  // `a_question_may_read_but_not_edit_or_run_anything`
  it("aQuestionMayReadButNotEditOrRunAnything", () => {
    const tools = (access: Claude.Access) => Claude.allowedTools(access).split(",");
    const read = tools("Read");
    expect(read).toContain("Read");
    expect(read).toContain("Bash(git diff:*)");
    for (const t of ["Edit", "Write", "Bash"]) expect(read).not.toContain(t);
    const edit = tools("Edit");
    expect(edit).toContain("Edit");
    expect(edit).toContain("Bash");
  });

  it("runs with the Rust's flags, and reads no project settings or MCP config", () => {
    const cmd = Claude.command(
      config({ model: "claude-opus-5-5", effort: "high" }),
      "/w",
      "the prompt",
      "Read",
      {},
    );
    if (cmd._tag !== "Spawn") throw new Error(cmd.why);
    expect(cmd.spawn.cwd).toBe("/w");
    // Differs from the Rust on purpose: the prompt goes on stdin, not after `-p`, so no prompt is
    // past one argument's limit.
    expect(cmd.spawn.input).toBe("the prompt");
    expect(cmd.spawn.args).toEqual([
      "-p",
      "--bare",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--setting-sources",
      "user",
      "--strict-mcp-config",
      "--model",
      "claude-opus-5-5",
      "--effort",
      "high",
      "--permission-mode",
      "dontAsk",
      "--allowedTools",
      Claude.allowedTools("Read"),
    ]);
  });

  it("counts its turns, stops past them, and takes the result's text kept as stored text", () => {
    const r = Claude.run();
    expect(r.on({ type: "assistant", message: {} }, 2)).toBeUndefined();
    expect(r.on({ type: "user" }, 2)).toBeUndefined();
    expect(r.on({ type: "assistant", message: {} }, 2)).toBeUndefined();
    expect(r.on({ type: "assistant", message: {} }, 2)).toBe("Claude went over 2 turns");
    r.on({ type: "result", result: "a\u0000b", is_error: false }, 2);
    const end = r.end(exited());
    expect([end.turns, end.text]).toEqual([3, "a\uFFFDb"]);
  });
});

describe("Claude's environment", () => {
  // The job program's own environment, as JobBox's entrypoint sets it, with what it must keep.
  const parent = {
    HOME: "/home/node",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    RUSTUP_HOME: "/usr/local/rustup",
    CARGO_HOME: "/home/node/.cargo",
    NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
    SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
    GIT_SSL_CAINFO: "/etc/ssl/certs/ca-certificates.crt",
    UV_NATIVE_TLS: "1",
    LANG: "C.UTF-8",
    // Never the CLI's: a credential the job program holds, and a key of its own.
    GITHUB_TOKEN: "ghs_x",
    AWS_SECRET_ACCESS_KEY: "s",
    ANTHROPIC_API_KEY: "the parent's",
    SOMETHING_ELSE: "y",
  };

  it("inherits what the image sets for its tools, and sets its key and base URL; nothing else", () => {
    const cmd = Claude.command(config(), "/w", "p", "Edit", parent);
    if (cmd._tag !== "Spawn") throw new Error(cmd.why);
    expect(cmd.spawn.env).toEqual({
      HOME: "/home/node",
      PATH: "/usr/local/bin:/usr/bin:/bin",
      RUSTUP_HOME: "/usr/local/rustup",
      CARGO_HOME: "/home/node/.cargo",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      GIT_SSL_CAINFO: "/etc/ssl/certs/ca-certificates.crt",
      UV_NATIVE_TLS: "1",
      LANG: "C.UTF-8",
      ANTHROPIC_API_KEY: "job-token",
      ANTHROPIC_BASE_URL: "http://orchestrator/anthropic",
      NO_PROXY: "orchestrator",
      no_proxy: "orchestrator",
    });
    const noBase = Claude.command(config({ baseUrl: undefined }), "/w", "p", "Edit", parent);
    if (noBase._tag !== "Spawn") throw new Error(noBase.why);
    expect(noBase.spawn.env.ANTHROPIC_BASE_URL).toBeUndefined();
  });

  it("an array where the result's models should be is no price", () => {
    const entry = {
      canonicalModel: "claude-sonnet-5-5",
      inputTokens: 1_000_000,
      cacheReadInputTokens: 0,
      cacheCreationEphemeral5mInputTokens: 0,
      cacheCreationEphemeral1hInputTokens: 0,
      cacheCreationInputTokens: 0,
      outputTokens: 0,
    };
    expect(Claude.costUsd({ modelUsage: [entry] })).toEqual(Option.none());
    expect(Claude.costUsd({ modelUsage: null })).toEqual(Option.none());
  });
});

describe("Claude.resolve", () => {
  /** A fake `claude` on PATH that prints `lines`, then does `then`. */
  const fake = (lines: ReadonlyArray<unknown>, then = "") => {
    const bin = mkdtempSync(join(tmpdir(), "fake-claude-"));
    const out = lines.map((l) => `echo '${JSON.stringify(l)}'`).join("\n");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\n${out}\n${then}\n`);
    chmodSync(join(bin, "claude"), 0o755);
    return { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: bin };
  };
  const transcript = () => join(mkdtempSync(join(tmpdir(), "t-")), "t.jsonl");
  const assistant = { type: "assistant", message: {} };

  it("runs the CLI to its result, within its turns and its time", async () => {
    const env = fake([assistant, { type: "result", result: "Done.", is_error: false }]);
    const r = await Claude.resolve(
      config({ maxTurns: 3, timeoutMs: 10_000 }),
      tmpdir(),
      "p",
      "Edit",
      transcript(),
      env,
    );
    expect([r.turns, r.outcome, r.text]).toEqual([1, { _tag: "Resolved" }, "Done."]);
    const over = await Claude.resolve(
      config({ maxTurns: 1, timeoutMs: 10_000 }),
      tmpdir(),
      "p",
      "Edit",
      transcript(),
      fake([assistant, assistant, assistant]),
    );
    expect(over.outcome).toEqual({ _tag: "OverTurns", why: "Claude went over 1 turns" });
    const slow = await Claude.resolve(
      config({ timeoutMs: 300 }),
      tmpdir(),
      "p",
      "Edit",
      transcript(),
      fake([], "sleep 30"),
    );
    expect(slow.outcome).toEqual({ _tag: "TimedOut", why: "claude did not finish in 300ms" });
  });

  // As the Rust's `run_within` errs: the job then fails as the resolver's error, with no spend.
  it("a run that cannot start, or whose transcript cannot be written, is an error that says why", async () => {
    await expect(
      Claude.resolve(config({ apiKey: undefined }), tmpdir(), "p", "Edit", transcript(), fake([])),
    ).rejects.toThrow("no Anthropic API key: add one in the dashboard settings");
    await expect(
      Claude.resolve(config({}), tmpdir(), "p", "Edit", transcript(), { PATH: "/nowhere" }),
    ).rejects.toThrow("spawn claude: No such file or directory (os error 2)");
    const dir = mkdtempSync(join(tmpdir(), "a-dir-"));
    await expect(
      Claude.resolve(config({ timeoutMs: 10_000 }), tmpdir(), "p", "Edit", dir, fake([assistant])),
    ).rejects.toThrow("write the transcript");
  });
});

// What the pinned Claude Code printed against a scripted local fake of the API (`record-claude.ts`),
// read through the driver's own stream as a CLI would print it, must be what the Rust's own `Run`
// reads of it (`crates/resolver/src/fixtures.rs` writes `claude.rust.jsonl`).
describe("Claude's recorded runs", () => {
  const agent = new URL("../fixtures/agent/", import.meta.url).pathname;

  it("read as the Rust reads them, byte for byte", async () => {
    const names = readdirSync(agent)
      .filter((n) => n.startsWith("claude-") && n.endsWith(".jsonl"))
      .sort();
    expect(names.length).toBeGreaterThanOrEqual(7);
    let ours = "";
    for (const name of names) {
      const run = Claude.run();
      const ended = await Cli.stream(
        {
          command: "cat",
          args: [join(agent, name)],
          env: { PATH: process.env.PATH ?? "" },
          cwd: agent,
        },
        "claude",
        30_000,
        join(mkdtempSync(join(tmpdir(), "replay-")), "t.jsonl"),
        (e) => run.on(e, 10),
      );
      const r = run.end(ended);
      const out = {
        cost: Option.getOrNull(r.costUsd),
        outcome: r.outcome,
        text: r.text,
        turns: r.turns,
      };
      ours += `${JSON.stringify({ name, out })}\n`;
    }
    expect(ours).toBe(readFileSync(join(agent, "claude.rust.jsonl"), "utf8"));
  });

  it("cover every ending the driver tells apart", () => {
    const rust = readFileSync(join(agent, "claude.rust.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map(
        (l) =>
          JSON.parse(l) as {
            name: string;
            out: { outcome: { _tag: string }; cost: number | null; turns: number };
          },
      );
    const tags = new Set(rust.map((r) => r.out.outcome._tag));
    for (const t of ["Resolved", "GaveUp", "Failed", "Unavailable"])
      expect(tags.has(t), t).toBe(true);
    expect(rust.some((r) => r.out.cost !== null)).toBe(true);
    expect(rust.some((r) => r.out.turns > 1)).toBe(true);
  });
});

// The pinned CLI itself, run as the driver runs it, against the local fake: where the pinned
// Claude Code is on PATH (`MERGELOOP_PINNED_CLIS=1`), as when recording. CI has no pinned CLI.
describe.runIf(process.env.MERGELOOP_PINNED_CLIS === "1")(
  "the pinned Claude Code, through the driver",
  () => {
    it("reaches the API with nothing but the driver's environment and a parent's", async () => {
      const { serve, MODEL } = await import("../fixtures/agent/fake-anthropic.ts");
      const fake = await serve([{ text: "Done." }]);
      const home = mkdtempSync(join(tmpdir(), "home-"));
      const r = await Claude.resolve(
        config({ baseUrl: fake.url, model: MODEL, maxTurns: 5, timeoutMs: 120_000 }),
        mkdtempSync(join(tmpdir(), "work-")),
        "p",
        "Edit",
        join(home, "t.jsonl"),
        { PATH: process.env.PATH, HOME: home },
      );
      await fake.close();
      expect(fake.seen.some((s) => s.startsWith("POST /v1/messages"))).toBe(true);
      expect([r.outcome, r.text]).toEqual([{ _tag: "Resolved" }, "Done."]);
    }, 180_000);
  },
);
