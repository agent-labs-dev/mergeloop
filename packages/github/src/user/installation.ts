// The App's installation on a repo: `App::installation_for` in `crates/github/src/app.rs`.
import type { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { App } from "../auth/Tokens.ts";
import { type GitHubError, GitHubFailed } from "../errors.ts";
import * as J from "../wire/json.ts";
import { repoPath } from "./asUser.ts";

/**
 * The id of the App's installation on `repo`, as the App reads it. `None` when it is not
 * installed there, or the name is none GitHub could have.
 */
export const installationFor = (
  repo: RepoName,
): Effect.Effect<Option.Option<number>, GitHubError, App> =>
  Effect.gen(function* () {
    const path = repoPath(repo);
    if (path === undefined) return Option.none();
    const app = yield* App;
    const body = yield* app.get(`${path}/installation`).pipe(
      Effect.map(Option.some),
      Effect.catchTag("GitHubNotFound", () => Effect.succeed(Option.none<J.Json>())),
    );
    if (Option.isNone(body)) return Option.none();
    const id = J.u64(J.at(body.value, "id"));
    if (id === undefined) {
      return yield* new GitHubFailed({ reason: `GET ${path}/installation: no id` });
    }
    return Option.some(id);
  });
