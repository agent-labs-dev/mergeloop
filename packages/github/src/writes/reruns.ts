// Running a workflow run's failed jobs again: `rerun_failed_jobs` and `why_actions_refused` in
// `crates/github/src/checks.rs`.
import type { RepoName } from "@mergeloop/core";
import * as Effect from "effect/Effect";
import type { App } from "../auth/Tokens.ts";
import type { RerunOutcome } from "../checks.ts";
import { catchFailure, type GitHubError, GitHubFailed, scrubUrls } from "../errors.ts";
import type { Api } from "../http/Api.ts";
import { at, type Json, show } from "../wire/json.ts";
import { ok } from "./failure.ts";

const REFUSED = "GitHub refused to run the failed jobs again";

/** A refusal, its reason scrubbed as a failure's is: it quotes GitHub's answer. */
const refused = (why: string, kind: "refused" | "inDoubt" = "refused"): RerunOutcome => ({
  kind,
  reason: scrubUrls(`${REFUSED}: ${why}`),
});

/**
 * The statuses that refuse a rerun, for this run. GitHub documents only the 201, so each is read
 * by what it can mean. A 404 only that the run is gone, and a 403 without `actions: write` only
 * that the App may not: refusals. A 403 with the permission granted, a 409 and a 422 are also
 * what GitHub answers a run already running again, or one it cannot run again yet: in doubt.
 * Any other status is a failure, as a 401 after its resend, or a 408.
 */
export const REFUSING_STATUSES: ReadonlyArray<number> = [403, 404, 409, 422];

/** What a failure to read a permission says, as the Rust's `{e:#}`. */
const said = (e: GitHubError): string =>
  e._tag === "GitHubFailed"
    ? e.reason
    : e._tag === "GitHubNotFound"
      ? `${e.what}: not found`
      : e._tag;

/**
 * Why GitHub refused an Actions write, from what the App requests and what this installation
 * accepted, both read as the App: only a request the installation has yet to accept is the
 * account owner's to accept. Without `actions: write` no rerun can pass, whatever else GitHub
 * said, and the answer is a refusal; with it, or when the permissions cannot be read, GitHub's
 * own answer says why, and it is in doubt. A rate limit on those reads fails the call, for the
 * caller to try again: the Rust folds it into the reason.
 */
const whyActionsRefused = (
  app: App["Service"],
  installationId: number,
  refusal: Json,
): Effect.Effect<RerunOutcome, GitHubError> =>
  Effect.map(whyActions(app, installationId, refusal), ([why, sure]) =>
    refused(why, sure ? "refused" : "inDoubt"),
  );

const whyActions = (
  app: App["Service"],
  installationId: number,
  refusal: Json,
): Effect.Effect<readonly [string, boolean], GitHubError> =>
  Effect.gen(function* () {
    const writes = (path: string) =>
      Effect.map(app.get(path), (v) => at(v, "permissions", "actions") === "write").pipe(
        catchFailure((e) => Effect.succeed(said(e))),
      );
    const requested = yield* writes("/app");
    if (typeof requested === "string") {
      return [
        `${show(refusal)} (reading the App's permissions failed: ${requested})`,
        false,
      ] as const;
    }
    if (!requested) {
      return [
        "the GitHub App does not request the `actions: write` permission; the App's owner adds it to the App's permissions on GitHub",
        true,
      ] as const;
    }
    const accepted = yield* writes(`/app/installations/${installationId}`);
    if (typeof accepted === "string") {
      return [
        `${show(refusal)} (reading the installation's permissions failed: ${accepted})`,
        false,
      ] as const;
    }
    return accepted
      ? ([show(refusal), false] as const)
      : ([
          "the GitHub App's request for the `actions: write` permission is pending; the account's owner accepts it on GitHub",
          true,
        ] as const);
  });

/**
 * Runs the failed jobs of workflow run `runId` again. 2xx is `started`; 403 is `refused` without
 * the permission, saying why, and `inDoubt` with it; 404 `refused`, and 409 and 422 `inDoubt`,
 * with GitHub's answer; any other status a failure. Sent once: a repeat of one that went through
 * finds the run going, and GitHub answers it as it answers a run it will not run again.
 */
export const rerunFailedJobs = (
  api: Api["Service"],
  app: App["Service"],
  repo: RepoName,
  runId: number,
): Effect.Effect<RerunOutcome, GitHubError> =>
  Effect.gen(function* () {
    const path = `/repos/${repo.toString()}/actions/runs/${runId}/rerun-failed-jobs`;
    const res = yield* api.request("POST", path, undefined, { retries: false });
    if (ok(res)) return { kind: "started" } as const;
    if (res.status === 403) return yield* whyActionsRefused(app, api.installationId, res.body);
    if (res.status === 404) return refused(`404 ${show(res.body)}`);
    if (REFUSING_STATUSES.includes(res.status)) {
      return refused(`${res.status} ${show(res.body)}`, "inDoubt");
    }
    const once = res.status >= 500 ? ", sent once: GitHub may have done it" : "";
    return yield* new GitHubFailed({
      reason: `POST ${path}: ${res.status} ${show(res.body)}${once}`,
    });
  });
