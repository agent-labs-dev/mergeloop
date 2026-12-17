// Claude Code, headless (`claude -p`), in the job's worktree: `crates/resolver/src/claude.rs`.
// It loads user settings only (`--setting-sources user`) and only the MCP configuration it is
// given, which is none (`--strict-mcp-config`).
import { keepable, Price, Str } from "@mergeloop/core";
import * as Option from "effect/Option";
import { gaveUp } from "../markers.ts";
import type { Outcome } from "../reply.ts";
import { bypassProxy, type Ended, inherited, type Spawn, stream } from "./cli.ts";

/** What the agent may use: to edit and run the repo's tools, or only to read. */
export type Access = "Edit" | "Read";

export interface Config {
  /** An Anthropic API key, or a job's token for the proxy at `baseUrl`. */
  readonly apiKey: string | undefined;
  /** The Anthropic API's URL; none is the CLI's default. */
  readonly baseUrl: string | undefined;
  readonly model: string;
  readonly effort: string;
  readonly timeoutMs: number;
  /** The CLI has no turn limit, so the assistant messages in the stream are counted. */
  readonly maxTurns: number;
}

/** What a run made: its turns, its cost by our prices, its answer, and how it ended. */
export interface Resolution {
  readonly turns: number;
  readonly costUsd: Option.Option<number>;
  readonly text: string;
  readonly outcome: Outcome;
}

export const allowedTools = (access: Access): string =>
  access === "Edit"
    ? // The job's container is the sandbox. A conflict in a generated file takes the repo's own
      // tools to resolve, and no list can name those.
      "Read,Glob,Grep,Edit,Write,Bash"
    : "Read,Glob,Grep,Bash(git status:*),Bash(git diff:*),Bash(git log:*),Bash(git show:*)";

export const command = (
  config: Config,
  workdir: string,
  prompt: string,
  access: Access,
  env: Readonly<Record<string, string | undefined>>,
):
  | { readonly _tag: "Spawn"; readonly spawn: Spawn }
  | { readonly _tag: "Refused"; readonly why: string } => {
  if (config.apiKey === undefined) {
    return { _tag: "Refused", why: "no Anthropic API key: add one in the dashboard settings" };
  }
  const base = config.baseUrl;
  return {
    _tag: "Spawn",
    spawn: {
      command: "claude",
      cwd: workdir,
      // `-p` with no prompt reads it from stdin.
      input: prompt,
      // `--bare` reads only ANTHROPIC_API_KEY, never a login on the machine.
      env: {
        ...inherited(env),
        ANTHROPIC_API_KEY: config.apiKey,
        ...(base === undefined ? {} : { ANTHROPIC_BASE_URL: base, ...bypassProxy(env, base) }),
      },
      args: [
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
        config.model,
        "--effort",
        config.effort,
        // Anything not in the allowlist is denied, never prompted.
        "--permission-mode",
        "dontAsk",
        "--allowedTools",
        allowedTools(access),
      ],
    },
  };
};

/**
 * The errors an assistant message names, as the Agent SDK types `SDKAssistantMessageError`,
 * that are the provider's: the key, its account or credit, its limit or an outage. Any other,
 * such as `invalid_request`, fails the run as any other failure.
 */
export const REFUSALS = [
  "authentication_failed",
  "oauth_org_not_allowed",
  "account_on_hold",
  "billing_error",
  "rate_limit",
  "overloaded",
  "server_error",
  "cloud_credential_error",
] as const;

type Json = Record<string, unknown>;
const field = (v: unknown, k: string): unknown =>
  v !== null && typeof v === "object" ? (v as Json)[k] : undefined;
/** Rust's `as_u64`: a whole number from 0 up, or nothing. */
const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/**
 * What the run cost, from the tokens the `result` event counts per model: none when it names a
 * model we have no price for, or lacks a count we bill. The CLI's own `total_cost_usd` is not
 * used, so a run costs the same by our prices whichever CLI ran it.
 */
export const costUsd = (result: unknown): Option.Option<number> => {
  const models = field(result, "modelUsage");
  if (models === null || typeof models !== "object" || Array.isArray(models)) return Option.none();
  const entries = Object.entries(models as Json);
  if (entries.length === 0) return Option.none();
  let sum = 0;
  for (const [name, m] of entries) {
    const n = (k: string) => count(field(m, k));
    const usage = {
      input: n("inputTokens"),
      cacheRead: n("cacheReadInputTokens"),
      cacheWrite: n("cacheCreationEphemeral5mInputTokens"),
      cacheWriteLong: n("cacheCreationEphemeral1hInputTokens"),
      output: n("outputTokens"),
    };
    const written = n("cacheCreationInputTokens");
    if (Object.values(usage).some((v) => v === undefined) || written === undefined)
      return Option.none();
    const u = usage as Price.Usage;
    if (u.cacheWrite + u.cacheWriteLong !== written) return Option.none();
    const canonical = field(m, "canonicalModel");
    const cost = Price.costUsd(u, typeof canonical === "string" ? canonical : name);
    if (Option.isNone(cost)) return Option.none();
    sum += cost.value;
  }
  return Option.some(sum);
};

/** How the run ended, from the CLI's `result` event, and whether the provider `refused` it. */
export const outcome = (ended: Ended, result: unknown, refused: boolean): Outcome => {
  if (ended._tag !== "Exited") return { _tag: ended._tag, why: ended.why };
  const failed = (why: string): Outcome => ({ _tag: refused ? "Unavailable" : "Failed", why });
  if (result === undefined) {
    return failed(`claude exited (${ended.status}) with no result: ${Str.trim(ended.stderr)}`);
  }
  const text = field(result, "result");
  if (field(result, "is_error") === true) {
    const subtype = field(result, "subtype");
    return failed(
      `claude: ${typeof text === "string" ? text : typeof subtype === "string" ? subtype : "error"}`,
    );
  }
  return Option.match(gaveUp(typeof text === "string" ? text : ""), {
    onNone: (): Outcome => ({ _tag: "Resolved" }),
    onSome: (why): Outcome => ({ _tag: "GaveUp", why }),
  });
};

/** What a `claude -p --output-format stream-json` run has said so far. */
export const run = () => {
  let turns = 0;
  /** The `result` event, the run's last. */
  let result: unknown;
  /** The last assistant message carried the provider's error, before the model ever worked. */
  let refused = false;
  /** An assistant turn without an error has run: a later provider error still counts. */
  let worked = false;
  return {
    /** Takes one event; says why the run must stop, once it went over its turns. */
    on: (event: unknown, maxTurns: number): string | undefined => {
      const type = field(event, "type");
      if (type === "assistant") {
        turns++;
        const error = field(event, "error");
        const providers = (REFUSALS as ReadonlyArray<unknown>).includes(error);
        worked ||= error === undefined || error === null;
        refused = providers && !worked;
        if (turns > maxTurns) return `Claude went over ${maxTurns} turns`;
      } else if (type === "result") result = event;
      return undefined;
    },
    end: (ended: Ended): Resolution => {
      const text = field(result, "result");
      return {
        turns,
        costUsd: result === undefined ? Option.none() : costUsd(result),
        text: keepable(typeof text === "string" ? text : ""),
        outcome: outcome(ended, result, refused),
      };
    },
  };
};

/**
 * Runs Claude Code on `prompt` to its end: `run_within` of the Rust. A run that could not start,
 * or whose transcript could not be written, is an error that says why, as the Rust's is.
 */
export const resolve = async (
  config: Config,
  workdir: string,
  prompt: string,
  access: Access,
  transcript: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = config.timeoutMs,
): Promise<Resolution> => {
  const cmd = command(config, workdir, prompt, access, env);
  if (cmd._tag === "Refused") throw new Error(cmd.why);
  const r = run();
  return r.end(
    await stream(cmd.spawn, "claude", timeoutMs, transcript, (e) => r.on(e, config.maxTurns)),
  );
};
