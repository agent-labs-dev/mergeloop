// The replies step's pace, kept with the repo (`Heard.pace`), so it holds whatever wakes the
// object and however often it is built afresh:
//
// - A fixed minute's window (`REPLY_WINDOW_MS`): the step spends at most its share in it
//   (`REPLY_REQUESTS_PER_WAKE`). Spent, or a PR run out on less than the whole share, the step is
//   held to the window's end, sending nothing, and the next window is whole.
// - A PR run out with the whole share to itself backs off: 2, 4, 8, 16, 32 minutes, then 60
//   each time. Not read while it is held, read after every PR that never ran out so (of those
//   that did, the one whose back-off ended first), and read only with the whole share to itself,
//   so each try it makes is one of its back-off's. At
//   most `BACKOFF_ENTRIES` are kept: one whose back-off has ended gives way, the earliest ended
//   first; none ended, the PR is not kept and the step is held until the soonest ends and until
//   this PR's own would, so no PR is read before its back-off ends.
// - Every time is taken as no further ahead than `REPLIES_HOLD_MOST_MS`, and a window that opens
//   after now is opened anew: a clock stepped back never holds the step longer.
import type { PrNumber } from "@mergeloop/core";
import { REPLIES_HOLD_MOST_MS, type RepliesPace } from "@mergeloop/store";

/** The window the step's share is spent in. */
export const REPLY_WINDOW_MS = 60_000;

/** The first back-off of a PR run out with the whole share; doubled each time, to the most. */
export const BACKOFF_FIRST_MS = 2 * 60_000;

/** The most PRs kept backing off. */
export const BACKOFF_ENTRIES = 100;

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
  const cool = cooled(p);
  if (was !== undefined)
    return { pace: { ...cool, backoff: p.backoff.map((b) => (b.pr === pr ? entry : b)) }, until };
  if (p.backoff.length < BACKOFF_ENTRIES)
    return { pace: { ...cool, backoff: [...p.backoff, entry] }, until };
  // Full: the earliest whose back-off has ended gives way; none ended, the step is held until
  // the soonest does and this one's would, so no PR is read before its back-off ends.
  const ended = p.backoff.filter((b) => b.until <= now);
  if (ended.length === 0) {
    const hold = Math.max(cool.hold, soonest(p, now) ?? now, until);
    return { pace: { ...cool, hold }, until: hold };
  }
  const gone = ended.reduce((a, b) => (b.until < a.until ? b : a));
  return {
    pace: { ...cool, backoff: [...p.backoff.filter((b) => b !== gone), entry] },
    until,
  };
};
