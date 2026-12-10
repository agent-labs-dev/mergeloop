// The config file's paths, as `ConfigPath::ALL` orders them: the current one, then the legacy
// `.mergepatrol/mergepatrol.yml`, which repos already hold and so stays.
import { RepoConfig } from "@mergeloop/core";

export const CONFIG_PATHS: ReadonlyArray<string> = RepoConfig.CONFIG_PATH_ALL.map(
  RepoConfig.configPathPath,
);
