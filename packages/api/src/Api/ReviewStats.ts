// How the agent's review did: `crates/web/src/review_stats.rs`.
import { CallerMiddleware } from "@mergeloop/auth";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as Schema from "effect/Schema";
import { group, tool } from "../Agent.ts";
import { Body } from "../Errors.ts";
import { F64, U32, WorkspaceParams } from "../Wire.ts";
import { HistoryQuery } from "./Api.ts";

export interface ChangeOutcomesView {
  readonly fixed: number;
  readonly wrong: number;
  readonly intended: number;
  readonly dismissed: number;
  readonly open: number;
}
export const ChangeOutcomesView: Schema.Codec<ChangeOutcomesView> = Schema.Struct({
  fixed: U32,
  wrong: U32,
  intended: U32,
  dismissed: U32,
  open: U32,
});

export interface RoundsView {
  readonly passed: number;
  readonly first_review: number;
  readonly one_round: number;
  readonly five_plus: number;
  readonly mean_reviews: number | null;
  readonly not_passed: number;
}
export const RoundsView: Schema.Codec<RoundsView> = Schema.Struct({
  passed: U32,
  first_review: U32,
  one_round: U32,
  five_plus: U32,
  mean_reviews: Schema.NullOr(F64),
  not_passed: U32,
});

export interface HumanTimeView {
  readonly asked_prs: number;
  readonly answered: number;
  readonly wait_p50_secs: number | null;
}
export const HumanTimeView: Schema.Codec<HumanTimeView> = Schema.Struct({
  asked_prs: U32,
  answered: U32,
  wait_p50_secs: Schema.NullOr(U32),
});

export interface ReviewStatsView {
  readonly days: number;
  readonly prs: number;
  readonly changes: ChangeOutcomesView;
  readonly rounds: RoundsView;
  readonly humans: HumanTimeView;
}
export const ReviewStatsView: Schema.Codec<ReviewStatsView> = Schema.Struct({
  days: U32,
  prs: U32,
  changes: ChangeOutcomesView,
  rounds: RoundsView,
  humans: HumanTimeView,
});

export class ReviewStatsGroup extends group(
  "reviewStats",
  tool(
    HttpApiEndpoint.get("reviewStats", "/api/w/:id/history/review", {
      params: WorkspaceParams,
      query: HistoryQuery,
      success: ReviewStatsView,
    })
      .middleware(Body)
      .middleware(CallerMiddleware),
    {
      name: "get_review_stats",
      effect: "reads",
      description:
        "How the agent's review did on the PRs it first reviewed in the window, in the repos you can read, each with its whole history. `changes` sorts each change it asked for, sent back to the author or asked of a human, by what became of it: `fixed` in a later push, `wrong` or `intended` on a reply that held up, `dismissed` when the author resolved its thread with no push or a human called it fine, else `open`. Each PR counts its reviews up to its first approval, so a carried approval or a later re-review adds nothing. `rounds` counts the reviews each PR took to pass: on the first, within two (one round of fixing), five or more, and the mean. `humans` counts the PRs whose review asked a person, the reviews one answered, and the median wait for that answer. Needs a MergeLoop sign-in.",
      args: {
        days: "How many days back, from 1 to 365.",
        repo: "Only this repo's, as `owner/name`.",
      },
      unlisted: ["author", "outcome", "before", "pr"],
    },
  ),
) {}
