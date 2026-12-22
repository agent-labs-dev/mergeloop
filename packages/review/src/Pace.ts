// The replies step's pace, kept with the repo (`Heard.pace`), so it holds whatever wakes the
// object and however often it is built afresh:
//
// - A fixed minute's window (`REPLY_WINDOW_MS`): the step spends at most its share in it
//   (`REPLY_REQUESTS_PER_WAKE`). Spent, or a PR run out on less than the whole share, the step is
//   held to the window's end, sending nothing, and the next window is whole.
// - A PR run out with the whole share to itself backs off: 2, 4, 8, 16, 32 minutes, then 60
//   each time. Not read while it is held, read after every PR that never ran out so (of those
//   that did, the one whose back-off ended first), and read only with the whole share to itself,
//   so each try it makes is one of its back-off's. It keeps its place until its replies are taken
//   or expire: no other PR's back-off makes room, and none comes back ahead of those that never
//   ran out. Past `BACKOFF_PRUNE_AT`, those with no reply kept are dropped before one is added, so
//   the list holds at most one each of the PRs with replies kept (`REPLIES_BACKOFF_MOST`).
// - Every time is taken as no further ahead than `REPLIES_HOLD_MOST_MS`, and a window that opens
//   after now is opened anew: a clock stepped back never holds the step longer. A time so taken is
//   kept as taken, so the most counts from when it was first read.
import type { PrNumber } from "@mergeloop/core";
import { REPLIES_HOLD_MOST_MS, type RepliesPace } from "@mergeloop/store";

/** The window the step's share is spent in. */
export const REPLY_WINDOW_MS = 60_000;

/** The first back-off of a PR run out with the whole share; doubled each time, to the most. */
export const BACKOFF_FIRST_MS = 2 * 60_000;

/** The PRs backing off past which those with no reply kept are dropped first. */
export const BACKOFF_PRUNE_AT = 100;

/** The pace as `now` reads it: no time further ahead than the most, the window open at now. */
export const paceAt = (p: RepliesPace | undefined, now: number): RepliesPace => {
  const most = now + REPLIES_HOLD_MOST_MS;
  const open = p !== undefined && p.start <= now && now < p.start + REPLY_WINDOW_MS;
  return {
    start: open ? p.start : now,
    spent: open ? p.spent : 0,
    hold: Math.min(p?.hold ?? 0, most),
    backoff: (p?.backoff ?? []).map((b) => ({ ...b, until: Math.min(b.until, most) })),
  };
};

/**
 * Whether `p` holds a time the read at `now` took as less: one past the most. A window that opens
 * after now is opened anew at each read, and kept as soon as anything is spent in it.
 */
export const clamped = (p: RepliesPace | undefined, now: number): boolean => {
  const most = now + REPLIES_HOLD_MOST_MS;
  return p !== undefined && (p.hold > most || p.backoff.some((b) => b.until > most));
};

/** The PRs held at `now`, not to be read. */
export const heldPrs = (p: RepliesPace, now: number): Array<PrNumber> =>
  p.backoff.filter((b) => b.until > now).map((b) => b.pr);

/** The soonest a PR held at `now` may be read again, if any is held. */
export const soonest = (p: RepliesPace, now: number): number | undefined => {
  const held = p.backoff.filter((b) => b.until > now).map((b) => b.until);
  return held.length === 0 ? undefined : Math.min(...held);
};

/** The pace with the step held to the window's end: its share spent. Never while it is held. */
export const cooled = (p: RepliesPace): RepliesPace => ({ ...p, hold: p.start + REPLY_WINDOW_MS });

/** The pace with `pr` no longer backing off: its replies taken, or none kept. */
export const released = (p: RepliesPace, prs: (pr: PrNumber) => boolean): RepliesPace => ({
  ...p,
  backoff: p.backoff.filter((b) => !prs(b.pr)),
});

/**
 * The pace with `pr` backed off at `now`, its window cooled: `BACKOFF_FIRST_MS` doubled for each
 * time it ran out before, at most `REPLIES_HOLD_MOST_MS`. `until` is when it is next read.
 */
export const backedOff = (
  p: RepliesPace,
  pr: PrNumber,
  now: number,
): { readonly pace: RepliesPace; readonly until: number } => {
  const was = p.backoff.find((b) => b.pr === pr);
  const n = (was?.n ?? 0) + 1;
  const until = now + Math.min(BACKOFF_FIRST_MS * 2 ** (n - 1), REPLIES_HOLD_MOST_MS);
  const entry = { pr, n, until };
  const backoff =
    was === undefined ? [...p.backoff, entry] : p.backoff.map((b) => (b.pr === pr ? entry : b));
  return { pace: { ...cooled(p), backoff }, until };
};
