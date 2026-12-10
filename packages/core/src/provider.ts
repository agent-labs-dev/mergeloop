// Who runs the agent's model. Ported from `Provider` and `Model` in `crates/core/src/lib.rs`.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * Who runs the agent's model, with the workspace's own key. Serialized as serde's
 * `rename_all = "lowercase"` does, which is also how the config file writes it.
 * `openrouter` is any model OpenRouter serves, through its Anthropic or its OpenAI API.
 */
export const Provider = Schema.Literals(["anthropic", "openai", "openrouter"]);
export type Provider = typeof Provider.Type;

/** Rust's `Default`. */
export const DEFAULT: Provider = "anthropic";

/** The providers a repo can choose. */
export const SUPPORTED: readonly [Provider, Provider] = ["anthropic", "openai"];

export const parse = (s: string): Option.Option<Provider> =>
  Option.fromNullishOr(Provider.literals.find((p) => asStr(p) === s));

/** As in the config file. */
export const asStr = (provider: Provider): string => provider;

/** As people write it. */
export const name = (provider: Provider): string => {
  switch (provider) {
    case "anthropic":
      return "Anthropic";
    case "openai":
      return "OpenAI";
    case "openrouter":
      return "OpenRouter";
  }
};

/** What the agent runs the provider's models with, which a workspace adds in its settings. */
export const credential = (provider: Provider): string => {
  switch (provider) {
    case "anthropic":
      return "Anthropic API key";
    case "openai":
      return "OpenAI API key or ChatGPT login";
    case "openrouter":
      return "OpenRouter API key";
  }
};

/** A model to pick: its id, as the provider's API takes it, and its name, as people write it. */
export interface Model {
  readonly id: string;
  readonly name: string;
}

const ANTHROPIC: ReadonlyArray<Model> = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
  { id: "claude-fable-5-1", name: "Claude Fable 5.1" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
];

const OPENAI: ReadonlyArray<Model> = [
  { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
  { id: "gpt-6-astra", name: "GPT-6 Astra" },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
  { id: "gpt-6-luna", name: "GPT-6 Luna" },
];

/** The models the settings offer, the one to start from first. The file may name any other. */
export const models = (provider: Provider): ReadonlyArray<Model> => {
  switch (provider) {
    case "anthropic":
      return ANTHROPIC;
    case "openai":
      return OPENAI;
    // It serves too many to list: its file names one.
    case "openrouter":
      return [];
  }
};
