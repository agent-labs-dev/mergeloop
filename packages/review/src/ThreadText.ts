// What the agent's review writes in a finding's thread on GitHub, word for word as the Rust's
// `crates/mergepatrol/src/review.rs` writes it: the comment that starts the thread
// (`thread_body`), the reply when a later head's review finds it again (`still_holds`), the
// agent's answer to a question in it (`answer_body`), and their parts. `texts.rust.jsonl` holds
// what the Rust writes of each case of `texts.inputs.jsonl`, which these match byte for byte.
//
// Characters are counted as Rust's `char`s (code points); whitespace is Rust's (`Str`).
//
// Unlike the Rust, on purpose: the title in a thread's mark is `Review.threadTitle`, in which a
// run of dashes is one, so the mark cannot be ended early by a `-->` in the title.
import { Review, Str } from "@mergeloop/core";
import * as Option from "effect/Option";

/**
 * The most characters a comment shows of a finding's other text (what it found, the change it
 * asks for, the command's output, the review's summary), and of a command or its files, beside
 * `TITLE_CHARS` of its title: so a comment always fits without its test, which goes in only
 * whole.
 */
export const TEXT_CHARS = 4_000;
export const COMMAND_CHARS = 1_000;

/**
 * How long a finding's comment may be, all of it: GitHub takes up to 65,536 characters, and a
 * review that falls back to holding its comments in its body adds a line for each.
 */
export const BODY_CHARS = 60_000;

export const MARK = Review.FINDING_MARKS[0];
export const REPLY_MARK = Review.REPLY_MARKS[0];

const chars = (s: string) => [...s].length;

/** A finding's comment, with its test when the whole comment fits, else without it. */
export const fitted = (render: (patch: boolean) => string): string => {
  const whole = render(true);
  return chars(whole) <= BODY_CHARS ? whole : render(false);
};

/**
 * Terminal output as plain text: its characters and its line breaks and tabs, without color
 * codes, cursor commands or hyperlink targets, as the Rust's `vte` parser leaves it. Escape
 * sequences (`ESC [ … final`, `ESC ] … BEL` or `ESC \`, and the like) and every other control
 * are dropped.
 */
export const plainOutput = (output: string): string => {
  type State = "ground" | "escape" | "intermediate" | "csi" | "osc" | "string";
  let state: State = "ground";
  let out = "";
  for (const ch of output) {
    const c = ch.codePointAt(0) ?? 0;
    // Anywhere: cancel and substitute end a sequence; escape starts one.
    if (c === 0x18 || c === 0x1a) {
      state = "ground";
      continue;
    }
    if (c === 0x1b) {
      state = "escape";
      continue;
    }
    // A line break or a tab inside an escape or a CSI sequence is executed as it comes, and kept.
    if ((c === 0x0a || c === 0x09) && state !== "osc" && state !== "string") {
      out += ch;
      continue;
    }
    switch (state) {
      case "ground":
        if (c === 0x0a || c === 0x09) out += ch;
        // As `vte`'s ground state: the C1 controls are executed, so dropped; DEL is printed.
        else if (c >= 0x20 && !(c >= 0x80 && c <= 0x9f)) out += ch;
        break;
      case "escape":
        if (c >= 0x20 && c <= 0x2f) state = "intermediate";
        else if (ch === "[") state = "csi";
        else if (ch === "]") state = "osc";
        else if (ch === "P" || ch === "X" || ch === "^" || ch === "_") state = "string";
        else if (c >= 0x30 && c <= 0x7e) state = "ground";
        break;
      case "intermediate":
        if (c >= 0x30 && c <= 0x7e) state = "ground";
        break;
      case "csi":
        if (c >= 0x40 && c <= 0x7e) state = "ground";
        break;
      case "osc":
        if (c === 0x07) state = "ground";
        break;
      case "string":
        break;
    }
  }
  return out;
};

/** A fence longer than every backtick run in `text`, so the text stays inside it. */
export const codeBlock = (text: string, language: string): string => {
  let longest = 0;
  for (const run of text.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${language}\n${text}\n${fence}`;
};

/**
 * What MergeLoop ran on `head` to show a finding, and what it printed. With `patch`, the test the
 * agent wrote, whole; without, a word that it is too long to show.
 */
export const showsIt = (e: Review.Evidence, head: string, patch: boolean): string => {
  const output = plainOutput(e.output);
  let text = `**Shows it:** MergeLoop ran \`${Review.clip(e.command, COMMAND_CHARS)}\` on \`${head}\` and it failed:\n\n${codeBlock(Review.clip(Str.trimEnd(output), TEXT_CHARS), "")}\n\n`;
  const files = Review.clip(e.files.join(", "), COMMAND_CHARS);
  if (e.patch !== "")
    text += patch
      ? `<details><summary>With the test it wrote, in ${files}</summary>\n\n${codeBlock(Str.trimEnd(e.patch), "diff")}\n\n</details>\n\n`
      : `With the test it wrote, in ${files}, too long to show here: the PR's review in MergeLoop has it to download.\n\n`;
  return text;
};

const verdictWord = (v: Review.Verdict): string => {
  switch (v) {
    case "holds":
      return "holds";
    case "does_not_hold":
      return "does not hold";
    case "abstained":
      return "no vote";
  }
};

/** What a finding's panel said of it. */
export const voted = (v: Review.Verification): string => {
  const n = v.votes.length;
  const whys = v.votes
    .map(
      (vote) => `\n- ${verdictWord(vote.verdict)}: ${Review.clip(Str.trim(vote.why), TEXT_CHARS)}`,
    )
    .join("");
  return `**Checked:** MergeLoop had ${n} fresh agents check it, each given only this finding and the code: ${Review.holds(v)} of ${n} say it holds, and ${v.needed} had to.\n\n<details><summary>What each said</summary>\n${whys}\n\n</details>\n\n`;
};

/** What showed a finding's change is needed on `head`: its evidence, if MergeLoop saw it fail, else its panel's votes. */
export const shown = (f: Review.Judged, head: string, patch: boolean): string => {
  const e = f.finding.evidence;
  if (Option.isSome(e) && e.value.failed) return showsIt(e.value, head, patch);
  if (Option.isSome(f.finding.verified)) return voted(f.finding.verified.value);
  return "";
};

/** `list` under `label`, each in code, asking for a fix at each when there are more than one. */
export const places = (label: string, list: ReadonlyArray<string>): string => {
  if (list.length === 0) return "";
  const each = list.length === 1 ? "" : " Fix it at each place.";
  const named = list.map((p) => `\`${p}\``).join(", ");
  return `**${label}:** ${Review.clip(named, TEXT_CHARS)}.${each}\n\n`;
};

/** The other places a bug that recurs is, for its author to fix at each. */
export const alsoAt = (f: Review.Judged): string =>
  places("Also at", f.finding.also_at.map(Review.displayPlace));

/** What the author, or a human, does about a finding. */
export const still = (f: Review.Judged): string => {
  if (f.asked)
    return "For a human who can push to the repo: resolve this thread if it's fine as it is, or reply with the change it needs. The PR's author leaves it to them.";
  const change = Review.clip(f.finding.suggestion, TEXT_CHARS);
  const then = "Fix it and push, or reply with why it doesn't apply. Then resolve this thread.";
  return change === "" ? then : `**Change:** ${change}\n\n${then}`;
};

/**
 * The reply in a finding's thread when a later head's review finds it again, with the evidence
 * that head's run showed.
 */
export const stillHolds = (f: Review.Judged, head: string): string =>
  fitted(
    (patch) =>
      `Still holds on \`${head}\`: ${Review.clip(f.finding.finding, TEXT_CHARS)}\n\n${places("Still at", Review.places(f.finding))}${shown(f, head, patch)}${still(f)}\n\n${REPLY_MARK}`,
  );

/** The comment that starts a finding's thread on `head`. */
export const threadBody = (f: Review.Judged, head: string): string => {
  const to = f.asked ? "For a human" : "Sent back to the author";
  const whole = Option.isNone(f.finding.file) ? " (about the whole PR)" : "";
  return fitted(
    (patch) =>
      `**${to}** · \`${f.finding.id}\` · ${f.finding.kind} · ${f.finding.confidence}% sure${whole}\n\n**${Review.clip(f.finding.title, Review.TITLE_CHARS)}**\n\n${Review.clip(f.finding.finding, TEXT_CHARS)}\n\n${alsoAt(f)}${shown(f, head, patch)}${still(f)}\n\n${MARK}${Review.threadTitle(f.finding.title)} -->`,
  );
};

/** The agent's answer, as its reply in the thread: bounded, whatever the agent wrote. */
export const answerBody = (
  answer: { readonly ok: string } | { readonly err: string },
  withdrew: boolean,
): string => {
  const said =
    "ok" in answer
      ? Review.clip(Str.trim(answer.ok), TEXT_CHARS)
      : `The agent could not answer: ${Review.clip(answer.err, TEXT_CHARS)}`;
  const withdrawn = withdrew ? "\n\n**Withdrawn**: this no longer holds the PR." : "";
  return `${said}${withdrawn}\n\n${REPLY_MARK}`;
};
