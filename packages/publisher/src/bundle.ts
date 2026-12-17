// A job's bundle, imported into the Publisher's repository and held to its bounds before anything of
// it is read. As `import_job_output` in the Rust orchestrator does, it is refused past
// `MAX_BUNDLE_BYTES` and fetched as `refs/heads/result`; beyond it, the bundle is verified, every
// object it brings is checked by fsck as it is fetched, the result must be a commit (a tag that
// points at one is refused), and the new objects are counted and sized, from their headers alone,
// before any blob is read:
//
// - at most `OBJECTS_MAX` new objects;
// - no blob over `BLOB_MAX` bytes;
// - at most `TOTAL_MAX` bytes, uncompressed, in all of them.
//
// "New" is what the result reaches that no ref of the repository's own already does: what the
// trunk and the PR's heads, fetched before, do not hold.
import { statSync } from "node:fs";
import { MAX_BUNDLE_BYTES } from "@mergeloop/protocol";
import * as Git from "./git.ts";

export const OBJECTS_MAX = 200_000;
export const BLOB_MAX = 50 * 1024 * 1024;
export const TOTAL_MAX = 500 * 1024 * 1024;
/** The longest the import's fetch may take: the Rust's fetch timeout. */
export const FETCH_MS = 20 * 60_000;

/** Where the result of job `n` is kept in the Publisher's repository. */
export const resultRef = (n: number) => `refs/mergeloop/result/${n}`;

/** A bundle refused: why, in words a job's failure can carry. */
export class Refused extends Error {}

/** An object id as `rev-list` prints one, and as `cat-file` reads one. */
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Imports the bundle at `path` as job `n`'s result: the commit it holds, once every check above has
 * passed. Fails with `Refused` for a bundle the checks refuse, and with `Git.GitFailed` for one git
 * cannot take (fsck's refusals among them).
 */
export const importBundle = async (repo: Git.Repo, path: string, n: number): Promise<string> => {
  const size = statSync(path).size;
  if (size > MAX_BUNDLE_BYTES)
    throw new Refused(`the job's result is ${size} bytes, over the ${MAX_BUNDLE_BYTES} limit`);
  await Git.run(repo, ["bundle", "verify", "-q", path]);
  const ref = resultRef(n);
  await Git.run(repo, ["fetch", "-q", "--no-tags", path, `+refs/heads/result:${ref}`], {
    file: Git.IMPORT,
    ms: FETCH_MS,
  });
  if ((await Git.text(repo, ["cat-file", "-t", ref])) !== "commit")
    throw new Refused("the job's result is not a commit");
  const sha = await Git.text(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
  await withinBounds(repo, sha);
  return sha;
};

/** Fails with `Refused` when what `sha` brings goes past a bound. */
const withinBounds = async (repo: Git.Repo, sha: string) => {
  const ids: Array<string> = [];
  const listed = Git.stream(
    repo,
    [
      "rev-list",
      "--objects",
      "--no-object-names",
      sha,
      "--not",
      "--exclude=refs/mergeloop/*",
      "--all",
    ],
    { entries: OBJECTS_MAX, bytes: (OBJECTS_MAX + 1) * 65, sep: "\n" },
    (e) => {
      const id = e.toString("latin1");
      if (!OID.test(id)) throw new Refused(`git rev-list printed no object id: ${id.slice(0, 80)}`);
      ids.push(id);
    },
  );
  await listed.catch((e: unknown) => {
    if (e instanceof Git.GitFailed && e.bound === "entries")
      throw new Refused(`the job's result brings more than ${OBJECTS_MAX} new objects`);
    throw e;
  });
  let total = 0;
  await Git.stream(
    repo,
    ["cat-file", "--batch-check=%(objecttype) %(objectsize)"],
    { input: `${ids.join("\n")}\n`, entries: ids.length, bytes: (ids.length + 1) * 32, sep: "\n" },
    (e) => {
      const [type, bytes] = e.toString("latin1").split(" ");
      const n = Number(bytes);
      if (type === undefined || !Number.isSafeInteger(n))
        throw new Refused(
          `git cat-file printed no type and size: ${e.toString("latin1").slice(0, 80)}`,
        );
      if (type === "blob" && n > BLOB_MAX)
        throw new Refused(
          `the job's result holds a blob of ${n} bytes, over the ${BLOB_MAX} limit`,
        );
      total += n;
      if (total > TOTAL_MAX)
        throw new Refused(`the job's result's new objects come to over ${TOTAL_MAX} bytes`);
    },
  );
};
