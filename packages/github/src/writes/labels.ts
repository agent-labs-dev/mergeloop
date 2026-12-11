// Labels: `create_label`, `add_label` and `remove_label` in `crates/github/src/repo.rs`.
import type { PrNumber, RepoConfig, RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { GitHubError } from "../errors.ts";
import { type Api, statusError } from "../http/Api.ts";
import { part } from "../http/paths.ts";
import { at } from "../wire/json.ts";
import { ok } from "./failure.ts";

type Api_ = Api["Service"];

/**
 * Creates the label, unless the repo has it (422, `already_exists`). Retried: a repeat of one
 * that went through is that 422.
 */
export const createLabel = (
  api: Api_,
  repo: RepoName,
  label: RepoConfig.LabelSpec,
): Effect.Effect<void, GitHubError> =>
  Effect.flatMap(
    api.request(
      "POST",
      `/repos/${repo.toString()}/labels`,
      { name: label.name, color: label.color, description: label.description },
      { retries: true },
    ),
    (res) =>
      ok(res) || (res.status === 422 && at(res.body, "errors", 0, "code") === "already_exists")
        ? Effect.void
        : Effect.fail(statusError(`create label ${label.name}`, res)),
  );

/**
 * Adds the label to the PR; one it has already stays, and succeeds. Retried: GitHub adds to the
 * PR's set of labels, so a repeat changes nothing at once. A caller repeating it later, after a
 * lost reply, puts back a label a person took off in between: it reads the labels first.
 */
export const addLabel = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  label: string,
): Effect.Effect<void, GitHubError> =>
  Effect.asVoid(
    api.rest(
      "POST",
      `/repos/${repo.toString()}/issues/${number}/labels`,
      { labels: [label] },
      { retries: true },
    ),
  );

/**
 * Removes the label from the PR: one it does not have (404) succeeds. Retried: removing it twice
 * is that 404. A caller repeating it later, after a lost reply, takes off a label a person put
 * back in between: it reads the labels first. Differs on purpose: the name is encoded in the path, so a label with a space, `#`,
 * `?` or `/` names that label; the Rust put it in raw.
 */
export const removeLabel = (
  api: Api_,
  repo: RepoName,
  number: PrNumber,
  label: string,
): Effect.Effect<void, GitHubError> =>
  Effect.flatMap(
    Effect.flatMap(part(label, "a label"), (l) =>
      api.request("DELETE", `/repos/${repo.toString()}/issues/${number}/labels/${l}`),
    ),
    (res) =>
      ok(res) || res.status === 404
        ? Effect.void
        : Effect.fail(statusError(`remove label ${label} from #${number}`, res)),
  );
