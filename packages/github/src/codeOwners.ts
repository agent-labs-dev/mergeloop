// The trunk's code owners, for the review GitHub requires of them. When the trunk's rules require
// a code owner's review but no approval count besides, GitHub leaves `reviewDecision` empty,
// though it will not merge a PR that changes an owned file without its owner's approval. Ported
// from `crates/github/src/codeowners.rs`, without `from_repository`, which reads GraphQL's JSON.
import { Str } from "@mergeloop/core";

/** The trunk's CODEOWNERS, as GitHub reads it: the last line that matches a path names its owners. */
export interface CodeOwners {
  /** The branch whose rules require the review: the default branch. */
  readonly branch: string;
  readonly lines: ReadonlyArray<readonly [pattern: string, owners: ReadonlyArray<string>]>;
}

export const parse = (branch: string, text: string): CodeOwners => ({
  branch,
  lines: Str.lines(text).flatMap((line) => {
    const words = Str.splitWhitespace(line);
    const pattern = words[0];
    if (pattern === undefined || pattern.startsWith("#")) return [];
    const rest = words.slice(1);
    const end = rest.findIndex((w) => w.startsWith("#"));
    return [[pattern, end < 0 ? rest : rest.slice(0, end)] as const];
  }),
});

/** The owners of a path: empty when it has none. */
export const owners = (codeOwners: CodeOwners, path: string): ReadonlyArray<string> =>
  codeOwners.lines.findLast(([pattern]) => matches(pattern, path))?.[1] ?? [];

const matchesUser = (owner: string, login: string | undefined): boolean => {
  if (login === undefined || !owner.startsWith("@")) return false;
  const ownerLogin = owner.slice(1);
  return !ownerLogin.includes("/") && Str.eqIgnoreAsciiCase(ownerLogin, login);
};

/**
 * Whether a changed file still needs its owner's approval. An approval counts for a file owned
 * by a team or an email address: the App cannot read who is in them. A PR author cannot approve
 * their own PR, so GitHub requires no code-owner review for a file whose only code owner is the
 * PR's author.
 */
export const awaitsReview = (
  codeOwners: CodeOwners,
  files: ReadonlyArray<string>,
  approvers: ReadonlyArray<string>,
  author?: string,
): boolean =>
  files.some((path) => {
    const eligible = owners(codeOwners, path).filter((owner) => !matchesUser(owner, author));
    return (
      eligible.length > 0 &&
      !eligible.some((owner) => {
        const login = owner.startsWith("@") ? owner.slice(1) : undefined;
        return login !== undefined && !login.includes("/")
          ? approvers.some((a) => Str.eqIgnoreAsciiCase(a, login))
          : approvers.length > 0;
      })
    );
  });

/**
 * Whether a CODEOWNERS pattern matches a file. As in `.gitignore`, a pattern with a `/` before
 * its end is anchored at the root, and one that matches a directory matches all under it. Unlike
 * it, a pattern that ends in `/*` matches only the directory's own files.
 */
export const matches = (pattern: string, path: string): boolean => {
  const dirOnly = pattern.endsWith("/");
  const p = dirOnly ? pattern.slice(0, -1) : pattern;
  const anchored = p.includes("/");
  const parts = p.replace(/^\/+/, "").split("/");
  const segs = path.split("/");
  const below = dirOnly || parts[parts.length - 1] !== "*";
  if (anchored) return segments(parts, 0, segs, 0, dirOnly, below);
  for (let start = 0; start < segs.length; start++) {
    if (segments(parts, 0, segs, start, dirOnly, below)) return true;
  }
  return false;
};

/** Whether `pattern[pi..]` matches the start of `path[si..]`: all of it, a file, or a directory above the rest. */
const segments = (
  pattern: ReadonlyArray<string>,
  pi: number,
  path: ReadonlyArray<string>,
  si: number,
  dirOnly: boolean,
  below: boolean,
): boolean => {
  const first = pattern[pi];
  if (first === undefined) return si === path.length ? !dirOnly : below;
  if (first === "**") {
    for (let skip = si; skip <= path.length; skip++) {
      if (segments(pattern, pi + 1, path, skip, dirOnly, below)) return true;
    }
    return false;
  }
  const name = path[si];
  return (
    name !== undefined &&
    glob(Str.utf8(first), 0, Str.utf8(name), 0) &&
    segments(pattern, pi + 1, path, si + 1, dirOnly, below)
  );
};

const STAR = 0x2a;
const QUESTION = 0x3f;

/** `*` and `?` within one path segment, over UTF-8 bytes as the Rust does: `?` is one byte. */
const glob = (
  pattern: ReadonlyArray<number>,
  pi: number,
  name: ReadonlyArray<number>,
  ni: number,
): boolean => {
  const c = pattern[pi];
  if (c === undefined) return ni === name.length;
  if (c === STAR) {
    for (let skip = ni; skip <= name.length; skip++) {
      if (glob(pattern, pi + 1, name, skip)) return true;
    }
    return false;
  }
  if (c === QUESTION) return ni < name.length && glob(pattern, pi + 1, name, ni + 1);
  return name[ni] === c && glob(pattern, pi + 1, name, ni + 1);
};
