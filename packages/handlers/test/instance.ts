// The instance's repo defaults the tests run with: its own module, as `routes.ts` and `support.ts`
// both need it and import each other.
import { RepoConfig } from "@mergeloop/core";
import * as Option from "effect/Option";

/** The repo defaults of the Rust tests' `web_config`. */
export const INSTANCE: RepoConfig.RepoSettings = {
  label: RepoConfig.DEFAULT_LABEL,
  batch_size: 8,
  agent: {
    provider: "anthropic",
    model: "m",
    effort: "medium",
    overrides: RepoConfig.NO_MODEL_OVERRIDES,
  },
  verify: [],
  fix_ci: RepoConfig.FIX_CI_DEFAULT,
  branches: [],
  up_to_date_paths: [],
  review: {
    enabled: Option.none(),
    bars: {},
    require_resolved: Option.none(),
    depth: Option.none(),
  },
};
