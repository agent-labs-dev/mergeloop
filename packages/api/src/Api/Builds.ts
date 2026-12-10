// The build lane of `crates/web/src/builds.rs`: its setting, and the calls a `mergeloop daemon`
// makes on the builds it claims.
import { CallerMiddleware } from "@mergeloop/auth";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { group, tool } from "../Agent.ts";
import { Body } from "../Errors.ts";
import { BoolParam, InstallationId, U64, U64Param, WorkspaceParams } from "../Wire.ts";
import { optional } from "./Views.ts";

export interface BuildSettingsView {
  readonly enabled: boolean;
}
export const BuildSettingsView: Schema.Codec<BuildSettingsView> = Schema.Struct({
  enabled: Schema.Boolean,
});

export type BuildStatusView = "ready" | "claimed" | "landing" | "waiting" | "stuck" | "merged";
export const BuildStatusView: Schema.Codec<BuildStatusView> = Schema.Literals([
  "ready",
  "claimed",
  "landing",
  "waiting",
  "stuck",
  "merged",
]);

export type BuildStageView = "building" | "reviewing";
export const BuildStageView: Schema.Codec<BuildStageView> = Schema.Literals([
  "building",
  "reviewing",
]);

export interface BuildView {
  readonly id: number;
  readonly repo: string;
  readonly issue: number;
  readonly title: string;
  readonly status: BuildStatusView;
  readonly holder: string | null;
  readonly claim: number;
  readonly stage: BuildStageView | null;
  readonly heard_secs: number | null;
  readonly pr: number | null;
  readonly reason: string | null;
}
export const BuildView: Schema.Codec<BuildView> = Schema.Struct({
  id: U64,
  repo: Schema.String,
  issue: U64,
  title: Schema.String,
  status: BuildStatusView,
  holder: Schema.NullOr(Schema.String),
  claim: U64,
  stage: Schema.NullOr(BuildStageView),
  heard_secs: Schema.NullOr(U64),
  pr: Schema.NullOr(U64),
  reason: Schema.NullOr(Schema.String),
});

export interface GitIdentity {
  readonly name: string;
  readonly email: string;
}
export const GitIdentity: Schema.Codec<GitIdentity> = Schema.Struct({
  name: Schema.String,
  email: Schema.String,
});

export interface ClaimedBuildView {
  readonly build: number;
  readonly claim: number;
  readonly repo: string;
  readonly clone_url: string;
  readonly issue: number;
  readonly title: string;
  readonly body: string;
  readonly default_branch: string;
  readonly branch: string;
  readonly verify: ReadonlyArray<string>;
  readonly author: GitIdentity;
  readonly co_author: GitIdentity;
  readonly pr: number | null;
}
export const ClaimedBuildView: Schema.Codec<ClaimedBuildView> = Schema.Struct({
  build: U64,
  claim: U64,
  repo: Schema.String,
  clone_url: Schema.String,
  issue: U64,
  title: Schema.String,
  body: Schema.String,
  default_branch: Schema.String,
  branch: Schema.String,
  verify: Schema.Array(Schema.String),
  author: GitIdentity,
  co_author: GitIdentity,
  pr: Schema.NullOr(U64),
});

export interface BuildTokenView {
  readonly token: string;
  readonly expires_at: string;
}
export const BuildTokenView: Schema.Codec<BuildTokenView> = Schema.Struct({
  token: Schema.String,
  expires_at: Schema.String,
});

/** `{id}/builds/{build}`. */
const BuildParams = { id: InstallationId, build: U64Param };

const CLAIM = { claim: U64, daemon: optional(Schema.String) };

/** `ClaimBuild`. */
export const ClaimBuild = Schema.Struct({ daemon: optional(Schema.String) });
/**
 * No body at all, which `Option<Json<ClaimBuild>>` reads as `None`: JSON's codec reads it as
 * `null`. Read, it is the empty `ClaimBuild`, as the Rust's `unwrap_or_default` makes of `None`.
 * So a caller of the typed client has no way to say "no body" but `{}`, which is sent as `{}`:
 * an absent payload written as JSON `null` would be refused, as the Rust refuses a `null` body.
 */
export const NoBody: Schema.Codec<typeof ClaimBuild.Type, null> = Schema.Null.pipe(
  Schema.decodeTo(
    ClaimBuild,
    SchemaTransformation.transform({ decode: () => ({}), encode: () => null }),
  ),
);

/** `HeartbeatBuild`. */
export const HeartbeatBuild = Schema.Struct({ ...CLAIM, stage: optional(BuildStageView) });
/** `ReleaseBuild`. */
export const ReleaseBuild = Schema.Struct({ ...CLAIM, stuck: optional(Schema.String) });
/** `MintBuildToken`. */
export const MintBuildToken = Schema.Struct({ ...CLAIM, scope: Schema.Literals(["push", "read"]) });
/** `OpenBuildPr`. */
export const OpenBuildPr = Schema.Struct({ ...CLAIM, title: Schema.String, body: Schema.String });
/** `ReportBuild`. */
export const ReportBuild = Schema.Struct({
  ...CLAIM,
  standing: Schema.Literals(["landing", "waiting", "merged"]),
});

export class BuildsGroup extends group(
  "builds",
  tool(
    HttpApiEndpoint.get("buildSettings", "/api/w/:id/settings/builds", {
      params: WorkspaceParams,
      success: BuildSettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_build_settings",
      effect: "reads",
      description:
        "Whether the workspace's build lane is on: its issues labeled with a repo's label are tasks that its developers' `mergeloop daemon` claims, builds on their machines, and opens PRs for. Off by default. Needs a MergeLoop sign-in.",
    },
  ),
  tool(
    HttpApiEndpoint.put("setBuildSettings", "/api/w/:id/settings/builds", {
      params: WorkspaceParams,
      payload: Schema.Struct({ enabled: Schema.Boolean }),
      success: BuildSettingsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "set_build_settings",
      effect: "writes",
      description:
        "Turns the workspace's build lane on or off. While it is off, every lane tool but `get_build_settings` and this one refuses. Turning it off forgets the tasks nobody holds, which are read again from the issues when it is turned back on; builds that a daemon holds, or that are stuck, keep their record. Needs a MergeLoop sign-in.",
      args: { enabled: "`true` on, `false` off." },
    },
  ),
  tool(
    HttpApiEndpoint.get("listBuilds", "/api/w/:id/builds", {
      params: WorkspaceParams,
      query: { mine: Schema.optionalKey(BoolParam), daemon: Schema.optionalKey(Schema.String) },
      success: Schema.Array(BuildView),
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "list_builds",
      effect: "reads",
      description:
        "The build lane's builds in the repos you can read, oldest first: each issue's repo, number and title, its `status` (`ready`, a task; held by a daemon: `claimed` while it builds, `landing` once its PR is open, `waiting` while that PR waits on a human; `stuck`, its holder gave up, for `reason`; `merged`), who holds it (`holder`) with its `claim`, its `stage` (`building` or `reviewing`), seconds since its holder was heard from (`heard_secs`), and its PR. It lists a build while its issue is a task, while it is held, or while it is stuck with a PR. Refused while the lane is off. Needs a MergeLoop sign-in.",
      args: {
        mine: "Only the builds your login holds: claimed, landing or waiting. Default false.",
        daemon:
          "With `mine`, only those that this daemon of yours holds, by the `daemon` it claimed with.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.post("claimBuild", "/api/w/:id/builds/claim", {
      params: WorkspaceParams,
      payload: [ClaimBuild, NoBody],
      success: Schema.NullOr(ClaimedBuildView),
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "claim_build",
      effect: "writes",
      description:
        "Claims one task of the workspace for you, or answers null when there is none: an issue labeled with its repo's label, in a repo whose queue runs and that GitHub says you may push to, that nobody holds. Issues assigned to you come first, then unassigned ones; one assigned to someone else is never yours, unless its holder went unheard for 30 minutes. A held build with a PR whose holder went unheard for 30 minutes or gave it back is claimed with its PR even after its issue stopped being a task. Assigns you on the issue. Returns the `build` and its `claim`, which its later calls pass, the repo, its clone URL, default branch and `verify` commands, the issue's number, title and body, the `branch` to push, the commits' `author` (the App's bot) and `co_author` (you), and the PR when the claim taken over had opened one. Heartbeat it with `heartbeat_build` at least every 30 minutes, or anyone may claim it again. Refused while the lane is off. Needs a MergeLoop sign-in.",
      args: {
        daemon:
          "A name for the daemon that claims, up to 64 letters, digits and dashes, which it keeps: it alone then holds the build, and passes the same `daemon` on every call on it. Another daemon of your login is another holder, which takes the build only once it is given back or goes 30 minutes unheard.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.post("heartbeatBuild", "/api/w/:id/builds/:build/heartbeat", {
      params: BuildParams,
      payload: HeartbeatBuild,
      success: BuildView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "heartbeat_build",
      effect: "writes",
      description:
        "Says you are still working on a build you claimed, and what on. Refused once you no longer hold it: given back or over, or claimed again after 30 minutes unheard. Then stop working on it. Refused too when its issue was closed or unlabeled before the build had a PR: then give it back with `release_build` and stop working on it. Needs a MergeLoop sign-in.",
      args: {
        claim: "The `claim` that `claim_build` gave.",
        daemon: "The `daemon` you claimed it with, if you gave one.",
        stage: "What you are doing now.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.get("getBuildTask", "/api/w/:id/builds/:build/task", {
      params: BuildParams,
      query: { claim: U64Param, daemon: Schema.optionalKey(Schema.String) },
      success: ClaimedBuildView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_build_task",
      effect: "reads",
      description:
        "The task of a build you hold, as `claim_build` gave it, for a daemon that restarted and goes on with the builds it holds. Refused once you no longer hold it. Needs a MergeLoop sign-in.",
      args: {
        claim: "The `claim` that `claim_build` gave.",
        daemon: "The `daemon` you claimed it with, if you gave one.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.post("releaseBuild", "/api/w/:id/builds/:build/release", {
      params: BuildParams,
      payload: ReleaseBuild,
      success: BuildView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "release_build",
      effect: "writes",
      description:
        "Gives back a build you claimed, so it is a task again if its issue still is one, and its issue no longer assigned to you by the claim (a claim on an issue that is no task, unheard for 30 minutes, ends this way at the repo's next read of its issues), or marks it stuck with a reason, which goes on the issue as a comment. A build with a PR given back stays as it is, for anyone to claim at once with its PR. Either way your claim ends. A stuck build is no task until a human puts the label on the issue again; it then comes back with its PR if it has one. Refused once you no longer hold it. Needs a MergeLoop sign-in.",
      args: {
        claim: "The `claim` that `claim_build` gave.",
        daemon: "The `daemon` you claimed it with, if you gave one.",
        stuck: "Why it cannot be built. Without it, the build is given back.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.post("mintBuildToken", "/api/w/:id/builds/:build/token", {
      params: BuildParams,
      payload: MintBuildToken,
      success: BuildTokenView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "mint_build_token",
      effect: "writes",
      description:
        "Gives you a GitHub token for the repo of a build you hold, as the App's bot, for that one repo only: `scope` `push` has `contents: write` and `pull_requests: write`, to push its branch and act on its PR; `read` has `contents: read` and `pull_requests: read`, for an agent that works the PR but must change nothing on GitHub. GitHub ends it after an hour (`expires_at`); ask again for a new one. Refused once you no longer hold the build, when it went 30 minutes unheard (heartbeat it first), or when GitHub says you may not push to the repo. A token given stays good for its hour even if you give the build back. Needs a MergeLoop sign-in.",
      args: {
        claim: "The `claim` that `claim_build` gave.",
        daemon: "The `daemon` you claimed it with, if you gave one.",
        scope: "What the token may do.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.post("openBuildPr", "/api/w/:id/builds/:build/pr", {
      params: BuildParams,
      payload: OpenBuildPr,
      success: BuildView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "open_build_pr",
      effect: "writes",
      description:
        "Has the App open the PR of a build you hold, once you pushed its `branch`: into the default branch, ready for review, labeled with the repo's label so it queues, assigned to you, its body starting with `Closes #<issue>` and then your `body`. The build is `landing` once GitHub opened the PR. It succeeds only once the PR is labeled and assigned too: when GitHub refuses either, it says which, and calling it again tries again with the same PR. Refused when the build went 30 minutes unheard (heartbeat it first), when GitHub says you may not push to the repo, when another PR from the branch is not the App's into the default branch, when the build's PR was closed without merging (release it as stuck), when it merged (report it `merged`), and once you no longer hold the build: a PR it opened then is closed, saying why. Needs a MergeLoop sign-in.",
      args: {
        claim: "The `claim` that `claim_build` gave.",
        daemon: "The `daemon` you claimed it with, if you gave one.",
        title: "The PR's title.",
        body: "What the PR does.",
      },
    },
  ),
  tool(
    HttpApiEndpoint.post("reportBuild", "/api/w/:id/builds/:build/report", {
      params: BuildParams,
      payload: ReportBuild,
      success: BuildView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "report_build",
      effect: "writes",
      description:
        "Says how the PR of a build you hold stands: `landing` while you act on what the queue needs of its author, `waiting` while it waits on a human, `merged` once GitHub says it merged, which ends the build. `landing` and `waiting` are refused while the PR is not open: refusal `merged` when it merged, so report that; `closed` when it was closed without merging, so release the build as stuck. Keep heartbeating a landing or waiting build, or anyone may claim it again with its PR. Refused before the build has a PR, and once you no longer hold it. Needs a MergeLoop sign-in.",
      args: {
        claim: "The `claim` that `claim_build` gave.",
        daemon: "The `daemon` you claimed it with, if you gave one.",
        standing: "How the PR stands.",
      },
    },
  ),
) {}
