// The blobs a result needs that GitHub may not have, uploaded through the Git Data API, as the Rust
// orchestrator's `upload_blobs` does for `create_commits`:
//
// - the blobs its tree changes name, a submodule's commit and a deleted path aside;
// - less every object the PR's own commits hold (`head` past `base`), which GitHub has: a clean
//   rebase reuses the PR's blobs, so only what a resolution or both sides changed is new;
// - each uploaded once, its id as GitHub answers it compared with the one it has here, and a
//   difference stops the upload.
//
// Bounds: at most `UPLOADS` uploads and `UPLOAD_BYTES` bytes of blobs held, from before a blob is
// read until GitHub answers for it: its size is learned from git first, without its contents, and
// its place and its bytes taken before it is read. Before any is sent, every one is checked: at
// most `Bundle.OBJECTS_MAX` of them, each within `Bundle.BLOB_MAX` bytes; what is past a bound is
// `Bundle.Refused`, never retried, and nothing is uploaded. The PR's objects are listed within
// `KNOWN_MAX` entries, of which only those the result names are kept; past it, `Bundle.Refused`.
// `KNOWN_MAX` is the Publisher's own: the PR's objects came from GitHub, not from the job, and the
// bound keeps a listing of them from running without one.
import { Budget } from "@mergeloop/job";
import * as Bundle from "./bundle.ts";
import * as Git from "./git.ts";
import { Mismatch, type Remote } from "./remote.ts";
import * as Trees from "./trees.ts";

/** Uploads in flight at once: the Rust's `UPLOADS`. */
export const UPLOADS = 8;
/** Bytes of blobs in flight at once. */
export const UPLOAD_BYTES = 64 * 1024 * 1024;
/** The most objects of the PR's own commits listed. */
export const KNOWN_MAX = 1_000_000;

const GITLINK = "160000";
/** The width of a line of `rev-list --objects --no-object-names`: an id and its newline. */
const LINE = 65;
/** The most bytes of a line of `cat-file --batch-check`: an id, a type and a size. */
const HEADER = 200;

/** A blob GitHub made under another id than the one it has here. */
export { Mismatch };

/** The blobs `changes` name, each once: none of a submodule (a commit's id) or a deleted path. */
export const blobsOf = (changes: Iterable<Trees.Change>): Array<string> => {
  const out = new Set<string>();
  for (const c of changes) if (c.oid !== null && c.to !== GITLINK) out.add(c.oid);
  return [...out];
};

/**
 * Of `blobs`, those GitHub may lack: none the PR's commits, `head` past `base`, already hold. In
 * the order `blobs` names them, each once.
 * Fails past `knownMax` objects of the PR's, naming the bound.
 */
export const missing = async (
  repo: Git.Repo,
  blobs: Iterable<string>,
  base: string,
  head: string,
  knownMax: number = KNOWN_MAX,
): Promise<Array<string>> => {
  const wanted = new Set(blobs);
  if (wanted.size === 0) return [];
  const known = new Set<string>();
  await listed(repo, [head, "--not", base], knownMax, "the PR's commits", (oid) => {
    if (wanted.has(oid)) known.add(oid);
  });
  return [...wanted].filter((oid) => !known.has(oid));
};

/**
 * `rev-list --objects` of `args` within `knownMax` entries, each to `each`; past it, refused,
 * naming `what` it lists.
 */
const listed = (
  repo: Git.Repo,
  args: ReadonlyArray<string>,
  knownMax: number,
  what: string,
  each: (oid: string) => void,
) =>
  Git.stream(
    repo,
    ["rev-list", "--objects", "--no-object-names", ...args],
    { entries: knownMax, bytes: (knownMax + 1) * LINE, sep: "\n" },
    (e) => each(e.toString("latin1")),
  ).catch((e: unknown) => {
    if (e instanceof Git.GitFailed && (e.bound === "entries" || e.bound === "bytes"))
      throw new Bundle.Refused(`more than ${knownMax} objects in ${what}`);
    throw e;
  });

/** Each of `oids`' type and size, as git has them, read without their contents. */
const headers = async (
  repo: Git.Repo,
  oids: ReadonlyArray<string>,
): Promise<Map<string, { readonly type: string; readonly size: number }>> => {
  const out = new Map<string, { type: string; size: number }>();
  await Git.stream(
    repo,
    ["cat-file", "--batch-check"],
    {
      input: oids.map((oid) => `${oid}\n`).join(""),
      entries: oids.length,
      bytes: oids.length * HEADER,
      sep: "\n",
    },
    (e) => {
      const [oid = "", type = "", size = ""] = e.toString("latin1").split(" ");
      if (type === "missing" || !/^\d+$/.test(size))
        throw new Error(`git cat-file: no object ${oid}`);
      out.set(oid, { type, size: Number(size) });
    },
  );
  return out;
};

/**
 * The blobs `changes` name that only `tip` holds, of none of `known`: what a merge made itself (the
 * files both sides changed, and a resolution), as the Rust's `create_merge` picks them. Fails
 * past `knownMax` objects, naming the bound.
 */
export const made = async (
  repo: Git.Repo,
  blobs: Iterable<string>,
  tip: string,
  known: ReadonlyArray<string>,
  knownMax: number = KNOWN_MAX,
): Promise<Array<string>> => {
  const wanted = new Set(blobs);
  if (wanted.size === 0) return [];
  const found = new Set<string>();
  await listed(repo, [tip, "--not", ...known], knownMax, "the merge", (oid) => {
    if (wanted.has(oid)) found.add(oid);
  });
  return [...wanted].filter((oid) => found.has(oid));
};

export interface Bounds {
  readonly uploads: number;
  readonly bytes: number;
  /** The most blobs uploaded: `Bundle.OBJECTS_MAX` by default. */
  readonly blobs?: number;
}

/**
 * Uploads each blob of `oids` through `remote`, once all of them are checked against the bounds
 * (else `Bundle.Refused`, nothing sent), within `bounds` held: a blob's bytes count from
 * before it is read until GitHub answers for it, and a blob larger than the bytes allowed goes
 * alone. Fails at the first upload that fails, or that GitHub answers with
 * another id (`Mismatch`), once the uploads already sent have ended; none is started after.
 */
export const upload = async (
  repo: Git.Repo,
  remote: Pick<Remote, "createBlob">,
  oids: ReadonlyArray<string>,
  bounds: Bounds = { uploads: UPLOADS, bytes: UPLOAD_BYTES },
): Promise<void> => {
  if (oids.length === 0) return;
  const most = bounds.blobs ?? Bundle.OBJECTS_MAX;
  if (oids.length > most)
    throw new Bundle.Refused(
      `the result has ${oids.length} blobs to upload, over the ${most} limit`,
    );
  const known = await headers(repo, oids);
  for (const oid of oids) {
    const header = known.get(oid);
    if (header === undefined) throw new Error(`git cat-file: no object ${oid}`);
    if (header.type !== "blob") throw new Error(`${oid} is no blob`);
    if (header.size > Bundle.BLOB_MAX)
      throw new Bundle.Refused(
        `the result holds the blob ${oid} of ${header.size} bytes, over the ${Bundle.BLOB_MAX} limit`,
      );
  }
  const objects = new Trees.Objects(repo);
  let inFlight = 0;
  let bytes = 0;
  let failed: { readonly e: unknown } | undefined;
  let changed: (() => void) | undefined;
  const wake = () => {
    const w = changed;
    changed = undefined;
    w?.();
  };
  const settle = () => new Promise<void>((done) => (changed = done));
  const sent: Array<Promise<void>> = [];
  try {
    for (const oid of oids) {
      const budget = Budget.of(`the blob ${oid}`, {
        bytes: Bundle.BLOB_MAX,
        entries: 1,
        ms: Git.TIMEOUT_MS,
      });
      const size = (known.get(oid) as { readonly size: number }).size;
      // A place and room for its bytes, or nothing else in flight, before it is read: what is
      // held counts from its read.
      while (
        failed === undefined &&
        (inFlight >= bounds.uploads || (inFlight > 0 && bytes + size > bounds.bytes))
      )
        await settle();
      if (failed !== undefined) break;
      inFlight += 1;
      bytes += size;
      const o = await objects.read(oid, budget);
      if (o.type !== "blob" || o.data.length !== size)
        throw new Error(`git cat-file read ${oid} other than it listed it`);
      // An upload already sent may have failed while this one was read: it is not sent.
      if (failed !== undefined) break;
      sent.push(
        remote
          .createBlob(o.data)
          .then((made) => {
            if (made !== oid) throw new Mismatch(`GitHub made the blob ${oid} as ${made}`);
          })
          .catch((e: unknown) => {
            failed ??= { e };
          })
          .finally(() => {
            inFlight -= 1;
            bytes -= size;
            wake();
          }),
      );
    }
  } finally {
    await Promise.all(sent);
    await objects.close();
  }
  if (failed !== undefined) throw failed.e;
};
