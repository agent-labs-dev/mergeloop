// What a REST compare (`/compare/{base}...{head}`) says of a diff and its commits: `diff_id_of`
// and `commits_of` in `crates/github/src/repo.rs`.
import { Str } from "@mergeloop/core";
import { arr, at, type Json, str, u64 } from "./json.ts";

/** The most files GitHub's compare lists: a diff with this many may have more. */
export const COMPARE_FILES = 300;

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * The bytes `diff_id_of` hashes, or `None` when GitHub does not show the whole diff: a file too
 * large for a patch, or as many files as a compare lists. Each file's name and patch go in; a
 * hunk's line numbers do not, as the layers below a stack layer move its lines without changing
 * them.
 */
export const diffInput = (compare: Json): Uint8Array | undefined => {
  const files = arr(at(compare, "files"));
  if (files === undefined || files.length >= COMPARE_FILES) return undefined;
  const parts: Array<Uint8Array> = [];
  const zero = Uint8Array.of(0);
  for (const f of files) {
    const patch = str(at(f, "patch"));
    // A text file too large to show has lines changed and no patch. A binary file, or a rename
    // alone, has none: its content at the head stands for it.
    if (patch === undefined && u64(at(f, "changes")) !== 0) return undefined;
    const blob = patch === undefined ? "sha" : "";
    for (const field of ["filename", "previous_filename", "status", blob]) {
      parts.push(utf8(field === "" ? "" : (str(at(f, field)) ?? "")), zero);
    }
    for (const line of Str.lines(patch ?? "")) {
      // `@@ -12,7 +12,9 @@ fn name` hashes as `@@ fn name`.
      const rest = line.startsWith("@@ ") ? line.slice(3) : undefined;
      const split = rest?.indexOf(" @@") ?? -1;
      parts.push(
        rest !== undefined && split >= 0 ? utf8(`@@${rest.slice(split + 3)}`) : utf8(line),
        utf8("\n"),
      );
    }
    parts.push(zero);
  }
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
};

/** The id of a compare's diff: the SHA-256 of `diffInput`, in lowercase hex. */
export const diffIdOf = async (compare: Json): Promise<string | undefined> => {
  const input = diffInput(compare);
  if (input === undefined) return undefined;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", input as Uint8Array<ArrayBuffer>),
  );
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
};

/**
 * A compare's commits, oldest first, from the merge base up, each the only parent of the next.
 * `None` when one has another parent, or the compare lists only some of them.
 */
export const commitsOf = (compare: Json): Array<string> | undefined => {
  const listed = arr(at(compare, "commits"));
  if (listed === undefined) return undefined;
  const total = u64(at(compare, "total_commits"));
  if (total === undefined || total !== listed.length) return undefined;
  const child = new Map<string, string>();
  for (const c of listed) {
    const parents = arr(at(c, "parents"));
    if (parents === undefined || parents.length !== 1) return undefined;
    const parent = str(at(parents[0], "sha"));
    const sha = str(at(c, "sha"));
    if (parent === undefined || sha === undefined) return undefined;
    if (child.has(parent)) return undefined;
    child.set(parent, sha);
  }
  let here = str(at(compare, "merge_base_commit", "sha"));
  if (here === undefined) return undefined;
  const line: Array<string> = [];
  for (let next = child.get(here); next !== undefined; next = child.get(here)) {
    child.delete(here);
    line.push(next);
    here = next;
  }
  return line.length === listed.length ? line : undefined;
};
