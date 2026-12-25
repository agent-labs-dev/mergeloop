// What a PR needs next from the agent that queued it: `crates/web/src/need.rs`.
import { CallerMiddleware } from "@mergeloop/auth";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";
import { group, tool } from "../Agent.ts";
import { Body } from "../Errors.ts";
import { PullStateView as PullState, type PullStateView } from "../v1.ts";
import { BoolParam, U8, U32, U64Param, WorkspacePullParams } from "../Wire.ts";

export type NeedKind =
  | "queue"
  | "wait"
  | "threads"
  | "changes"
  | "draft"
  | "review_failed"
  | "human"
  | "ejected"
  | "removed"
  | "merged"
  | "off";
export const NeedKind: Schema.Codec<NeedKind> = Schema.Literals([
  "queue",
  "wait",
  "threads",
  "changes",
  "draft",
  "review_failed",
  "human",
  "ejected",
  "removed",
  "merged",
  "off",
]);

export interface NeedView {
  readonly needs: NeedKind;
  readonly id: string;
  readonly repo: string;
  readonly number: number;
  readonly layer: number | null;
  readonly brief: string;
  readonly then: string;
  readonly exit_code: number;
  readonly status: PullStateView;
}
export const NeedView: Schema.Codec<NeedView> = Schema.Struct({
  needs: NeedKind,
  id: Schema.String,
  repo: Schema.String,
  number: U32,
  layer: Schema.NullOr(U32),
  brief: Schema.String,
  // biome-ignore lint/suspicious/noThenProperty: the Rust's field, which agents read.
  then: Schema.String,
  exit_code: U8,
  status: PullState,
});

export class NeedGroup extends group(
  "need",
  tool(
    HttpApiEndpoint.get("nextNeed", "/api/w/:id/repos/:owner/:name/pulls/:number/next", {
      params: WorkspacePullParams,
      query: {
        after: Schema.optionalKey(Schema.String),
        wait: Schema.optionalKey(U64Param),
        for_daemon: Schema.optionalKey(BoolParam),
      },
      success: NeedView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "next_need",
      effect: "reads",
      description:
        "What a PR needs next from the agent that queued it, one need at a time: `needs` is `queue`, `wait`, `threads` (work its unresolved review threads), `changes` (a required reviewer asked for changes), `draft`, `review_failed` (the agent's review failed: retry it as the PR's author with `retry_agent_review` unless it refused the PR or ran out of its time or turns, or a human reviews the PR; or MergeLoop gave up posting its review: its author posts it again with `retry_agent_review`, or pushes), `human` (it waits on one), `ejected`, `removed`, `merged` or `off` (its repo's queue does not run). `brief` says what to do, and `then` the command to run once done. Pass the need's `id` back as `after`, with a `wait`, and the call waits until there is a newer need, or answers `wait`. `exit_code` is the `mergeloop` CLI's for it.",
      args: {
        after: "The `id` of the need you saw last. Without it, the need as it is now.",
        wait: "How many seconds to wait for a need newer than `after`, up to 50. Default 0.",
        for_daemon:
          "The brief is for an agent that `mergeloop daemon` runs on a PR it built: it changes files only, and ends with the replies and resolutions the daemon posts as the App's bot once it has pushed. Default false.",
      },
    },
  ),
) {}
