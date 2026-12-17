// An answer can fail while the next blob is being read from git.
import { join } from "node:path";
import { expect, it } from "vitest";
import { Git, Upload } from "../src/index.ts";
import { plain, scratch } from "./support.ts";

it("starts no upload after a mismatch arrives during the next blob's read", async () => {
  const s = scratch();
  try {
    const repo = await Git.init(join(s.dir, "r.git"));
    const ids = ["first", "second", "third"].map((text) =>
      plain(s.dir, ["--git-dir", repo.gitDir, "hash-object", "-w", "--stdin"], text),
    );
    let sent = 0;
    await expect(
      Upload.upload(
        repo,
        {
          createBlob: async () => {
            sent += 1;
            return "f".repeat(40);
          },
        },
        ids,
      ),
    ).rejects.toThrow(Upload.Mismatch);
    expect(sent).toBe(1);
  } finally {
    s.done();
  }
});
