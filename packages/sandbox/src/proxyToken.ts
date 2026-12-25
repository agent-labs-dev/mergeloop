// The job's token for the model proxy: minted by the runner as an agent job's JobBox start is
// recorded, written into the spec that run fetches, and read back by the proxy as the job's
// `Access`. One token per attempt, kept beside the record, and let go at the attempt's revoke.
//
// The token is the object's own: nothing outside it mints or keeps it, so nothing is owed a revoke
// elsewhere. Who may call with it is the record's to say: only the attempt's running JobBox run,
// until its result or its deadline, as the mailbox answers that run (`jobboxRun`).
import { Rows } from "@mergeloop/gate";
import { type Access, apiOf, mintToken, PREFIX } from "@mergeloop/proxy";
import * as Mailbox from "./mailbox.ts";
import * as R from "./runner.ts";

/** The attempt's token, as kept beside the record. */
export interface Held {
  readonly attempt: number;
  readonly token: string;
}

/** Whether the job's JobBox is given the proxy: only an agent's, which a fork's PR never is. */
export const granted = (job: R.Job): boolean => job.derived?.agent === true;

/** The attempt's token: the one kept, if it is this attempt's, else a new one. */
export const heldFor = (held: Held | undefined, attempt: number): Held =>
  held?.attempt === attempt ? held : { attempt, token: mintToken() };

/**
 * The token as a revoke leaves it: kept only while its attempt's JobBox runs, before its result;
 * else let go. A revoke owed for another token while that run works lets this one be.
 */
export const revoked = (held: Held | undefined, job: R.Job | undefined): Held | undefined =>
  held !== undefined &&
  job?.attempt === held.attempt &&
  job.phase._tag === "Running" &&
  job.phase.ending === undefined
    ? held
    : undefined;

/**
 * Where the agent's CLI sends its requests, as the Rust's `Api::base_url` makes it: the proxy's,
 * then the API's prefix, and `/v1` for the Responses API, which Codex appends `/responses` to.
 */
export const baseUrl = (provider: R.Job["request"]["settings"]["provider"], model: string) => {
  const api = apiOf(provider, model);
  const root = `http://${Rows.INTERNAL.models}${PREFIX[api]}`;
  return api === "messages" ? root : `${root}/v1`;
};

/**
 * What the proxy reads of the job for a call from `caller`, at `now`: the attempt's token, and
 * whether that run may call, until when, with which model. None for an attempt with no token, or
 * no record of it.
 */
export const accessOf = (
  job: R.Job | undefined,
  held: Held | undefined,
  caller: Mailbox.Caller,
  now: number,
): Access | undefined => {
  if (job === undefined || held === undefined) return undefined;
  if (job.attempt !== caller.attempt || held.attempt !== caller.attempt) return undefined;
  const s = job.request.settings;
  return {
    token: held.token,
    running: Mailbox.jobboxRun(job, now)?.run === caller.run,
    deadline: R.boxEndsAt(job),
    provider: s.provider,
    model: s.model,
  };
};
