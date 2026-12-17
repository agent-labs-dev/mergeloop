// The agent a job's resolver spec names: `job.rs`'s `resolver`. Claude Code for the Messages API,
// Codex for the Responses API, as the Rust's `Api::of` picks: Anthropic, and OpenRouter's
// `anthropic/` models, speak Messages; the rest Responses. Each is given the spec's model, effort,
// turns and time, and the job's token for the proxy.
import type { ResolverSpec } from "@mergeloop/protocol";
import * as Option from "effect/Option";
import * as Claude from "./claude.ts";
import * as Codex from "./codex.ts";

export interface Agent {
  /** As a commit's trailer names it: `claude (<model>)` or `codex (<model>)`. */
  readonly name: string;
  /** Resolves in `workdir` as `prompt` asks, with leave to edit, writing its run to `transcript`. */
  readonly resolve: (
    workdir: string,
    prompt: string,
    transcript: string,
  ) => Promise<Claude.Resolution>;
  /**
   * Checks a claim in `workdir` as `prompt` asks, reading only, within `withinMs` or its own
   * timeout, whichever ends first: `verify` of the Rust's resolvers (`req.within.min(self.timeout)`).
   */
  readonly verify: (
    workdir: string,
    prompt: string,
    transcript: string,
    withinMs: number,
  ) => Promise<Claude.Resolution>;
  /**
   * Answers a question about a finding in `workdir` as `prompt` asks, within its own timeout:
   * `question` of the Rust's resolvers. Claude Code only reads; Codex runs as it does for any task.
   */
  readonly question: (
    workdir: string,
    prompt: string,
    transcript: string,
  ) => Promise<Claude.Resolution>;
}

/** Whether the spec's model is called through the Messages API. */
export const speaksMessages = (r: ResolverSpec): boolean =>
  r.provider === "anthropic" || (r.provider === "openrouter" && r.model.startsWith("anthropic/"));

export const agentOf = (
  r: ResolverSpec,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Agent => {
  const token = Option.getOrUndefined(Option.map(r.api, (a) => a.token));
  const baseUrl = Option.getOrUndefined(Option.map(r.api, (a) => a.base_url));
  const timeoutMs = r.timeout_secs * 1_000;
  if (speaksMessages(r)) {
    const config: Claude.Config = {
      apiKey: token,
      baseUrl,
      model: r.model,
      effort: r.effort,
      timeoutMs,
      maxTurns: r.max_turns,
    };
    return {
      name: `claude (${r.model})`,
      resolve: (workdir, prompt, transcript) =>
        Claude.resolve(config, workdir, prompt, "Edit", transcript, env),
      verify: (workdir, prompt, transcript, withinMs) =>
        Claude.resolve(
          config,
          workdir,
          prompt,
          "Read",
          transcript,
          env,
          Math.min(withinMs, timeoutMs),
        ),
      question: (workdir, prompt, transcript) =>
        Claude.resolve(config, workdir, prompt, "Read", transcript, env),
    };
  }
  const config: Codex.Config = {
    provider: r.provider,
    apiKey: token,
    baseUrl: baseUrl ?? "",
    model: r.model,
    effort: r.effort,
    timeoutMs,
    maxTurns: r.max_turns,
    onPlan: Option.match(r.api, { onNone: () => false, onSome: (a) => a.on_plan }),
  };
  return {
    name: `codex (${r.model})`,
    resolve: (workdir, prompt, transcript) =>
      Codex.resolve(config, workdir, prompt, transcript, env),
    verify: (workdir, prompt, transcript, withinMs) =>
      Codex.resolve(config, workdir, prompt, transcript, env, Math.min(withinMs, timeoutMs)),
    question: (workdir, prompt, transcript) =>
      Codex.resolve(config, workdir, prompt, transcript, env),
  };
};
