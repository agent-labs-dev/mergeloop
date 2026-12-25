// The lines a prompt asks the agent to end its answer with, and how they are read back: `GIVE_UP`,
// `RETITLE`, `COMMIT`, `gave_up`, `new_title` and `commit_subject` of
// `crates/resolver/src/lib.rs`. The names are the ones the prompts have always used, kept verbatim.
//
// Each reads the first line that, trimmed as Rust trims, starts with its marker, and takes the
// rest of that line, trimmed. Differs from the Rust on purpose: the value is made keepable (a NUL
// becomes U+FFFD) and cut to `MAX_MARKER_VALUE` bytes, where the Rust keeps it whole.
import { Str } from "@mergeloop/core";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export const GIVE_UP = "MERGEPATROL_GIVE_UP:";
export const RETITLE = "MERGEPATROL_RETITLE:";
export const NEW_FILES = "MERGELOOP_NEW_FILES:";
export const COMMIT = "MERGELOOP_COMMIT:";

/** The most of a marker's value kept: 16 KiB, in bytes of UTF-8. */
export const MAX_MARKER_VALUE = 16_384;

/**
 * Where `s` between `from` and `to`, trimmed as Rust trims, starts and ends. By index, so a long
 * line is never copied: every `White_Space` character is one UTF-16 unit.
 */
const trimmedSpan = (s: string, from: number, to: number): readonly [number, number] => {
  let start = from;
  let end = to;
  while (start < end && Str.isWhitespace(s[start] as string)) start++;
  while (end > start && Str.isWhitespace(s[end - 1] as string)) end--;
  return [start, end];
};

/**
 * The value after `marker` on the first line that starts with it, trimmed and then kept as
 * `bounded` keeps it. Only what is kept of the value is ever copied.
 */
const after = (marker: string, text: string): Option.Option<string> => {
  for (const line of Str.lines(text)) {
    const [start, end] = trimmedSpan(line, 0, line.length);
    if (!line.startsWith(marker, start)) continue;
    const [from, to] = trimmedSpan(line, start + marker.length, end);
    return Option.some(bounded(line, from, to));
  }
  return Option.none();
};

/** A character's size in UTF-8; a lone surrogate is written as U+FFFD, three bytes. */
const width = (c: number): number => (c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4);

/**
 * What an agent's answer keeps of any one value, `value` from `from` to `to`: a NUL as U+FFFD,
 * and at most `MAX_MARKER_VALUE` bytes of UTF-8, cut between characters. It reads only as far as
 * it keeps.
 */
export const bounded = (value: string, from = 0, to = value.length): string => {
  let kept = "";
  let bytes = 0;
  for (let i = from; i < to; ) {
    const cp = value.codePointAt(i) as number;
    const units = cp > 0xffff ? 2 : 1;
    const w = cp === 0 ? 3 : width(cp);
    if (bytes + w > MAX_MARKER_VALUE) break;
    bytes += w;
    kept += cp === 0 ? "\uFFFD" : value.slice(i, i + units);
    i += units;
  }
  return kept;
};

/** The reason the agent gave up, if its answer says it did: empty when it gave none. */
export const gaveUp = (text: string): Option.Option<string> => after(GIVE_UP, text);

/** The title the agent proposes for the PR, if its answer says one. */
export const newTitle = (text: string): Option.Option<string> =>
  Option.filter(after(RETITLE, text), (t) => t !== "");

const Paths = Schema.fromJsonString(Schema.Array(Schema.String));

/** The new files the agent says its fix needs: none when its answer names none. */
export const newFiles = (text: string): ReadonlyArray<string> =>
  Option.match(after(NEW_FILES, text), {
    onNone: () => [],
    onSome: (list) =>
      Option.getOrThrowWith(
        Schema.decodeUnknownOption(Paths)(list),
        () => new Error(`the agent's ${NEW_FILES} line is not a JSON list of paths`),
      ),
  });

/** The subject the agent writes for its fix's commit, if its answer says one. */
export const commitSubject = (text: string): Option.Option<string> =>
  Option.filter(after(COMMIT, text), (t) => t !== "");
