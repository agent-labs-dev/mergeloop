// Codex, headless: `crates/resolver/src/codex.rs`, its tests ported by name.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";
import type { Ended } from "../../src/agent/cli.ts";
import * as Cli from "../../src/agent/cli.ts";
import * as Codex from "../../src/agent/codex.ts";

const config = (more: Partial<Codex.Config> = {}): Codex.Config => ({
  provider: "openai",
  apiKey: "job-token",
  baseUrl: "http://orchestrator/openai/v1",
  model: "gpt-6.1-sol",
  effort: "high",
  timeoutMs: 1_000,
  maxTurns: 3,
  onPlan: false,
  ...more,
});
const spawn = (c = config()) => {
  const cmd = Codex.command(c, ".", "p", {});
  if (cmd._tag !== "Spawn") throw new Error(cmd.why);
  return cmd.spawn;
};
const item = (type: string, text: string) => ({ type: "item.completed", item: { type, text } });
const ok = (stderr = ""): Ended => ({ _tag: "Exited", status: "exit status: 0", stderr });
const priced = (r: ReturnType<typeof Codex.run>, model: string | undefined) => r.end(ok(), model);

describe("Codex", () => {
  // `codex_calls_the_api_at_the_base_url_with_the_token`
  it("codexCallsTheApiAtTheBaseUrlWithTheToken", () => {
    const s = spawn();
    expect(s.command).toBe("codex");
    expect(s.env[Codex.KEY_VAR]).toBe("job-token");
    expect(s.env.NO_PROXY).toBe("orchestrator");
    for (const arg of [
      'model_providers.mergeloop.base_url="http://orchestrator/openai/v1"',
      'model_providers.mergeloop.env_key="MERGEPATROL_API_KEY"',
      'model_reasoning_effort="high"',
      "gpt-6.1-sol",
    ]) {
      expect(s.args, arg).toContain(arg);
    }
    // Differs from the Rust on purpose: the prompt goes on stdin (`-`), not as the last argument,
    // so no prompt is past one argument's limit.
    expect(s.args.at(-1)).toBe("-");
    expect(s.input).toBe("p");
  });

  // `codex_reads_no_agents_md_of_its_own`
  it("codexReadsNoAgentsMdOfItsOwn", () => {
    const args = spawn().args;
    const i = args.indexOf("project_doc_max_bytes=0");
    expect(args[i - 1]).toBe("-c");
  });

  // `no_key_says_whose`
  it("noKeySaysWhose", () => {
    expect(Codex.command(config({ apiKey: undefined }), ".", "p", {})).toEqual({
      _tag: "Refused",
      why: "no OpenAI API key: add one in the dashboard settings",
    });
  });

  // `a_completed_run_counts_what_the_agent_did`
  it("aCompletedRunCountsWhatTheAgentDid", () => {
    const r = Codex.run();
    for (const e of [
      item("error", "Model metadata not found"),
      item("reasoning", ""),
      item("command_execution", ""),
      item("file_change", ""),
      item("agent_message", "Done."),
      {
        type: "turn.completed",
        usage: { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 },
      },
    ]) {
      expect(r.on(e, 10)).toBeUndefined();
    }
    const end = priced(r, "gpt-6.1-sol");
    expect([end.turns, end.costUsd, end.outcome]).toEqual([
      3,
      Option.some(0),
      { _tag: "Resolved" },
    ]);
  });

  // `a_run_is_priced_from_its_tokens`
  it("aRunIsPricedFromItsTokens", () => {
    const usage = {
      type: "turn.completed",
      usage: {
        input_tokens: 620813,
        cached_input_tokens: 560591,
        cache_write_input_tokens: 60177,
        output_tokens: 4391,
        reasoning_output_tokens: 930,
      },
    };
    const with_ = (e: unknown, model: string | undefined) => {
      const r = Codex.run();
      r.on(e, 10);
      return priced(r, model).costUsd;
    };
    // 45 input at $2, 560,591 read at $0.10, 60,177 written at $2.50, 4,391 out at $10.
    expect(Math.abs(Option.getOrThrow(with_(usage, "gpt-6.1-sol")) - 0.2505016)).toBeLessThan(1e-9);
    expect(with_(usage, "some/openrouter-model")).toEqual(Option.none());
    // A counter left out, as a change to Codex's events could.
    for (const missing of ["input_tokens", "cached_input_tokens", "output_tokens"]) {
      const u: Record<string, unknown> = { ...usage.usage };
      delete u[missing];
      expect(with_({ type: "turn.completed", usage: u }, "gpt-6.1-sol"), missing).toEqual(
        Option.none(),
      );
    }
    // Left out, the cache writes are none; there but not a count, unknown.
    const { cache_write_input_tokens: _, ...noWrites } = usage.usage;
    expect(Option.isSome(with_({ type: "turn.completed", usage: noWrites }, "gpt-6.1-sol"))).toBe(
      true,
    );
    for (const bad of [null, "100", -1]) {
      const u = { ...usage.usage, cache_write_input_tokens: bad };
      expect(with_({ type: "turn.completed", usage: u }, "gpt-6.1-sol"), String(bad)).toEqual(
        Option.none(),
      );
    }
    // More read and written than input in all: unknown, not negative.
    const over = { ...usage.usage, input_tokens: 10 };
    expect(with_({ type: "turn.completed", usage: over }, "gpt-6.1-sol")).toEqual(Option.none());
    // On a ChatGPT plan.
    expect(with_(usage, undefined)).toEqual(Option.none());
  });

  // `the_last_message_can_give_up`
  it("theLastMessageCanGiveUp", () => {
    const r = Codex.run();
    r.on(item("agent_message", "Looking."), 10);
    r.on(item("agent_message", "MERGEPATROL_GIVE_UP: both sides rename it"), 10);
    r.on({ type: "turn.completed" }, 10);
    expect(priced(r, "gpt-6.1-sol").outcome).toEqual({
      _tag: "GaveUp",
      why: "both sides rename it",
    });
  });

  // `too_many_turns_stop_the_run_and_keep_its_turns`
  it("tooManyTurnsStopTheRunAndKeepItsTurns", () => {
    const r = Codex.run();
    for (let i = 0; i < 3; i++) expect(r.on(item("command_execution", ""), 3)).toBeUndefined();
    const why = r.on(item("command_execution", ""), 3);
    expect(why).toBe("Codex went over 3 turns");
    const end = r.end({ _tag: "OverTurns", why: why ?? "" }, "gpt-6.1-sol");
    expect([end.turns, end.outcome]).toEqual([
      4,
      { _tag: "OverTurns", why: "Codex went over 3 turns" },
    ]);
  });

  // `commentary_and_final_messages_do_not_exhaust_codex_turns`
  it("commentaryAndFinalMessagesDoNotExhaustCodexTurns", () => {
    const r = Codex.run();
    for (const e of [
      item("agent_message", "Inspecting diff."),
      item("command_execution", ""),
      item("agent_message", "Checking callers."),
      item("command_execution", ""),
      item("file_change", ""),
      item("agent_message", '{"summary":"ok","findings":[]}'),
      { type: "turn.completed" },
    ]) {
      expect(r.on(e, 3)).toBeUndefined();
    }
    const end = priced(r, "gpt-6.1-sol");
    expect([end.turns, end.text, end.outcome]).toEqual([
      6,
      '{"summary":"ok","findings":[]}',
      { _tag: "Resolved" },
    ]);
  });

  // `a_failed_or_unfinished_turn_fails_the_run`
  it("aFailedOrUnfinishedTurnFailsTheRun", () => {
    const failed = Codex.run();
    failed.on({ type: "turn.failed", error: { message: "401 Unauthorized" } }, 10);
    expect(priced(failed, "gpt-6.1-sol").outcome).toEqual({
      _tag: "Failed",
      why: "codex: 401 Unauthorized",
    });
    const noMessage = Codex.run();
    noMessage.on({ type: "turn.failed" }, 10);
    expect(priced(noMessage, "gpt-6.1-sol").outcome).toEqual({
      _tag: "Failed",
      why: "codex: the turn failed",
    });
    const unfinished = Codex.run().end(ok("boom\n"), "gpt-6.1-sol");
    expect(unfinished.costUsd, "what it spent is unknown, not $0").toEqual(Option.none());
    expect(unfinished.outcome).toEqual({
      _tag: "Failed",
      why: "codex exited (exit status: 0) with no result: boom",
    });
    // Trimmed as the Rust trims: U+0085 is whitespace to it, U+FEFF is not.
    expect(Codex.run().end(ok("\ufeffboom\u0085"), "gpt-6.1-sol").outcome).toEqual({
      _tag: "Failed",
      why: "codex exited (exit status: 0) with no result: \ufeffboom",
    });
  });

  it("runs as the Rust does: one turn, no user config, nothing asked for approval", () => {
    const args = spawn(config({ effort: 'a"b\\c' })).args;
    expect(args.slice(0, 5)).toEqual([
      "exec",
      "--json",
      "--ephemeral",
      "--ignore-user-config",
      "--dangerously-bypass-approvals-and-sandbox",
    ]);
    expect(args).toContain('model_reasoning_effort="a\\"b\\\\c"');
    expect(args).toContain('model_provider="mergeloop"');
    expect(args).toContain('model_providers.mergeloop.wire_api="responses"');
    expect(args).toContain('model_providers.mergeloop.name="MergeLoop"');
  });

  it("keeps the last message as stored text", () => {
    const r = Codex.run();
    r.on(item("agent_message", "a\u0000b"), 10);
    r.on({ type: "turn.completed" }, 10);
    expect(priced(r, undefined).text).toBe("a\uFFFDb");
  });
});

describe("Codex's environment, and resolve", () => {
  it("inherits what the image sets for its tools, and sets its key; nothing else", () => {
    const parent = {
      HOME: "/home/node",
      PATH: "/usr/bin:/bin",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      CARGO_HOME: "/home/node/.cargo",
      GITHUB_TOKEN: "ghs_x",
      OPENAI_API_KEY: "the parent's",
      MERGEPATROL_API_KEY: "the parent's",
    };
    const cmd = Codex.command(config(), ".", "p", parent);
    if (cmd._tag !== "Spawn") throw new Error(cmd.why);
    expect(cmd.spawn.env).toEqual({
      HOME: "/home/node",
      PATH: "/usr/bin:/bin",
      SSL_CERT_FILE: "/etc/ssl/certs/ca-certificates.crt",
      CARGO_HOME: "/home/node/.cargo",
      MERGEPATROL_API_KEY: "job-token",
      NO_PROXY: "orchestrator",
      no_proxy: "orchestrator",
    });
  });

  /** A fake `codex` on PATH that prints `lines`, then does `then`. */
  const fake = (lines: ReadonlyArray<unknown>, then = "") => {
    const bin = mkdtempSync(join(tmpdir(), "fake-codex-"));
    const out = lines.map((l) => `echo '${JSON.stringify(l)}'`).join("\n");
    writeFileSync(join(bin, "codex"), `#!/bin/sh\n${out}\n${then}\n`);
    chmodSync(join(bin, "codex"), 0o755);
    return { PATH: `${bin}:${process.env.PATH ?? ""}`, HOME: bin };
  };
  const transcript = () => join(mkdtempSync(join(tmpdir(), "t-")), "t.jsonl");
  const done = {
    type: "turn.completed",
    usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 },
  };

  it("runs Codex to its end within its turns and time, priced unless on a plan", async () => {
    const env = fake([item("agent_message", "Done."), done]);
    const r = await Codex.resolve(
      config({ maxTurns: 3, timeoutMs: 10_000 }),
      tmpdir(),
      "p",
      transcript(),
      env,
    );
    expect([r.turns, r.outcome, r.text, Option.isSome(r.costUsd)]).toEqual([
      1,
      { _tag: "Resolved" },
      "Done.",
      true,
    ]);
    const plan = await Codex.resolve(
      config({ onPlan: true, timeoutMs: 10_000 }),
      tmpdir(),
      "p",
      transcript(),
      env,
    );
    expect(plan.costUsd).toEqual(Option.none());
    const many = fake([item("command_execution", ""), item("command_execution", ""), done]);
    const over = await Codex.resolve(
      config({ maxTurns: 1, timeoutMs: 10_000 }),
      tmpdir(),
      "p",
      transcript(),
      many,
    );
    expect(over.outcome).toEqual({ _tag: "OverTurns", why: "Codex went over 1 turns" });
    const slow = await Codex.resolve(
      config({ timeoutMs: 300 }),
      tmpdir(),
      "p",
      transcript(),
      fake([], "sleep 30"),
    );
    expect(slow.outcome).toEqual({ _tag: "TimedOut", why: "codex did not finish in 300ms" });
  });

  // As the Rust's `run_within` errs: the job then fails as the resolver's error, with no spend.
  it("a run that cannot start, or whose transcript cannot be written, is an error that says why", async () => {
    await expect(
      Codex.resolve(config({ apiKey: undefined }), tmpdir(), "p", transcript(), fake([])),
    ).rejects.toThrow("no OpenAI API key: add one in the dashboard settings");
    await expect(
      Codex.resolve(config({}), tmpdir(), "p", transcript(), { PATH: "/nowhere" }),
    ).rejects.toThrow("spawn codex: No such file or directory (os error 2)");
    const dir = mkdtempSync(join(tmpdir(), "a-dir-"));
    await expect(
      Codex.resolve(config({ timeoutMs: 10_000 }), tmpdir(), "p", dir, fake([])),
    ).rejects.toThrow("write the transcript");
  });
});

const recordings = new URL("../fixtures/agent/", import.meta.url).pathname;

/** The recorded runs that are the provider refusing before any work. */
const REFUSING = [
  "key-refused",
  "payment-required",
  "forbidden",
  "quota-refused",
  "rate-limited",
  "rate-limited-stream",
  "usage-limit",
  "outage",
  "bad-gateway",
  "unavailable",
  "gateway-timeout",
  "overloaded",
];

/** Why a recorded run's turn failed, as the pinned Codex printed it. */
const failure = (name: string): string => {
  for (const line of readFileSync(join(recordings, `codex-${name}.jsonl`), "utf8").split("\n")) {
    if (line === "") continue;
    const e = JSON.parse(line) as { type: string; error?: { message: string } };
    if (e.type === "turn.failed" && e.error !== undefined) return e.error.message;
  }
  throw new Error(`codex-${name}.jsonl: no failed turn`);
};

// Differs from the Rust on purpose: the Rust's Codex run is "failed" whatever stopped it. Here a
// turn that failed before the agent did anything, with what Codex prints for the provider's
// refusal (a key, a plan, a quota, a rate limit, an outage), is "unavailable", as Claude's is.
// Every message is the pinned Codex's own, from a recording.
describe("a provider's refusal, for Codex", () => {
  const failedWith = (message: string, before: Array<unknown> = []) => {
    const r = Codex.run();
    for (const e of before) r.on(e, 10);
    r.on({ type: "turn.failed", error: { message } }, 10);
    return r.end(ok(), "gpt-6.1-sol").outcome;
  };

  it("is unavailable when the turn failed before any work, for each refusal Codex prints", () => {
    for (const name of REFUSING) {
      const message = failure(name);
      expect(failedWith(message), name).toEqual({ _tag: "Unavailable", why: `codex: ${message}` });
    }
  });

  it("is a failure for anything else", () => {
    for (const name of ["request-refused", "not-found", "stream-failed"]) {
      expect(failedWith(failure(name))._tag, name).toBe("Failed");
    }
    for (const message of [
      "unexpected status 400 Bad Request: bad",
      "unexpected status 500 Internal Server Error: bad",
      "exceeded retry limit, last status: 400 Bad Request",
      "exceeded retry limit, last status: 503 Service Unavailable",
      "the turn failed",
      "Quota exceeded is not how this message starts",
      "a rate limit exceeded: no",
    ]) {
      expect(failedWith(message)._tag, message).toBe("Failed");
    }
  });

  it("counts an item the agent started as work, done or not; its thinking and plan not", () => {
    const started = (type: string | undefined) => ({
      type: "item.started",
      item: type === undefined ? { id: "i" } : { id: "i", type },
    });
    const refused = failure(REFUSING[0] as string);
    for (const kind of [
      "command_execution",
      "file_change",
      "mcp_tool_call",
      "web_search",
      "x",
      undefined,
    ])
      expect(failedWith(refused, [started(kind)])._tag, String(kind)).toBe("Failed");
    for (const kind of ["reasoning", "todo_list", "error"])
      expect(failedWith(refused, [started(kind)])._tag, kind).toBe("Unavailable");
  });

  it("is a failure, whatever the refusal, once the agent has worked", () => {
    for (const name of REFUSING) {
      expect(failedWith(failure(name), [item("command_execution", "")])._tag, name).toBe("Failed");
    }
    // As the pinned Codex printed it: a command run, then the provider refusing.
    for (const name of ["work-then-unavailable", "work-then-usage-limit"]) {
      const r = Codex.run();
      for (const line of readFileSync(join(recordings, `codex-${name}.jsonl`), "utf8").split("\n"))
        if (line !== "") r.on(JSON.parse(line), 10);
      const end = r.end(ok(), "gpt-6.1-sol");
      expect([end.turns, end.outcome._tag], name).toEqual([1, "Failed"]);
    }
  });
});

// What the pinned Codex printed against a scripted local fake of the Responses API
// (`record-codex.ts`), read through the driver's own stream, must be what the Rust's own `Run`
// reads of it (`crates/resolver/src/fixtures.rs` writes `codex.rust.jsonl`).
describe("Codex's recorded runs", () => {
  const agent = new URL("../fixtures/agent/", import.meta.url).pathname;

  it("read as the Rust reads them, byte for byte", async () => {
    const names = readdirSync(agent)
      .filter((n) => n.startsWith("codex-") && n.endsWith(".jsonl"))
      .sort();
    expect(names.length).toBeGreaterThanOrEqual(20);
    let ours = "";
    for (const name of names) {
      const r = Codex.run();
      const ended = await Cli.stream(
        {
          command: "cat",
          args: [join(agent, name)],
          env: { PATH: process.env.PATH ?? "" },
          cwd: agent,
        },
        "codex",
        30_000,
        join(mkdtempSync(join(tmpdir(), "replay-")), "t.jsonl"),
        (e) => r.on(e, 10),
      );
      const end = r.end(ended, "gpt-6.1-sol");
      const out = {
        cost: Option.getOrNull(end.costUsd),
        outcome: end.outcome,
        text: end.text,
        turns: end.turns,
      };
      ours += `${JSON.stringify({ name, out })}\n`;
    }
    // The refusals are where the TypeScript differs from the Rust on purpose: the same reason,
    // "unavailable" where the Rust says "failed". Everything else is the same, byte for byte.
    const refused = new Set(REFUSING.map((name) => `codex-${name}.jsonl`));
    const rust = readFileSync(join(agent, "codex.rust.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => {
        const e = JSON.parse(l) as { name: string; out: { outcome: { _tag: string } } };
        if (!refused.has(e.name)) return l;
        expect(e.out.outcome._tag, e.name).toBe("Failed");
        return JSON.stringify({
          ...e,
          out: { ...e.out, outcome: { ...e.out.outcome, _tag: "Unavailable" } },
        });
      })
      .join("\n");
    expect(ours).toBe(`${rust}\n`);
  });
});

// The pinned CLI itself, run as the driver runs it, against the local fake: where the pinned
// Codex is on PATH (`MERGELOOP_PINNED_CLIS=1`), as when recording. CI has no pinned CLI.
describe.runIf(process.env.MERGELOOP_PINNED_CLIS === "1")(
  "the pinned Codex, through the driver",
  () => {
    it("reaches the API with nothing but the driver's environment and a parent's", async () => {
      const { serve, MODEL } = await import("../fixtures/agent/fake-openai.ts");
      const fake = await serve([{ text: "Done." }]);
      const home = mkdtempSync(join(tmpdir(), "home-"));
      const r = await Codex.resolve(
        config({ baseUrl: fake.url, model: MODEL, maxTurns: 5, timeoutMs: 120_000 }),
        mkdtempSync(join(tmpdir(), "work-")),
        "p",
        join(home, "t.jsonl"),
        { PATH: process.env.PATH, HOME: home },
      );
      await fake.close();
      expect(fake.seen.some((s) => s.startsWith("POST"))).toBe(true);
      expect([r.outcome, r.text]).toEqual([{ _tag: "Resolved" }, "Done."]);
    }, 180_000);
  },
);
