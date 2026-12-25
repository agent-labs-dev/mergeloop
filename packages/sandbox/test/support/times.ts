// Every time the package counts by, and the durations that cross each: just below, at and just
// above. The generated tests take their call durations and gaps from `CROSSINGS`, in turn, so a
// full sweep of each crosses every one, which each checks; `test/time-constants.test.ts` checks this
// list against the constants the modules declare.
import * as CH from "../../src/containerHandles.ts";
import * as C from "../../src/custody.ts";
import * as GF from "../../src/gateFetch.ts";
import * as JR from "../../src/JobRunner.ts";
import * as JobSlots from "../../src/JobSlots.ts";
import * as O from "../../src/RunnerObject.ts";
import * as R from "../../src/runner.ts";
import * as SlotsObject from "../../src/SlotsObject.ts";
import * as Slots from "../../src/slots.ts";

/** Each constant by its file and name, and each interval the code derives from them. */
export const TIMES: ReadonlyArray<readonly [string, number]> = [
  ["runner JOB_CEILING_MS", R.JOB_CEILING_MS],
  ["runner BOOT_MS", R.BOOT_MS],
  ["runner PREPARE_MS", R.PREPARE_MS],
  ["runner PUBLISH_MS", R.PUBLISH_MS],
  ["runner RUN_MS", R.RUN_MS],
  ["runner MOVE_MS", R.MOVE_MS],
  ["runner CONFIRM_MS", R.CONFIRM_MS],
  ["runner STALE_MS", R.STALE_MS],
  ["runner TICK_MS", R.TICK_MS],
  ["runner STOP_TICK_MS", R.STOP_TICK_MS],
  ["runner SETTLE_MS", R.SETTLE_MS],
  ["runner NOTIFY_FOR_MS", R.NOTIFY_FOR_MS],
  ["runner PURGE_AFTER_MS", R.PURGE_AFTER_MS],
  ["slots JOB_CEILING_MS", Slots.JOB_CEILING_MS],
  ["slots GRACE_MS", Slots.GRACE_MS],
  ["slots ACQUIRE_WITHIN_MS", Slots.ACQUIRE_WITHIN_MS],
  ["slots SEEN_FOR_MS", Slots.SEEN_FOR_MS],
  ["slots a lease's expiry, JOB_CEILING_MS + GRACE_MS", Slots.JOB_CEILING_MS + Slots.GRACE_MS],
  ["JobSlots ANSWER_WITHIN_MS", JobSlots.ANSWER_WITHIN_MS],
  ["JobSlots RETRY_MS", JobSlots.RETRY_MS],
  ["SlotsObject RETRY_MS", SlotsObject.RETRY_MS],
  ["JobRunner PORT_MS", JR.PORT_MS],
  ["custody TOKEN_LIFE_MS", C.TOKEN_LIFE_MS],
  ["custody RENEW_MS", C.RENEW_MS],
  ["gateFetch STOP_WAIT_MS", GF.STOP_WAIT_MS],
  ["containerHandles START_MS", CH.START_MS],
  ...[0, 1, 2, 3, 4, 5, 6, 7].map(
    (k) => [`RunnerObject retryAfter(${k})`, O.retryAfter(k)] as const,
  ),
  // A delivery's backoff: TICK_MS doubled per attempt, up to eight times.
  ...[0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(
    (k) => [`runner delivery backoff(${k})`, R.TICK_MS * 2 ** Math.min(k, 8)] as const,
  ),
];

/** Just below, at and just above `ms`. */
export const around = (ms: number) => [ms - 1, ms, ms + 1];

/** Every duration that crosses a time in `TIMES`, shortest first. */
export const CROSSINGS: ReadonlyArray<number> = [
  ...new Set(TIMES.flatMap(([, ms]) => around(ms))),
].sort((a, b) => a - b);

/** The `i`th crossing, round and round: a generator's `i`th case takes it. */
export const crossing = (i: number) => CROSSINGS[i % CROSSINGS.length] as number;
