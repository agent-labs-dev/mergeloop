// What the deployment's repos follow where neither their config file nor their workspace's
// defaults say: `repo_defaults` of `Config::from_env` in `crates/mergepatrol/src/config.rs`, under
// the new names.
import { Provider, RepoConfig, ReviewSettings, Str } from "@mergeloop/core";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

const NO_REVIEW: ReviewSettings.ReviewOverrides = ReviewSettings.NO_OVERRIDES;

/** The Rust's defaults: the `mergeloop` label, 8 at once, Claude Opus 5.5 at medium effort. */
export const RUST_DEFAULTS: RepoConfig.RepoSettings = {
  label: RepoConfig.DEFAULT_LABEL,
  batch_size: 8,
  agent: {
    provider: Provider.DEFAULT,
    model: "claude-opus-5-5",
    effort: "medium",
    overrides: RepoConfig.NO_MODEL_OVERRIDES,
  },
  verify: [],
  fix_ci: RepoConfig.FIX_CI_DEFAULT,
  branches: [],
  up_to_date_paths: [],
  review: NO_REVIEW,
};

const configError = (message: string) =>
  new Config.ConfigError(new ConfigProvider.SourceError({ message }));

export class InstanceDefaults extends Context.Service<InstanceDefaults, RepoConfig.RepoSettings>()(
  "@mergeloop/handlers/InstanceDefaults",
) {
  /**
   * `MERGELOOP_LABEL`, `_BATCH_SIZE`, `_PROVIDER`, `_MODEL` and `_EFFORT` over `RUST_DEFAULTS`, as
   * the Rust reads its `MERGEPATROL_` ones: a provider other than Anthropic needs its model, and
   * settings that cannot run a queue stop the Worker.
   */
  static readonly layerConfig: Layer.Layer<InstanceDefaults, Config.ConfigError> = Layer.effect(
    InstanceDefaults,
    Effect.gen(function* () {
      const opt = (name: string) => Config.option(Config.String(`MERGELOOP_${name}`));
      const providerText = yield* opt("PROVIDER");
      const provider = Option.isNone(providerText)
        ? Provider.DEFAULT
        : yield* Option.match(Provider.parse(providerText.value), {
            onNone: () =>
              Effect.fail(
                configError(
                  `MERGELOOP_PROVIDER: ${Str.debugStr(providerText.value)} is not anthropic or openai`,
                ),
              ),
            onSome: Effect.succeed,
          });
      const modelText = yield* opt("MODEL");
      const model = Option.isSome(modelText)
        ? modelText.value
        : provider === "anthropic"
          ? RUST_DEFAULTS.agent.model
          : yield* Effect.fail(
              configError(`MERGELOOP_MODEL: set the ${Provider.name(provider)} model to use`),
            );
      const batchText = Option.getOrElse(yield* opt("BATCH_SIZE"), () => "8");
      const batch = /^\+?[0-9]+$/.test(batchText) ? Number(batchText) : Number.NaN;
      if (!Number.isSafeInteger(batch)) {
        return yield* Effect.fail(
          configError(`MERGELOOP_BATCH_SIZE: ${Str.debugStr(batchText)} is no number`),
        );
      }
      const settings: RepoConfig.RepoSettings = {
        ...RUST_DEFAULTS,
        label: Option.getOrElse(yield* opt("LABEL"), () => RUST_DEFAULTS.label),
        batch_size: batch,
        agent: {
          ...RUST_DEFAULTS.agent,
          provider,
          model,
          effort: Option.getOrElse(yield* opt("EFFORT"), () => RUST_DEFAULTS.agent.effort),
        },
      };
      const why = RepoConfig.check(settings);
      if (Option.isSome(why)) {
        return yield* Effect.fail(
          configError(`MERGELOOP_LABEL, _BATCH_SIZE, _PROVIDER, _MODEL or _EFFORT: ${why.value}`),
        );
      }
      return settings;
    }),
  );

  static readonly layer = (settings: RepoConfig.RepoSettings): Layer.Layer<InstanceDefaults> =>
    Layer.succeed(InstanceDefaults, settings);
}
