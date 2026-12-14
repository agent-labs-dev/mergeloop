// The checks a repo runs, read from its own CI.
//
// A repo that sets no `verify` commands still has checks: the ones its workflows run for a pull
// request. MergeLoop reads them from the checkout a job already has, so a review has a command it
// can make fail to show a change is needed, and the fix agent knows what to run. MergeLoop never
// runs these to gate a merge, so a command that cannot run outside CI costs nothing: it is left
// out here.
//
// Ported from `crates/core/src/ci.rs`. Like the Rust, this reads workflows line by line, not with
// a YAML parser. String handling follows Rust's `str`: whitespace is Unicode `White_Space`, and
// indents are measured in UTF-8 bytes, as `str::len` does.
import { isWhitespace, lines, splitWhitespace, trim, trimEnd, trimStart, utf8Len } from "./str.ts";

/** The most commands kept: enough for a repo's checks, few enough to read in a prompt. */
export const MAX = 5;

/**
 * What a workflow's command needs, and a job's checkout cannot give it: the workflow's context
 * or a secret, or a deployment of its own.
 */
const NEEDS_CI = ["${{", "secrets.", "deploy", "publish", "release", "container", "$(", "docker "];

/** A tool that only CI has, or that reaches outside the checkout. */
const NEEDS_A_HOST = ["gh ", "ssh ", "kubectl", "aws ", "gcloud", "terraform"];

/** A shell line that only joins with others inside `if`, `for` or `while`. */
const CONTROL_FLOW = ["if ", "for ", "while ", "then", "else", "do", "done"];

/** How a shell line ends when its command goes on to the next line, where `&&` cannot join it. */
const CONTINUES = ["\\", "&&", "||", "|"];

/**
 * The checks `files` (a repo's workflows, as `[path, yaml]`) run for a pull request, in the
 * order they appear. Empty when none of them can run outside CI.
 */
export const verifyFromCi = (
  files: ReadonlyArray<readonly [path: string, yaml: string]>,
): Array<string> => {
  const commands: Array<string> = [];
  for (const [path, yaml] of files) {
    if (!isWorkflow(path) || !runsForAPullRequest(yaml)) continue;
    for (const { dir, run } of runCommands(yaml)) {
      if (dir === undefined) {
        if (!runsInACheckout(run) || commands.includes(run)) continue;
        commands.push(run);
      } else {
        // As the Rust judges `cd <dir> && <run>`, without building it: a `cd` passes the "only
        // prints" rule, and no pattern a command must not hold has an `&`, so none spans the `&&`.
        // A run already judged under this directory is judged the same.
        if (dir.seen.has(run)) continue;
        dir.seen.add(run);
        dir.needsCi ??= needsCi(`cd ${dir.path} `);
        if (dir.needsCi || needsCi(run)) continue;
        const command = `cd ${dir.path} && ${run}`;
        if (commands.includes(command)) continue;
        commands.push(command);
      }
      if (commands.length === MAX) return commands;
    }
  }
  return commands;
};

const isWorkflow = (path: string): boolean => path.endsWith(".yml") || path.endsWith(".yaml");

/** Whether a workflow runs on a pull request, whose head is what a review can check. */
const runsForAPullRequest = (yaml: string): boolean => yaml.includes("pull_request");

/**
 * A working directory, and what is known of the commands run from it: whether `cd` to it is one
 * a checkout cannot run, and the runs already judged under it.
 */
type Dir = { readonly path: string; needsCi?: boolean; readonly seen: Set<string> };
const dirOf = (path: string): Dir => ({ path, seen: new Set() });

/** A step being read: the indent of its keys, its command and its working directory. */
type Step = { readonly indent: number; run: string | undefined; dir: Dir | undefined };

/** A `defaults.run.working-directory` in effect, by the indent of its `defaults:` key. */
type Default = { readonly indent: number; readonly dir: Dir };

/** A step's command, and the directory it is run from, joined only once it is kept. */
type Run = { readonly dir: Dir | undefined; readonly run: string };

/**
 * The commands a workflow's steps run, one at a time as they are read: a one-line `run:`, or a
 * `run: |` block joined with `&&`, run from the step's `working-directory` or the inherited
 * `defaults.run` one. A block that holds control flow, or a command that goes on past its line,
 * is left out: its lines do not join that way. What each costs is its own lines: none is joined
 * to its directory here.
 */
function* runCommands(yaml: string): Generator<Run> {
  const all = lines(yaml);
  const defaults: Array<Default> = [];
  let defaultsIndent = 0;
  let step: Step | undefined;
  const finish = (): Run | undefined => {
    const s = step;
    step = undefined;
    if (s?.run === undefined) return undefined;
    return { dir: s.dir ?? defaults[defaults.length - 1]?.dir, run: s.run };
  };
  let i = 0;
  while (i < all.length) {
    const line = all[i] as string;
    i++;
    const trimmed = trimStart(line);
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = utf8Len(line) - utf8Len(trimmed);
    if (step !== undefined && indent < step.indent) {
      const ran = finish();
      if (ran !== undefined) yield ran;
    }
    // The Rust keeps those set at this indent or less. Only the last kept is read, and one set
    // further in than a later one is gone before it: popping from the end is the same, in linear
    // time.
    while ((defaults[defaults.length - 1]?.indent ?? -1) > indent) defaults.pop();
    const item = trimmed.startsWith("- ") ? trimmed.slice(2) : undefined;
    const key = trimStart(item ?? trimmed);
    // The indent of this line's key, past any sequence marker.
    const keyIndent = utf8Len(line) - utf8Len(key);
    // A sequence item starts a step, unless it is a list nested inside the current one.
    if (item !== undefined && (step === undefined || keyIndent <= step.indent)) {
      const ran = finish();
      if (ran !== undefined) yield ran;
      step = { indent: keyIndent, run: undefined, dir: undefined };
    }
    if (key.startsWith("defaults:")) defaultsIndent = keyIndent;
    if (key.startsWith("working-directory:")) {
      const dir = dirOf(scalar(trim(key.slice("working-directory:".length))));
      if (step === undefined) defaults.push({ indent: defaultsIndent, dir });
      else if (step.indent === keyIndent) step.dir = dir;
      continue;
    }
    if (!key.startsWith("run:") || step === undefined || step.indent !== keyIndent) continue;
    const value = trim(key.slice("run:".length));
    if (value === "") continue;
    if (!value.startsWith("|") && !value.startsWith(">")) {
      step.run = scalar(value);
      continue;
    }
    // A block: the lines under it, indented past the `run:` key.
    const block: Array<string> = [];
    while (i < all.length) {
      const next = all[i] as string;
      const text = trim(next);
      if (text === "") {
        i++;
        continue;
      }
      if (utf8Len(next) - utf8Len(trimStart(next)) <= keyIndent) break;
      const lineText = stripInlineComment(text);
      i++;
      if (lineText !== "") block.push(lineText);
    }
    // A folded block (`>`) is one command YAML joins with spaces, not lines to chain; skip it.
    if (
      value.startsWith(">") ||
      block.some((l) => l.startsWith("#")) ||
      !linesJoin(block) ||
      // A heredoc's body is data, not commands; joining it with `&&` breaks the shell.
      block.some((l) => l.includes("<<"))
    ) {
      continue;
    }
    step.run = block.join(" && ");
  }
  const ran = finish();
  if (ran !== undefined) yield ran;
}

/** A one-line YAML scalar's value: a quoted scalar unquoted, a plain one as it is. */
const scalar = (value: string): string => {
  const quoted = (q: string) => value.length >= 2 && value.startsWith(q) && value.endsWith(q);
  if (quoted("'")) return value.slice(1, -1).replaceAll("''", "'");
  if (quoted('"')) {
    return value
      .slice(1, -1)
      .replaceAll("\\\\", "\0")
      .replaceAll('\\"', '"')
      .replaceAll("\0", "\\");
  }
  return value;
};

/**
 * A shell line with its trailing comment removed. Joining lines with `&&` would otherwise let an
 * inline `#` comment swallow every command after it. A `#` inside a quote is kept.
 */
const stripInlineComment = (line: string): string => {
  let quote: string | undefined;
  let escaped = false;
  let i = 0;
  for (const c of line) {
    const at = i;
    i += c.length;
    // A backslash escapes the next character, except inside single quotes.
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote !== undefined) {
      if (c === "\\" && quote === '"') escaped = true;
      else if (c === quote) quote = undefined;
    } else if (c === "\\") {
      escaped = true;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "#" && (at === 0 || isWhitespace(line[at - 1] as string))) {
      // The char before is one UTF-16 unit when it is whitespace: all of `White_Space` is BMP.
      return trimEnd(line.slice(0, at));
    }
  }
  return line;
};

/** Whether `text` holds what only CI has, or a tool that reaches outside the checkout. */
const needsCi = (text: string): boolean => {
  const lower = text.toLowerCase();
  return NEEDS.some((n) => lower.includes(n));
};
const NEEDS = [...NEEDS_CI, ...NEEDS_A_HOST];

/** Whether each line is a whole command, so `&&` can join them. */
const linesJoin = (block: ReadonlyArray<string>): boolean =>
  !block.some(
    (l) => CONTROL_FLOW.some((c) => l.startsWith(c)) || CONTINUES.some((c) => l.endsWith(c)),
  );

/**
 * Whether a command can run in a job's checkout, which has the toolchains but no CI context, no
 * secret and no host of its own.
 */
const runsInACheckout = (command: string): boolean => {
  if (needsCi(command)) return false;
  // A step that only prints is not a check: keep it only when one of its commands is a check, so
  // a status message ahead of the tests does not discard them.
  return command
    .split("&&")
    .map(trim)
    .filter((c) => c !== "")
    .some((c) => {
      const first = splitWhitespace(c)[0] ?? "";
      // Only a lone `echo` or `printf` is known to just print: one that a `;`, `|` or `&` joins
      // to another command may run a check after it.
      return (first !== "echo" && first !== "printf") || /[;|&\n`]/.test(c);
    });
};
