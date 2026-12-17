// The blobs a result needs that GitHub may not have, uploaded through the Git Data API, as the Rust
// orchestrator's `upload_blobs` does for `create_commits`:
//
// - the blobs its tree changes name, a submodule's commit and a deleted path aside;
// - less every object the PR's own commits hold (`head` past `base`), which GitHub has: a clean
//   rebase reuses the PR's blobs, so only what a resolution or both sides changed is new;
// - each uploaded once, its id as GitHub answers it compared with the one it has here, and a
//   difference stops the upload.
//
// Bounds: at most `UPLOADS` uploads and `UPLOAD_BYTES` bytes of blobs in flight (a blob is held
// only from its read until its answer); each blob read within `Bundle.BLOB_MAX` bytes; the PR's
// objects listed within `KNOWN_MAX` entries, of which only those the result names are kept.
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

/** A blob GitHub made under another id than the one it has here. */
export { Mismatch };

/**
 * The blobs `changes` name that GitHub may lack: none of a submodule or a deleted path, and none
 * the PR's commits, `head` past `base`, already hold. In the order `changes` names them, each once.
 * Fails past `knownMax` objects of the PR's, naming the bound.
 */
export const missing = async (
  repo: Git.Repo,
  changes: Iterable<Trees.Change>,
  base: string,
  head: string,
  knownMax: number = KNOWN_MAX,
): Promise<Array<string>> => {
  const wanted = new Set<string>();
  for (const c of changes) if (c.oid !== null && c.to !== GITLINK) wanted.add(c.oid);
  if (wanted.size === 0) return [];
  const known = new Set<string>();
  await Git.stream(
    repo,
    ["rev-list", "--objects", "--no-object-names", head, "--not", base],
    { entries: knownMax, bytes: (knownMax + 1) * LINE, sep: "\n" },
    (e) => {
      const oid = e.toString("latin1");
      if (wanted.has(oid)) known.add(oid);
    },
  );
  return [...wanted].filter((oid) => !known.has(oid));
};

export interface Bounds {
  readonly uploads: number;
  readonly bytes: number;
}

/**
 * Uploads each blob of `oids` through `remote`, within `bounds` in flight: a blob larger than the
 * bytes allowed goes alone. Fails at the first upload that fails, or that GitHub answers with
 * another id (`Mismatch`), once the uploads already sent have ended; none is started after.
 */
export const upload = async (
  repo: Git.Repo,
  remote: Remote,
  oids: ReadonlyArray<string>,
  bounds: Bounds = { uploads: UPLOADS, bytes: UPLOAD_BYTES },
): Promise<void> => {
  if (oids.length === 0) return;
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
      // A place first, so no more blobs are read than may be in flight.
      while (failed === undefined && inFlight >= bounds.uploads) await settle();
      if (failed !== undefined) break;
      const o = await objects.read(
        oid,
        Budget.of(`the blob ${oid}`, { bytes: Bundle.BLOB_MAX, entries: 1, ms: Git.TIMEOUT_MS }),
      );
      if (o.type !== "blob") throw new Error(`${oid} is no blob`);
      const size = o.data.length;
      // Room for its bytes too, or nothing else in flight.
      while (failed === undefined && inFlight > 0 && bytes + size > bounds.bytes) await settle();
      if (failed !== undefined) break;
      inFlight += 1;
      bytes += size;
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
