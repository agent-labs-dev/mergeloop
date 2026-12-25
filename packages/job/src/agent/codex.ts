// Codex, headless (`codex exec`), in the job's worktree, for models behind the Responses API:
// `crates/resolver/src/codex.rs`. It ignores the user's config and reads no project docs of its own.
import { keepable, Price, Provider, Str } from "@mergeloop/core";
import * as Option from "effect/Option";
import { gaveUp } from "../markers.ts";
import type { Outcome } from "../reply.ts";
import type { Resolution } from "./claude.ts";
import { bypassProxy, type Ended, inherited, type Spawn, stream } from "./cli.ts";

/** The environment variable Codex reads the API key from. */
export const KEY_VAR = "MERGEPATROL_API_KEY";

export interface Config {
  /** Whose key it needs, for the error when there is none. */
  readonly provider: Provider.Provider;
  /** An API key, or a job's token for the proxy at `baseUrl`. */
  readonly apiKey: string | undefined;
  /** The Responses API's base URL, up to and including `/v1`. */
  readonly baseUrl: string;
  readonly model: string;
  readonly effort: string;
  readonly timeoutMs: number;
  /** Codex has no turn limit, so tool actions (commands, edits, tool calls) are counted against `maxTurns`; `agent_message` is excluded so commentary and final answers do not burn it. */
  readonly maxTurns: number;
  /** On a ChatGPT plan, which bills no tokens: its runs have no cost. */
  readonly onPlan: boolean;
}

const toml = (v: string) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

export const command = (
  config: Config,
  workdir: string,
  prompt: string,
  env: Readonly<Record<string, string | undefined>>,
):
  | { readonly _tag: "Spawn"; readonly spawn: Spawn }
  | { readonly _tag: "Refused"; readonly why: string } => {
  if (config.apiKey === undefined) {
    return {
      _tag: "Refused",
      why: `no ${Provider.name(config.provider)} API key: add one in the dashboard settings`,
    };
  }
  return {
    _tag: "Spawn",
    spawn: {
      command: "codex",
      cwd: workdir,
      input: prompt,
      env: { ...inherited(env), [KEY_VAR]: config.apiKey, ...bypassProxy(env, config.baseUrl) },
      args: [
        "exec",
        "--json",
        "--ephemeral",
        "--ignore-user-config",
        // The job's container is the sandbox. Nothing asks for approval: nobody is there to answer.
        "--dangerously-bypass-approvals-and-sandbox",
        // As Claude's `--bare`: no AGENTS.md of its own. The prompt names the files to read.
        "-c",
        "project_doc_max_bytes=0",
        "--model",
        config.model,
        "-c",
        `model_reasoning_effort=${toml(config.effort)}`,
        "-c",
        'model_provider="mergeloop"',
        "-c",
        'model_providers.mergeloop.name="MergeLoop"',
        "-c",
        `model_providers.mergeloop.base_url=${toml(config.baseUrl)}`,
        "-c",
        `model_providers.mergeloop.env_key="${KEY_VAR}"`,
        "-c",
        'model_providers.mergeloop.wire_api="responses"',
        // `-` reads the prompt from stdin.
        "-",
      ],
    },
  };
};

type Json = Record<string, unknown>;
const field = (v: unknown, k: string): unknown =>
  v !== null && typeof v === "object" ? (v as Json)[k] : undefined;
const count = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined;

/**
 * The tokens a `turn.completed` event counts, or none if it lacks one we bill. `input_tokens`
 * counts the cache's reads and writes too, and `output_tokens` the reasoning. Codex sets no
 * cache TTL, so its writes are OpenAI's default 30-minute ones; an older Codex leaves out
 * `cache_write_input_tokens`, which then counts none.
 */
export const usage = (u: unknown): Option.Option<Price.Usage> => {
  const n = (k: string) => count(field(u, k));
  const written = u !== null && typeof u === "object" && "cache_write_input_tokens" in u;
  const write = written ? n("cache_write_input_tokens") : 0;
  const read = n("cached_input_tokens");
  const input = n("input_tokens");
  const output = n("output_tokens");
  if (write === undefined || read === undefined || input === undefined || output === undefined)
    return Option.none();
  if (input < read + write) return Option.none();
  return Option.some({
    input: input - read - write,
    cacheRead: read,
    cacheWrite: write,
    cacheWriteLong: 0,
    output,
  });
};

/**
 * What the pinned Codex prints when the provider refused the turn, each from a recording of it:
 * the key, the plan or the region (401, 402, 403); the quota; a rate limit, as a status it
 * retried until it gave up or inside the stream; a ChatGPT plan's usage limit; an outage (500,
 * which it reads as high demand, and 502, 503, 504, 529). Differs from the Rust on purpose, which
 * reads every failed turn as a failure: a refused turn before any work is "unavailable", as
 * Claude's is. Any item the agent started is work, completed or not: a command that was still
 * running when the turn failed may have changed the checkout. Anything else, a bad request above
 * all, stays a failure.
 */
export const REFUSED = [
  /^unexpected status 40[123] /,
  /^unexpected status (502|503|504|529) /,
  /^Quota exceeded\./,
  /^exceeded retry limit, last status: 429 /,
  /^rate limit exceeded: /,
  /^You\u2019ve hit your usage limit\./,
  /^We\u2019re currently experiencing high demand/,
] as const;

/** What a `codex exec --json` run has said so far. */
export const run = () => {
  let turns = 0;
  /** Tool actions taken (commands, edits, tool calls), checked against `maxTurns`. */
  let actions = 0;
  /** An item the agent started, or finished: work, which a refusal after it does not undo. */
  let worked = false;
  /** The agent's last message: its answer, once the run is over. */
  let lastMessage = "";
  let completed = false;
  let failed: string | undefined;
  /** From the turn's end, so none for a run that broke before it. */
  let used: Option.Option<Price.Usage> = Option.none();
  const outcome = (ended: Ended): Outcome => {
    if (ended._tag !== "Exited") return { _tag: ended._tag, why: ended.why };
    if (failed !== undefined) {
      const why = `codex: ${failed}`;
      const message = failed;
      return !worked && REFUSED.some((p) => p.test(message))
        ? { _tag: "Unavailable", why }
        : { _tag: "Failed", why };
    }
    if (!completed) {
      return {
        _tag: "Failed",
        why: `codex exited (${ended.status}) with no result: ${Str.trim(ended.stderr)}`,
      };
    }
    return Option.match(gaveUp(lastMessage), {
      onNone: (): Outcome => ({ _tag: "Resolved" }),
      onSome: (why): Outcome => ({ _tag: "GaveUp", why }),
    });
  };
  return {
    /** Takes one event; says why the run must stop, once it went over its turns. */
    on: (event: unknown, maxTurns: number): string | undefined => {
      const type = field(event, "type");
      const kind = field(field(event, "item"), "type");
      // Not the agent acting: its thinking, and Codex's own warnings and plan.
      const acting = kind !== "reasoning" && kind !== "error" && kind !== "todo_list";
      if (type === "item.started") {
        worked ||= acting;
      } else if (type === "item.completed") {
        if (kind === undefined || !acting) return undefined;
        worked = true;
        const item = field(event, "item");
        turns++;
        if (kind === "agent_message") {
          const text = field(item, "text");
          lastMessage = typeof text === "string" ? text : "";
        } else {
          actions++;
          if (actions > maxTurns) return `Codex went over ${maxTurns} turns`;
        }
      } else if (type === "turn.completed") {
        completed = true;
        // `codex exec` runs one turn.
        used = usage(field(event, "usage"));
      } else if (type === "turn.failed") {
        const message = field(field(event, "error"), "message");
        failed = typeof message === "string" ? message : "the turn failed";
      }
      return undefined;
    },
    /** `priced` is the model to price the run's tokens on; none when they bill nothing. */
    end: (ended: Ended, priced: string | undefined): Resolution => ({
      turns,
      // Codex reports tokens, not what they cost.
      costUsd:
        priced === undefined
          ? Option.none()
          : Option.flatMap(used, (u) => Price.costUsd(u, priced)),
      outcome: outcome(ended),
      text: keepable(lastMessage),
    }),
  };
};

/**
 * Runs Codex on `prompt` to its end: `run_within` of the Rust. A run that could not start, or
 * whose transcript could not be written, is an error that says why, as the Rust's is.
 */
export const resolve = async (
  config: Config,
  workdir: string,
  prompt: string,
  transcript: string,
  env: Readonly<Record<string, string | undefined>>,
  timeoutMs: number = config.timeoutMs,
): Promise<Resolution> => {
  const cmd = command(config, workdir, prompt, env);
  if (cmd._tag === "Refused") throw new Error(cmd.why);
  const r = run();
  const priced = config.onPlan ? undefined : config.model;
  return r.end(
    await stream(cmd.spawn, "codex", timeoutMs, transcript, (e) => r.on(e, config.maxTurns)),
    priced,
  );
};
