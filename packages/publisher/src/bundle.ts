// A job's bundle, imported into the Publisher's repository and held to its bounds before anything of
// it is read. As `import_job_output` in the Rust orchestrator does, it is refused past
// `MAX_BUNDLE_BYTES` and fetched as `refs/heads/result`. Beyond it:
//
// - Before git reads it, its header is read here: it must end within `HEADER_MAX` bytes, be a v2
//   bundle's, name `refs/heads/result` and no other ref, and be followed by a pack whose declared
//   count of objects is within `OBJECTS_MAX`.
// - Then git verifies it, and fetches it with every object checked by fsck.
// - The result must be a commit: a tag that points at one is refused.
// - Every object the import wrote, reachable or not, is typed and sized from its header before any
//   blob is read: at most `OBJECTS_MAX`, no blob over `BLOB_MAX` bytes, `TOTAL_MAX` bytes in all.
//
// A repository takes one import: a second, after one refused or not, is refused before it fetches.
//
// What the import wrote is the one pack it added. Git imports a bundle through `index-pack` alone,
// never as loose objects, whatever the unpack limit; the import checks that too, refusing a fetch
// that left a loose object or more than one pack. A thin pack is completed with the bases its deltas
// need, copied from the repository: those are counted with the rest.
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { MAX_BUNDLE_BYTES } from "@mergeloop/protocol";
import * as Git from "./git.ts";

export const OBJECTS_MAX = 200_000;
export const BLOB_MAX = 50 * 1024 * 1024;
export const TOTAL_MAX = 500 * 1024 * 1024;
/** The longest the import's fetch may take: the Rust's fetch timeout. */
export const FETCH_MS = 20 * 60_000;
/** Made in the repository as its one import begins. */
const IMPORTED = "mergeloop-imported";
/** The most a bundle's header may take, its pack's header included. */
export const HEADER_MAX = 64 * 1024;

/** Where the result of job `n` is kept in the Publisher's repository. */
export const resultRef = (n: number) => `refs/mergeloop/result/${n}`;

/** A bundle refused: why, in words a job's failure can carry. */
export class Refused extends Error {}

/** An object id as `show-index` prints one, and as `cat-file` reads one. */
const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

const SIGNATURE = "# v2 git bundle\n";
const PREREQUISITE = /^-[0-9a-f]{40}( [^\n]*)?$/;
const RESULT = /^[0-9a-f]{40} refs\/heads\/result$/;

/** Fails with `Refused` unless the bundle at `path` has a header the import takes. */
export const checkHeader = (path: string) => {
  const head = Buffer.alloc(HEADER_MAX);
  const fd = openSync(path, "r");
  let got: number;
  try {
    got = readSync(fd, head, 0, HEADER_MAX, 0);
  } finally {
    closeSync(fd);
  }
  const bytes = head.subarray(0, got);
  if (!bytes.subarray(0, SIGNATURE.length).equals(Buffer.from(SIGNATURE)))
    throw new Refused("the job's result is not a v2 git bundle");
  const end = bytes.indexOf("\n\n", SIGNATURE.length - 1);
  if (end === -1)
    throw new Refused(`the job's result has no bundle header within ${HEADER_MAX} bytes`);
  if (end + 2 + 12 > bytes.length) throw new Refused("the job's result holds no pack");
  const lines = bytes.subarray(SIGNATURE.length, end).toString("latin1").split("\n");
  const refs = lines.filter((l) => !PREREQUISITE.test(l));
  if (refs.length !== 1 || !RESULT.test(refs[0] ?? ""))
    throw new Refused("the job's result names a ref other than refs/heads/result, or none");
  const pack = bytes.subarray(end + 2, end + 2 + 12);
  const version = pack.readUInt32BE(4);
  if (pack.subarray(0, 4).toString("latin1") !== "PACK" || (version !== 2 && version !== 3))
    throw new Refused("the job's result holds no pack");
  const count = pack.readUInt32BE(8);
  if (count > OBJECTS_MAX)
    throw new Refused(
      `the job's result's pack holds ${count} objects, over the ${OBJECTS_MAX} limit`,
    );
};

/** What the repository's object store holds as files: its packs' indexes, and loose objects. */
const store = (repo: Git.Repo) => {
  const objects = join(repo.gitDir, "objects");
  const packDir = join(objects, "pack");
  const packs = existsSync(packDir) ? readdirSync(packDir).filter((f) => f.endsWith(".idx")) : [];
  const loose = readdirSync(objects)
    .filter((d) => /^[0-9a-f]{2}$/.test(d))
    .flatMap((d) => readdirSync(join(objects, d)).map((f) => `${d}/${f}`));
  return { packDir, packs: new Set(packs), loose: new Set(loose) };
};

/**
 * Imports the bundle at `path` as job `n`'s result: the commit it holds, once every check above has
 * passed. Fails with `Refused` for a bundle the checks refuse, and with `Git.GitFailed` for one git
 * cannot take (fsck's refusals among them).
 */
export const importBundle = async (repo: Git.Repo, path: string, n: number): Promise<string> => {
  const size = statSync(path).size;
  if (size > MAX_BUNDLE_BYTES)
    throw new Refused(`the job's result is ${size} bytes, over the ${MAX_BUNDLE_BYTES} limit`);
  checkHeader(path);
  await Git.run(repo, ["bundle", "verify", "-q", path]);
  // One import per repository, as each run has its own: what a refused import wrote stays, and a
  // second import would find no pack of its own to bound.
  try {
    closeSync(openSync(join(repo.gitDir, IMPORTED), "wx"));
  } catch {
    throw new Refused("the repository has had an import already");
  }
  const ref = resultRef(n);
  const before = store(repo);
  await Git.run(repo, ["fetch", "-q", "--no-tags", path, `+refs/heads/result:${ref}`], {
    file: Git.IMPORT,
    ms: FETCH_MS,
  });
  const after = store(repo);
  const packs = [...after.packs].filter((p) => !before.packs.has(p));
  if ([...after.loose].some((o) => !before.loose.has(o)) || packs.length > 1)
    throw new Refused("the import wrote objects other than one pack");
  if ((await Git.text(repo, ["cat-file", "-t", ref])) !== "commit")
    throw new Refused("the job's result is not a commit");
  const sha = await Git.text(repo, ["rev-parse", "--verify", `${ref}^{commit}`]);
  // A result already in the repository adds no pack: nothing to bound.
  if (packs[0] !== undefined) await withinBounds(repo, join(after.packDir, packs[0]));
  return sha;
};

/** Fails with `Refused` when the pack whose index is at `idx` goes past a bound. */
const withinBounds = async (repo: Git.Repo, idx: string) => {
  const ids: Array<string> = [];
  const listed = Git.stream(
    repo,
    ["show-index", "--object-format=sha1"],
    {
      input: readFileSync(idx),
      entries: OBJECTS_MAX,
      bytes: (OBJECTS_MAX + 1) * 100,
      sep: "\n",
    },
    (e) => {
      // `<offset> <id> (<crc>)`.
      const id = e.toString("latin1").split(" ")[1] ?? "";
      if (!OID.test(id))
        throw new Refused(`git show-index printed no object id: ${id.slice(0, 80)}`);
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
