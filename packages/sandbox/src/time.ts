// One rule for every boundary in time: a time is reached at that instant and ever after. Each
// boundary the package decides from two sides (wanted until and struck at, live until and past at,
// acceptable until and fenced until, due at and woken at) is one time, made by one function, and
// both sides ask `reached` of it, so they cannot disagree at the instant itself. Times are whole
// milliseconds, as every clock here reads them.

/** Whether `at` has been reached by `now`: at that instant, or after. */
export const reached = (at: number, now: number): boolean => now >= at;
