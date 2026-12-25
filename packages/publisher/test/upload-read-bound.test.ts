// Blob bytes count from their read until GitHub answers, including a blob awaiting admission.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Git, Trees, Upload } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

it.each([
  [2500, 1],
  [2000, 2000],
])("waits for byte capacity before holding blobs of %i and %i bytes", async (first, second) => {
  const s = scratch();
  const repo = await Git.init(join(s.dir, "r.git"));
  const ids = ["a".repeat(first), "b".repeat(second)].map((text) =>
    plain(s.dir, ["--git-dir", repo.gitDir, "hash-object", "-w", "--stdin"], text),
  );
  let held = 0;
  let peak = 0;
  let reads = 0;
  let nextRead: (() => void) | undefined;
  const readAgain = new Promise<void>((done) => (nextRead = done));
  const original = Trees.Objects.prototype.read;
  const spy = vi.spyOn(Trees.Objects.prototype, "read").mockImplementation(async function (
    this: Trees.Objects,
    oid,
    budget,
  ) {
    const object = await original.call(this, oid, budget);
    held += object.data.length;
    peak = Math.max(peak, held);
    if (++reads === 2) nextRead?.();
    return object;
  });
  try {
    await Upload.upload(
      repo,
      {
        createBlob: async (content) => {
          // Hold the first answer while the uploader has an opportunity to read ahead.
          await Promise.race([readAgain, new Promise((done) => setTimeout(done, 1000))]);
          held -= content.length;
          return createHash("sha1")
            .update(`blob ${content.length}\0`)
            .update(content)
            .digest("hex");
        },
      },
      ids,
      { uploads: 8, bytes: 2500 },
    );
    expect(peak).toBeLessThanOrEqual(2500);
  } finally {
    spy.mockRestore();
    s.done();
  }
});
