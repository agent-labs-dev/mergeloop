// The recorded runs: each pinned CLI in each mode we support, at each access level, over scripts
// whose answers make a later request echo every shape back (`fake.ts`).
//
// The modes, as the CLI sees them: it is only ever given the proxy's URL and a job's token, so an
// OpenAI key and a ChatGPT plan send the same requests (the proxy alone tells them apart), and
// OpenRouter differs only in its model names: `anthropic/*` through Claude Code, any other
// through Codex.
import type { Access } from "../../job/src/agent/claude.ts";
import type { MessagesReply, ResponsesReply } from "./fake.ts";

export type Mode = "anthropic" | "openai" | "openrouter";

export interface Run {
  readonly cli: "claude" | "codex";
  readonly mode: Mode;
  readonly provider: "anthropic" | "openai" | "openrouter";
  readonly model: string;
  readonly effort: string;
  readonly access: Access;
  readonly prompt: string;
  readonly script: {
    readonly messages?: ReadonlyArray<MessagesReply>;
    readonly responses?: ReadonlyArray<ResponsesReply>;
  };
}

const PROMPT = "Resolve the conflict in a.ts.";

/**
 * Where each run works: a fixed real directory, made afresh for each run, so a scripted tool call
 * names a file that exists. Recordings show it as `/work`.
 */
export const WORK = "/private/tmp/proxy-rec-work";

const claude = (
  mode: "anthropic" | "openrouter",
  model: string,
  access: Access,
  messages: ReadonlyArray<MessagesReply>,
  effort = "low",
): Run => ({
  cli: "claude",
  mode,
  provider: mode,
  model,
  effort,
  access,
  prompt: PROMPT,
  script: { messages },
});

const codex = (
  mode: "openai" | "openrouter",
  model: string,
  responses: ReadonlyArray<ResponsesReply>,
  effort = "low",
): Run => ({
  cli: "codex",
  mode,
  provider: mode,
  model,
  effort,
  access: "Edit",
  prompt: PROMPT,
  script: { responses },
});

const ANSWER = { text: "Resolved the conflict in a.ts." } as const;

/** Claude: a tool call then an answer, each after signed thinking, which the next turn echoes. */
const SIGNED: ReadonlyArray<MessagesReply> = [
  { tool: "Bash", input: { command: "echo checked" }, thinking: "signed" },
  { text: "Checked: done.", thinking: "signed" },
];
/** Claude: redacted thinking before a read, then an answer the API says it cleared tool uses in. */
const REDACTED: ReadonlyArray<MessagesReply> = [
  { tool: "Read", input: { file_path: `${WORK}/a.ts` }, thinking: "redacted" },
  { text: "Read it.", edits: true },
];
/** Claude: a read of an image, whose result the next turn sends back as an image block. */
const IMAGE: ReadonlyArray<MessagesReply> = [
  { tool: "Read", input: { file_path: `${WORK}/pixel.png` } },
  { text: "A single pixel." },
];
/** Claude: retried after a rate limit, an overload, and an error inside a stream. */
const RETRIED: ReadonlyArray<MessagesReply> = [
  { status: 429, error: "rate_limit_error", message: "Rate limited." },
  { status: 529, error: "overloaded_error", message: "Overloaded" },
  { streamError: "overloaded_error" },
  ANSWER,
];
/** Claude, reading only: a git command it is allowed. */
const LOOKED: ReadonlyArray<MessagesReply> = [
  { tool: "Bash", input: { command: "git status" } },
  { text: "Nothing to change." },
];

/** Codex: reasoning and an `exec` call, then reasoning and an answer: the next turn echoes both. */
const REASONED: ReadonlyArray<ResponsesReply> = [
  { exec: 'await tools.exec_command({ cmd: "echo checked" });', reasoning: true },
  { text: "Checked: done.", reasoning: true },
];
/** Codex: retried after a rate limit, a server error, and a failed stream. */
const RETRIED_CODEX: ReadonlyArray<ResponsesReply> = [
  { status: 429, message: "Rate limit reached.", code: "rate_limit_exceeded" },
  { status: 500, message: "The server had an error." },
  { failed: "server_error", message: "An error occurred." },
  ANSWER,
];

/** Codex, in its full request mode (a model its table does not know): a look at an image. */
const VIEWED: ReadonlyArray<ResponsesReply> = [
  { call: "view_image", args: { path: `${WORK}/pixel.png` } },
  { text: "A single pixel." },
];

/** Claude: an edit, an edit that fails (its text is not in the file), then an answer. */
const EDITED: ReadonlyArray<MessagesReply> = [
  { tool: "Read", input: { file_path: `${WORK}/a.ts` } },
  {
    tool: "Edit",
    input: {
      file_path: `${WORK}/a.ts`,
      old_string: "export const a = 1;",
      new_string: "export const a = 2;",
    },
    thinking: "signed",
  },
  {
    tool: "Edit",
    input: { file_path: `${WORK}/a.ts`, old_string: "not in the file", new_string: "x" },
  },
  { tool: "Bash", input: { command: "exit 3" } },
  ANSWER,
];
/** Claude: reads of each image kind it sends back as an image block. */
const IMAGES: ReadonlyArray<MessagesReply> = [
  { tool: "Read", input: { file_path: `${WORK}/pixel.jpg` } },
  { tool: "Read", input: { file_path: `${WORK}/pixel.gif` } },
  { tool: "Read", input: { file_path: `${WORK}/pixel.webp` } },
  { text: "Three pixels." },
];
/** Claude, reading only: an edit it is not allowed, then a look. */
const DENIED: ReadonlyArray<MessagesReply> = [
  {
    tool: "Edit",
    input: { file_path: `${WORK}/a.ts`, old_string: "export const a = 1;", new_string: "x" },
  },
  { tool: "Bash", input: { command: "git status" } },
  { text: "Nothing to change." },
];
/** Codex, in its lighter mode: a message before each `exec`, a failing command, then an answer. */
const SAID: ReadonlyArray<ResponsesReply> = [
  {
    say: "Looking at the file.",
    exec: 'await tools.exec_command({ cmd: "cat a.ts" });',
    reasoning: true,
  },
  { say: "Trying the build.", exec: 'await tools.exec_command({ cmd: "exit 3" });' },
  { text: "Resolved." },
];
/** Codex, in its full request mode: its shell as a function, with a message before, a failure. */
const SHELL: ReadonlyArray<ResponsesReply> = [
  { say: "Looking at the file.", call: "exec_command", args: { cmd: "cat a.ts" } },
  { call: "exec_command", args: { cmd: "exit 3" } },
  { call: "exec_command", args: { cmd: "git status", yield_time_ms: 500 } },
  { text: "Resolved." },
];

const CLAUDES = ["claude-opus-5-5", "claude-fable-5-1", "claude-sonnet-5-5", "claude-haiku-5-5"];
const GPTS = ["gpt-6.1-sol", "gpt-6-astra", "gpt-6.1-terra", "gpt-6-luna"];
const EFFORTS = ["medium", "high", "xhigh", "max"];

export const RUNS: Record<string, Run> = {
  ...Object.fromEntries(
    CLAUDES.map((m) => [
      `claude-anthropic-edit-answer-${m}`,
      claude("anthropic", m, "Edit", [ANSWER]),
    ]),
  ),
  ...Object.fromEntries(
    EFFORTS.map((e) => [
      `claude-anthropic-edit-answer-effort-${e}`,
      claude("anthropic", "claude-opus-5-5", "Edit", [ANSWER], e),
    ]),
  ),
  "claude-anthropic-edit-signed": claude("anthropic", "claude-opus-5-5", "Edit", SIGNED),
  "claude-anthropic-edit-redacted": claude("anthropic", "claude-opus-5-5", "Edit", REDACTED),
  "claude-anthropic-edit-image": claude("anthropic", "claude-opus-5-5", "Edit", IMAGE),
  "claude-anthropic-edit-retried": claude("anthropic", "claude-opus-5-5", "Edit", RETRIED),
  "claude-anthropic-read-answer": claude("anthropic", "claude-opus-5-5", "Read", [ANSWER]),
  "claude-anthropic-read-looked": claude("anthropic", "claude-opus-5-5", "Read", LOOKED),
  "claude-anthropic-read-signed": claude("anthropic", "claude-opus-5-5", "Read", SIGNED.slice(1)),
  "claude-haiku-edit-signed": claude("anthropic", "claude-haiku-5-5", "Edit", SIGNED),
  "claude-anthropic-edit-edited": claude("anthropic", "claude-opus-5-5", "Edit", EDITED),
  "claude-anthropic-edit-images": claude("anthropic", "claude-opus-5-5", "Edit", IMAGES),
  "claude-anthropic-read-denied": claude("anthropic", "claude-opus-5-5", "Read", DENIED),
  "claude-anthropic-read-images": claude("anthropic", "claude-opus-5-5", "Read", IMAGES),
  "claude-openrouter-edit-edited": claude(
    "openrouter",
    "anthropic/claude-opus-5-5",
    "Edit",
    EDITED,
  ),
  "claude-openrouter-edit-answer": claude("openrouter", "anthropic/claude-opus-5-5", "Edit", [
    ANSWER,
  ]),
  "claude-openrouter-edit-signed": claude(
    "openrouter",
    "anthropic/claude-opus-5-5",
    "Edit",
    SIGNED,
  ),
  "claude-openrouter-read-looked": claude(
    "openrouter",
    "anthropic/claude-opus-5-5",
    "Read",
    LOOKED,
  ),
  ...Object.fromEntries(
    GPTS.map((m) => [`codex-openai-answer-${m}`, codex("openai", m, [ANSWER])]),
  ),
  ...Object.fromEntries(
    EFFORTS.map((e) => [
      `codex-openai-answer-effort-${e}`,
      codex("openai", "gpt-6.1-sol", [ANSWER], e),
    ]),
  ),
  "codex-openai-reasoned": codex("openai", "gpt-6.1-sol", REASONED),
  "codex-openai-retried": codex("openai", "gpt-6.1-sol", RETRIED_CODEX),
  "codex-openai-said": codex("openai", "gpt-6.1-sol", SAID),
  "codex-openrouter-openai-shell": codex("openrouter", "openai/gpt-6.1-sol", SHELL),
  "codex-openrouter-other-shell": codex("openrouter", "deepseek/deepseek-v4", SHELL),
  "codex-openrouter-openai-answer": codex("openrouter", "openai/gpt-6.1-sol", [ANSWER]),
  "codex-openrouter-openai-reasoned": codex("openrouter", "openai/gpt-6.1-sol", REASONED),
  "codex-openrouter-other-answer": codex("openrouter", "deepseek/deepseek-v4", [ANSWER]),
  "codex-openrouter-other-reasoned": codex("openrouter", "deepseek/deepseek-v4", REASONED),
  "codex-openrouter-other-viewed": codex("openrouter", "deepseek/deepseek-v4", VIEWED),
};
