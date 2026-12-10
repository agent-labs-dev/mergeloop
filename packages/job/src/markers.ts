// The lines a prompt asks the agent to end its answer with, and how they are read back: `GIVE_UP`,
// `RETITLE`, `COMMIT`, `gave_up`, `new_title` and `commit_subject` of
// `crates/resolver/src/lib.rs`. The names are the ones the prompts have always used, kept verbatim.
//
// Each reads the first line that, trimmed as Rust trims, starts with its marker, and takes the
// rest of that line, trimmed. Differs from the Rust on purpose: the value is made keepable (a NUL
// becomes U+FFFD) and cut to `MAX_MARKER_VALUE` characters, where the Rust keeps it whole.
import { keepable, Str } from "@mergeloop/core";
import * as Option from "effect/Option";

export const GIVE_UP = "MERGEPATROL_GIVE_UP:";
export const RETITLE = "MERGEPATROL_RETITLE:";
export const COMMIT = "MERGELOOP_COMMIT:";

/** The most of a marker's value kept, in characters. */
export const MAX_MARKER_VALUE = 16_384;

/** The value after `marker` on the first line that starts with it, trimmed. */
const after = (marker: string, text: string): Option.Option<string> => {
  for (const line of Str.lines(text)) {
    const trimmed = Str.trim(line);
    if (trimmed.startsWith(marker)) return Option.some(Str.trim(trimmed.slice(marker.length)));
  }
  return Option.none();
};

/** What an agent's answer keeps of any one value: made keepable, cut to `MAX_MARKER_VALUE`. */
export const bounded = (value: string): string =>
  [...keepable(value)].slice(0, MAX_MARKER_VALUE).join("");

/** The reason the agent gave up, if its answer says it did: empty when it gave none. */
export const gaveUp = (text: string): Option.Option<string> =>
  Option.map(after(GIVE_UP, text), bounded);

/** The title the agent proposes for the PR, if its answer says one. */
export const newTitle = (text: string): Option.Option<string> =>
  Option.map(
    Option.filter(after(RETITLE, text), (t) => t !== ""),
    bounded,
  );

/** The subject the agent writes for its fix's commit, if its answer says one. */
export const commitSubject = (text: string): Option.Option<string> =>
  Option.map(
    Option.filter(after(COMMIT, text), (t) => t !== ""),
    bounded,
  );
