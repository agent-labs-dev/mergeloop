// What a caller is told when a service MergeLoop calls fails: a sentence this code owns and the
// status, never the service's own words. Its words go to the log, where an operator reads them.
//
// GitHub's failures and Stripe's take this one way. The model providers do not, on purpose: a
// provider may echo back the key it was sent, so nothing a provider says is kept at all, not even
// in the log (`Providers.ts`, `settings.ts`). A service whose answer can carry a secret the caller
// gave belongs with them; any other belongs here.
import { BadGateway } from "@mergeloop/api/errors";
import * as Effect from "effect/Effect";

/** The services whose failures are told this way. */
export type Upstream = "GitHub" | "Stripe";

/** A failure of `upstream`'s: what it said, as this code read it, for the log alone. */
export interface UpstreamFailure {
  readonly upstream: Upstream;
  /** What MergeLoop was doing, in the past tense: "updated the settings PR". */
  readonly step: string;
  /** Where, when the route acts on more than one thing: a repository's name. */
  readonly where?: string;
  /** The service's words, or this code's reading of them, with every secret already struck out. */
  readonly detail: string;
  /** More for the log: the status, the installation. */
  readonly annotations?: Readonly<Record<string, unknown>>;
}

/** The caller's sentence: `{upstream} failed while MergeLoop {step}[ in {where}].` */
export const upstreamSentence = (f: Pick<UpstreamFailure, "upstream" | "step" | "where">) =>
  `${f.upstream} failed while MergeLoop ${f.step}${f.where === undefined ? "" : ` in ${f.where}`}.`;

/** 502 with `upstreamSentence`; the detail logged as an error, never answered. */
export const upstreamFailed = (f: UpstreamFailure): Effect.Effect<never, BadGateway> =>
  Effect.andThen(
    Effect.logError(`${f.upstream} failed`).pipe(
      Effect.annotateLogs({
        ...f.annotations,
        step: f.step,
        ...(f.where === undefined ? {} : { where: f.where }),
        error: f.detail,
      }),
    ),
    Effect.fail(new BadGateway({ message: upstreamSentence(f) })),
  );
